import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/server/app.js";
import { AgentRegistry } from "../src/server/agents/registry.js";
import { parseConsultationOutput, runAgentConsultation } from "../src/server/agents/adapters/consultation.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { sourceRoot } from "../src/server/files.js";
import { createSessionToken } from "../src/server/security.js";
import { createTestConfig } from "./helpers/testConfig";

it("extracts answers from four batch protocols without exposing reasoning or tool output", () => {
  const jsonl = (...events: object[]) => events.map(event => JSON.stringify(event)).join("\n");
  expect(parseConsultationOutput("codex", jsonl(
    { type: "item.completed", item: { type: "reasoning", text: "Not the answer" } },
    { type: "item.completed", item: { type: "agent_message", text: "Codex answer" } }, { type: "turn.completed" }
  ))).toBe("Codex answer");
  expect(parseConsultationOutput("claude", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Claude answer" }))).toBe("Claude answer");
  expect(parseConsultationOutput("opencode", jsonl(
    { type: "step_start" }, { type: "tool_use", part: { output: "Not the answer" } }, { type: "text", part: { text: "OpenCode answer" } }
  ))).toBe("OpenCode answer");
  expect(parseConsultationOutput("agy", jsonl(
    { event: "step_update" }, { event: "result", result: { status: "SUCCESS", response: "Antigravity answer" } }
  ))).toBe("Antigravity answer");
  expect(() => parseConsultationOutput("agy", jsonl({ event: "result", result: { status: "ERROR", response: "partial" } }))).toThrow();
  expect(() => parseConsultationOutput("codex", jsonl({ type: "item.completed", item: { type: "agent_message", text: "partial" } }))).toThrow();
});

it.skipIf(process.platform === "win32")("sends the prompt over stdin to a disposable CLI process, not through command arguments", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-consultation-cli-"));
  const executable = path.join(dir, "fake-codex");
  const hostHome = path.join(dir, "host-codex");
  fs.mkdirSync(hostHome);
  vi.stubEnv("CODEX_HOME", hostHome);
  try {
    fs.writeFileSync(executable, "#!/usr/bin/env node\n" + [
      'const args = process.argv.slice(2);',
      'if (!args.includes("read-only") || !args.includes("--ephemeral") || !args.includes("--ignore-user-config")) process.exit(2);',
      'if (args.join(" ").includes("Private commentary")) process.exit(3);',
      'let text = ""; for await (const chunk of process.stdin) text += chunk;',
      'if (text !== "Private commentary\\nSecond line") process.exit(4);',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"Batch answer"}}));',
      'console.log(JSON.stringify({type:"turn.completed"}));'
    ].join("\n"), { mode: 0o700 });
    const registry = new AgentRegistry(() => executable);
    const authorize = vi.fn();
    expect(await runAgentConsultation(registry, "codex", { executable, version: "1.0", features: new Set() },
      "Private commentary\nSecond line", AbortSignal.timeout(5_000), authorize)).toBe("Batch answer");
    expect(authorize).toHaveBeenCalledOnce();
    expect(fs.readdirSync(hostHome)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("one-shot comment consultation", () => {
  let root: string, db: DatabaseConnection, app: FastifyInstance, id: string, commentId: string, source: string;
  const host = "texlite.test";
  const cookies = new Map<string, string>();
  const runner = vi.fn<typeof runAgentConsultation>();
  const registry = new AgentRegistry(() => null);
  const web = (method: "GET" | "POST", url: string, user = "owner", payload?: object, origin = "http://" + host) =>
    app.inject({ method, url, headers: { host, origin, cookie: cookies.get(user) }, ...(payload ? { payload } : {}) });
  const askUrl = () => "/api/projects/" + id + "/comments/" + commentId + "/agent-opinion";

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-opinion-"));
    const config = createTestConfig(root);
    db = openDatabase(config);
    for (const user of ["owner", "member"]) {
      db.prepare("INSERT INTO users (id,username,display_name,password_hash,role,can_create_projects,created_at) VALUES (?,?,?,'unused',?,1,'2026-01-01')")
        .run(user, user, user, user === "owner" ? "admin" : "user");
      const session = createSessionToken();
      cookies.set(user, "texlite_session=" + session.token);
      db.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,'2099-01-01','2026-01-01')").run(session.digest, user);
    }
    db.prepare("UPDATE agent_policy SET allowed = ? WHERE id = 1").run('["codex","claude"]');
    vi.spyOn(registry, "detect").mockImplementation(async agent => ({ executable: agent === "codex" ? "/mock/codex" : null, version: "1.0.0", features: new Set() }));
    runner.mockReset().mockImplementation(async (_registry, _agent, _detected, _prompt, _signal, beforeStart) => {
      beforeStart(); return "Private opinion";
    });
    app = await buildApp(config, db, { logger: false, agents: { registry }, agentConsultation: runner });
    id = (await web("POST", "/api/projects", "owner", { name: "Paper" })).json().project.id;
    const sourceDirectory = sourceRoot(config, id);
    fs.mkdirSync(path.join(sourceDirectory, "sections"));
    source = path.join(sourceDirectory, "sections", "results.tex");
    const manuscript = "Context before the claim.\nOur bound is tight.\nContext after the claim.";
    fs.writeFileSync(source, manuscript);
    const offset = manuscript.indexOf("Our bound");
    commentId = (await web("POST", "/api/projects/" + id + "/comments", "owner", {
      path: "sections/results.tex", startOffset: offset, endOffset: offset + "Our bound is tight.".length,
      content: "Can we justify tightness?"
    })).json().comment.id;
    db.prepare("INSERT INTO project_members (project_id,user_id,permission,created_at) VALUES (?,'member','read','2026-01-01')").run(id);
  });
  afterEach(async () => {
    await app?.close();
    db?.close();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("gathers the exact comment, live file context and replies without a public reply, task or MCP token", async () => {
    expect((await web("GET", askUrl())).json()).toEqual({ agents: ["codex"] });
    const replyUrl = "/api/projects/" + id + "/comments/" + commentId + "/replies";
    expect((await web("POST", replyUrl, "member", { content: "The appendix has the lower bound." })).statusCode).toBe(201);
    const response = await web("POST", askUrl(), "owner", { agentId: "codex" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({ text: "Private opinion", stale: false, commentId, agentId: "codex" });
    const prompt = runner.mock.calls[0][3];
    const payload = JSON.parse(prompt.slice(prompt.indexOf("{")));
    expect(payload.target).toMatchObject({ commentId, sourceFile: "sections/results.tex", message: "Can we justify tightness?", originalSelection: "Our bound is tight." });
    expect(payload.source).toMatchObject({ anchor: "attached", startLine: 2, excerpt: expect.stringContaining("Context before the claim.") });
    expect(payload.replies).toMatchObject([{ text: "The appendix has the lower bound." }]);
    expect(db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM comment_replies").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM agent_tasks").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM mcp_tokens").get()).toEqual({ n: 0 });
  });

  it("rejects unauthorized users, wrong origins, wrong threads and extra client-supplied context", async () => {
    expect((await web("POST", askUrl(), "member", { agentId: "codex" })).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "codex" }, "https://unrelated.example")).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "opencode" })).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "codex", text: "Untrusted context" })).statusCode).toBe(400);
    const another = (await web("POST", "/api/projects", "owner", { name: "Another" })).json().project.id;
    expect((await web("POST", askUrl().replace(id, another), "owner", { agentId: "codex" })).statusCode).toBe(404);
    expect(runner).not.toHaveBeenCalled();
  });

  it("warns when a reply changes during the request and withholds the result if editing access is revoked", async () => {
    runner.mockImplementationOnce(async () => {
      await web("POST", "/api/projects/" + id + "/comments/" + commentId + "/replies", "member", { content: "New discussion." });
      return "Earlier opinion";
    });
    expect((await web("POST", askUrl(), "owner", { agentId: "codex" })).json()).toMatchObject({ stale: true });
    db.prepare("UPDATE project_members SET permission = 'edit' WHERE project_id = ?").run(id);
    runner.mockImplementationOnce(async () => {
      db.prepare("UPDATE project_members SET permission = 'read' WHERE project_id = ?").run(id);
      return "Should not be returned";
    });
    const revoked = await web("POST", askUrl(), "member", { agentId: "codex" });
    expect(revoked.statusCode).toBe(403);
    expect(revoked.body).not.toContain("Should not be returned");
  });
});
