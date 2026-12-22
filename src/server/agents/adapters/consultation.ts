import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentId } from "../../../shared/agentProtocol.js";
import { afterProcessStop, spawnOwnedCommand, stopProcessTree } from "../../processTree.js";
import { httpError } from "../../http.js";
import type { AgentRegistry, DetectedAgent } from "../registry.js";
import { windowsAgentCommand } from "../terminal.js";
import type { AgentAdapterContext } from "./types.js";

type Command = { executable: string; args: string[]; env: Record<string, string>; input?: string };
const maxOutputBytes = 1024 * 1024;
const maxAnswerChars = 12_000;
const batchPrompt = "Read the attached TexLite consultation input and answer its stated question.";

export function parseConsultationOutput(agentId: AgentId, stdout: string): string {
  let answer: unknown;
  if (agentId === "claude") {
    const result = JSON.parse(stdout);
    if (!result.is_error && result.subtype === "success") answer = result.result;
  } else {
    let completed = false;
    const text: string[] = [];
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (agentId === "codex") {
        if (event.type === "turn.failed") throw new Error("Codex turn failed");
        if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") answer = event.item.text;
        if (event.type === "turn.completed") completed = true;
      } else if (agentId === "opencode") {
        if (event.type === "error") throw new Error("OpenCode turn failed");
        if (event.type === "text" && typeof event.part?.text === "string") text.push(event.part.text);
      } else if (event.event === "result" && event.result?.status === "SUCCESS") {
        answer = event.result.response;
      }
    }
    if (agentId === "codex" && !completed) answer = undefined;
    if (agentId === "opencode") answer = text.join("\n\n");
  }
  if (typeof answer !== "string") throw new Error("No final answer");
  // Do not send terminal controls or raw diagnostics to the workspace.
  const clean = answer.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "").trim().slice(0, maxAnswerChars)
    .replace(/[\uD800-\uDBFF]$/, "");
  if (!clean) throw new Error("No final answer");
  return clean;
}

function collectOutput(command: Command, cwd: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const batch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command.executable)
    ? windowsAgentCommand(command.executable, command.args) : null;
  const child = spawnOwnedCommand(batch?.executable ?? command.executable, batch?.argv ?? command.args,
    { cwd, env: command.env, input: command.input, windowsVerbatimArguments: batch !== null });
  return new Promise((resolve, reject) => {
    let size = 0;
    let fault: unknown;
    const chunks: Buffer[] = [];
    const stop = () => { fault ??= signal.reason ?? new Error("Output limit exceeded"); void stopProcessTree(child).catch(reject); };
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", error => { fault ??= error; });
    child.stdout.on("data", (chunk: Buffer) => {
      if (fault) return;
      size += chunk.length;
      if (size > maxOutputBytes) return stop();
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      const finish = () => {
        if (fault || signal.aborted || code !== 0) reject(fault ?? signal.reason ?? new Error("Agent command failed"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      };
      afterProcessStop(child, finish, reject);
    });
    if (signal.aborted) stop();
  });
}

/** Provider-specific batch protocols, never a saved terminal or a shell prompt. */
export async function runAgentConsultation(registry: AgentRegistry, agentId: AgentId, detected: DetectedAgent,
  prompt: string, signal: AbortSignal, beforeStart: () => void): Promise<string> {
  if (!detected.executable) throw httpError(409, "AGENT_UNAVAILABLE");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "texlite-consultation-"));
  const cwd = path.join(directory, "work");
  const context: AgentAdapterContext = { taskId: randomUUID(), stateDirectory: path.join(directory, "state"),
    workingDirectory: cwd, nativeSessionId: null, executable: detected.executable, features: detected.features };
  const adapter = registry.adapter(agentId);
  let cleanupNative = false;
  try {
    await fs.mkdir(cwd, { mode: 0o700 });
    let command: Command;
    if (agentId === "codex") {
      const host = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
      const launch = adapter.start(context);
      // Ephemeral turns have no session to bind to a private home. Keep the
      // native login and refresh state together, but don't load its settings.
      command = { ...launch, env: { ...launch.env, CODEX_HOME: host },
        args: ["--ask-for-approval", "never", "--disable", "shell_tool", "--disable", "unified_exec",
        "-c", "web_search='disabled'", "exec", "--sandbox", "read-only",
        "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--json", "-"], input: prompt };
    } else if (agentId === "claude") {
      await fs.writeFile(path.join(cwd, "mcp.json"), '{"mcpServers":{}}', { mode: 0o600 });
      command = { ...adapter.start(context), args: ["--print", "--output-format", "json", "--no-session-persistence",
        "--tools", "", "--strict-mcp-config", "--mcp-config", "mcp.json", "--setting-sources", "", "--max-turns", "1"], input: prompt };
    } else if (agentId === "agy") {
      const launch = adapter.start(context);
      await fs.mkdir(path.join(context.stateDirectory, "agy-home", "tmp"), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(cwd, "agy-settings.json"), JSON.stringify({ modelProvider: "", disableSlashCommands: true,
        permissions: { deny: ["read_file", "write_file", "read_url", "execute_url", "download_url", "command", "unsandboxed", "mcp"].map(tool => tool + "(*)") } }),
      { mode: 0o600 });
      command = { ...launch, args: ["--settings", "agy-settings.json", "--no-server", "--mode", "plan",
        "--input-format", "stream-json", "--output-format", "stream-json"],
        input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" };
    } else {
      const modern = Number(detected.version?.split(".")[0]) >= 2;
      const policy = modern ? { permissions: [{ action: "*", resource: "*", effect: "deny" }] } : { permission: { "*": "deny" } };
      await fs.writeFile(path.join(cwd, "opencode.json"), JSON.stringify(policy), { mode: 0o600 });
      await fs.writeFile(path.join(cwd, "discussion.txt"), prompt, { mode: 0o600 });
      // V2 keeps native auth in its host store. The normal adapter registers
      // the exact session ID so its cleanup can only remove this one run.
      const storage = await adapter.prepare(context);
      if (storage) context.nativeSessionStorage = storage;
      cleanupNative = storage === "shared";
      const launch = adapter.start(context);
      const env: Record<string, string> = { ...launch.env, XDG_CONFIG_HOME: path.join(directory, "config") };
      for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"]) delete env[key];
      command = { ...launch, env, args: ["run", "--format", "json", ...launch.args, ...(modern ? ["--archived"] : []),
        batchPrompt, "--file", "discussion.txt"] };
    }
    signal.throwIfAborted();
    beforeStart();
    return parseConsultationOutput(agentId, await collectOutput(command, cwd, signal));
  } finally {
    try {
      if (cleanupNative) await adapter.cleanup(context);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  }
}
