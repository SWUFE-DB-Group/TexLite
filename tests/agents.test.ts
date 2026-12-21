import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentService } from "../src/server/agents/sessions.js";
import { AgentRegistry } from "../src/server/agents/registry.js";
import { opencodeAdapter } from "../src/server/agents/adapters/opencode.js";
import { claudeAdapter } from "../src/server/agents/adapters/claude.js";
import { agyAdapter } from "../src/server/agents/adapters/agy.js";
import type { AgentAdapter } from "../src/server/agents/adapters/types.js";
import { AGENT_IDS, AGENT_LABELS, agentInputChunks, parseAgentClientMessage, type AgentId, type AgentTask, type AgentServerMessage } from "../src/shared/agentProtocol.js";
import { COLLABORATION_PROTOCOL_VERSION, CollaborationMessageType } from "../src/shared/collaborationProtocol.js";
import { agentMessages } from "../src/shared/agentMessages.js";
import { agentUiMessages } from "../src/client/agents/messages.js";
import { agentTaskRoot, mergeAgentText } from "../src/server/agents/workspaces.js";
import { loadAgentPty, type AgentPty, type AgentPtyFactory } from "../src/server/agents/terminal.js";
import { CollaborationService, collaborationStatePath, collaborationStateUpdate } from "../src/server/collaboration.js";
import { ProjectMutationCoordinator } from "../src/server/projectMutations.js";
import { openDatabase, type DatabaseConnection, type UserRow } from "../src/server/db.js";
import { loadConfig, type Config } from "../src/server/config.js";
import { createProjectFiles, removeProjectDirectory, sourceRoot } from "../src/server/files.js";
import { ProjectEditHistoryService, type EditHistoryStep } from "../src/server/editHistory.js";
import { buildApp } from "../src/server/app.js";
import { hashPassword } from "../src/server/security.js";
import * as Y from "yjs";
import { createSourceAnchor } from "../src/server/anchors.js";
import { deferred } from "./helpers/deferred";

class FakePty implements AgentPty {
  readonly pid = 123456789;
  write = vi.fn(); resize = vi.fn(); pause = vi.fn(); resume = vi.fn(); kill = vi.fn();
  private data = new Set<(value: string) => void>();
  private exit = new Set<(value: { exitCode: number }) => void>();
  onData(callback: (value: string) => void) { this.data.add(callback); return { dispose: () => { this.data.delete(callback); } }; }
  onExit(callback: (value: { exitCode: number }) => void) { this.exit.add(callback); return { dispose: () => { this.exit.delete(callback); } }; }
  output(value: string) { for (const callback of this.data) callback(value); }
  end(exitCode = 0) { for (const callback of [...this.exit]) callback({ exitCode }); }
}

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  messages: AgentServerMessage[] = [];
  send(value: string) { this.messages.push(JSON.parse(value)); }
  close = vi.fn((_code?: number, _message?: string) => { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); });
  get ws(): WebSocket { return this as unknown as WebSocket; }
  input(value: unknown) { this.emit("message", Buffer.from(JSON.stringify(value))); }
}

let root: string;
let config: Config;
let db: DatabaseConnection;
let collaboration: CollaborationService;
let coordinator: ProjectMutationCoordinator;
let service: AgentService;
let registry: AgentRegistry;
let adapters: AgentAdapter[];
let owner: UserRow;
let editor: UserRow;
let reader: UserRow;
let admin: UserRow;
let projectId: string;
let processes: FakePty[];
let spawn: ReturnType<typeof vi.fn<AgentPtyFactory>>;
let app: FastifyInstance | undefined;
const recordHistory = vi.fn();

function user(name: string, role: "user" | "admin" = "user"): UserRow {
  const id = randomUUID();
  db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, can_create_projects, created_at) VALUES (?, ?, ?, 'unused', ?, 1, ?)")
    .run(id, name, `${name} display`, role, new Date().toISOString());
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-agents-"));
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ storage: { dataDir: root }, updates: { enabled: false } }));
  config = loadConfig(configPath);
  config.clientDir = path.join(root, "no-client");
  db = openDatabase(config);
  owner = user("owner"); editor = user("editor"); reader = user("reader"); admin = user("admin", "admin");
  projectId = randomUUID();
  db.prepare("INSERT INTO projects (id, owner_id, name, main_file, engine, created_at, updated_at) VALUES (?, ?, 'Paper', 'main.tex', 'pdflatex', ?, ?)")
    .run(projectId, owner.id, new Date().toISOString(), new Date().toISOString());
  for (const [member, permission] of [[editor, "edit"], [reader, "read"]] as const) db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, ?, ?, ?)").run(projectId, member.id, permission, new Date().toISOString());
  createProjectFiles(config, projectId);
  collaboration = new CollaborationService(config, db, ({ projectId: id, edits }) => { new ProjectEditHistoryService(db).record(id, edits); });
  adapters = AGENT_IDS.map<AgentAdapter>((id) => ({ id, label: AGENT_LABELS[id], supportsResume: true,
    discoverFeatures: async () => new Set<string>(), prepare: vi.fn(async () => undefined),
    start: (context) => ({ executable: context.executable, args: [], env: {} }),
    resume: (context) => ({ executable: context.executable, args: ["resume", context.nativeSessionId], env: {} }),
    findNativeSession: async (context) => ({ status: "found", id: context.taskId }),
    cleanup: vi.fn(async () => undefined) }));
  registry = new AgentRegistry(() => process.execPath, adapters);
  vi.spyOn(registry, "detect").mockImplementation(async () => ({ executable: process.execPath, version: "1.0.0", features: new Set<string>() }));
  processes = [];
  spawn = vi.fn<AgentPtyFactory>(() => { const process = new FakePty(); processes.push(process); return process; });
  coordinator = new ProjectMutationCoordinator(collaboration);
  service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory,
    recordEdits: (id, edits) => new ProjectEditHistoryService(db).record(id, edits) },
  { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
  recordHistory.mockClear();
});

afterEach(async () => {
  await app?.close(); app = undefined;
  await service.dispose();
  collaboration.destroy();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function enable() { await service.setPolicy({ allowed: [...AGENT_IDS] }); }
async function create(agentId: AgentId = "codex", actor = owner) { await enable(); return service.create(projectId, actor, agentId, "Revise abstract"); }
function anotherProject(): string {
  const id = randomUUID();
  db.prepare("INSERT INTO projects (id, owner_id, name, main_file, engine, created_at, updated_at) VALUES (?, ?, 'Another', 'main.tex', 'pdflatex', ?, ?)")
    .run(id, editor.id, new Date().toISOString(), new Date().toISOString());
  db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, ?, 'edit', ?)").run(id, owner.id, new Date().toISOString());
  createProjectFiles(config, id);
  return id;
}
async function liveRoom(): Promise<{ doc: Y.Doc }> {
  const internals = collaboration as unknown as {
    initializeRoom: (id: string, generation: number) => Promise<{ doc: Y.Doc }>;
    projectGeneration: (id: string) => number;
  };
  return internals.initializeRoom(projectId, internals.projectGeneration(projectId));
}
const workingFile = (task: AgentTask, file = "main.tex") => path.join(sourceRoot(config, task.projectId), file);

describe("external agent tasks", () => {
  it("resumes the bound Antigravity conversation and removes its entire private store", async () => {
    const host = path.join(root, "host's home");
    const hostData = path.join(host, ".gemini", "antigravity-cli");
    fs.mkdirSync(path.join(hostData, "conversations"), { recursive: true });
    const nativeDB = path.join(hostData, "conversations", `${randomUUID()}.db`);
    fs.writeFileSync(nativeDB, "host history");
    const hostSettings = '{"colorScheme":"dark","modelProvider":"gemini"}';
    fs.writeFileSync(path.join(hostData, "settings.json"), hostSettings);
    vi.stubEnv("HOME", host);
    vi.stubEnv("USERPROFILE", host);
    vi.stubEnv("GEMINI_API_KEY", undefined);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/tmp/texlite-fake-bus");
    vi.spyOn(registry, "adapter").mockImplementation((id) => id === "agy" ? agyAdapter : adapters.find((entry) => entry.id === id)!);
    vi.mocked(registry.detect).mockResolvedValue({ executable: "agy", version: "1.5.11", features: new Set(["isolated-conversations"]) });

    await expect(service.create(projectId, owner, "agy", "Disabled")).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    await service.setPolicy({ allowed: ["agy"] });
    const task = await service.create(projectId, owner, "agy", "Revise abstract");
    const originalSource = fs.readFileSync(workingFile(task), "utf8");
    await service.start(task.id, owner);

    const taskRoot = agentTaskRoot(config, task.id);
    const home = path.join(taskRoot, "state", "agy-home");
    const expectedEnv: Record<string, string> = {
      HOME: home, XDG_DATA_HOME: path.join(home, ".local", "share"),
      ...(process.platform === "linux" ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/texlite-fake-bus" } : {}),
      ...(process.platform === "win32" ? { USERPROFILE: home, TEMP: path.join(home, "tmp"), TMP: path.join(home, "tmp"), TEXLITE_NODE_EXEC: process.execPath } : {})
    };
    expect(spawn.mock.calls.at(-1)).toMatchObject(["agy", ["--settings", '{"modelProvider":""}'], {
      cwd: sourceRoot(config, projectId), env: expectedEnv
    }]);
    const taskData = path.join(home, ".gemini", "antigravity-cli");
    expect(fs.readFileSync(path.join(taskData, "settings.json"), "utf8")).toBe(hostSettings);
    const configDir = path.join(home, ".gemini", "config");
    const hooks = JSON.parse(fs.readFileSync(path.join(configDir, "hooks.json"), "utf8"));
    const command = hooks["texlite-session"].SessionStart[0].command;
    const launchEnv = spawn.mock.calls.at(-1)?.[2].env;
    const runHook = (conversationId: string) => {
      const input = JSON.stringify({ conversationId });
      if (process.platform === "win32") {
        execFileSync(process.env.COMSPEC ?? "cmd.exe", ["/d", "/c", command], {
          cwd: configDir, env: { ...process.env, ...launchEnv }, input, windowsHide: true
        });
      } else {
        execFileSync("/bin/sh", ["-c", command], { cwd: configDir, input });
      }
    };
    const provisional = randomUUID();
    const binding = path.join(taskRoot, "state", "agy-conversation-id");
    runHook(provisional);
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ state: "stopped", nativeSessionId: null, canResume: false });
    expect(fs.readFileSync(binding, "utf8")).toBe(provisional);
    const store = path.join(taskData, "conversations");
    expect(fs.existsSync(store)).toBe(false);
    fs.mkdirSync(store);
    const ambiguous = path.join(store, `${randomUUID()}.db`);
    fs.writeFileSync(ambiguous, "another native database");
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CONTEXT_CHECK_FAILED" });
    expect(fs.readFileSync(binding, "utf8")).toBe(provisional);
    expect(spawn).toHaveBeenCalledTimes(1);
    fs.unlinkSync(ambiguous);
    await service.start(task.id, owner);
    expect(fs.existsSync(binding)).toBe(false);
    expect(spawn.mock.calls.at(-1)?.[1]).not.toContain("--conversation");

    const first = randomUUID(), fork = randomUUID();
    for (const id of [first, fork]) fs.writeFileSync(path.join(store, `${id}.db`), "native database");
    expect(await agyAdapter.findNativeSession(await registry.context("agy", task.id, taskRoot, null, sourceRoot(config, projectId))))
      .toEqual({ status: "unknown" });
    for (const id of [first, fork]) runHook(id);
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ nativeSessionId: first, canResume: true });
    vi.stubEnv("GEMINI_API_KEY", "unrelated-service-key");
    vi.stubEnv("GOOGLE_GEMINI_BASE_URL", "http://localhost:1234");
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["--settings", '{"modelProvider":""}', "--conversation", first]);
    expect(spawn.mock.calls.at(-1)?.[2].env).not.toHaveProperty("GEMINI_API_KEY");
    expect(spawn.mock.calls.at(-1)?.[2].env).not.toHaveProperty("GOOGLE_GEMINI_BASE_URL");
    await service.stop(task.id, owner);
    fs.unlinkSync(path.join(store, `${first}.db`));
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_NO_CONTEXT" });
    expect(fs.existsSync(path.join(store, `${fork}.db`))).toBe(true);
    await service.remove(task.id, admin, true);
    expect(fs.existsSync(taskRoot)).toBe(false);
    expect(fs.readFileSync(nativeDB, "utf8")).toBe("host history");
    expect(fs.readFileSync(path.join(hostData, "settings.json"), "utf8")).toBe(hostSettings);
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe(originalSource);
  });

  it("starts and resumes an owned Claude host session and keeps failed cleanup retryable", async () => {
    const host = path.join(root, "claude-host");
    const transcripts = path.join(host, "projects", "paper");
    fs.mkdirSync(transcripts, { recursive: true });
    const settings = path.join(host, "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ model: "host-model", theme: "dark" }));
    fs.writeFileSync(path.join(host, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
    const unrelated = path.join(transcripts, `${randomUUID()}.jsonl`);
    fs.writeFileSync(unrelated, "native host conversation");
    vi.stubEnv("CLAUDE_CONFIG_DIR", host);
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example.invalid");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "fixture gateway token");
    vi.stubEnv("CLAUDE_CODE_SUBAGENT_MODEL", "gateway-subagent");
    vi.stubEnv("CLAUDE_CODE_EFFORT_LEVEL", "high");
    vi.spyOn(registry, "adapter").mockImplementation((id) => id === "claude" ? claudeAdapter : adapters.find((entry) => entry.id === id)!);
    const task = await create("claude");
    const binding = path.join(agentTaskRoot(config, task.id), "state", "claude-session.json");
    const transcript = path.join(transcripts, `${task.id}.jsonl`);
    spawn.mockImplementation((_executable, _args, options) => {
      expect(JSON.parse(fs.readFileSync(binding, "utf8"))).toMatchObject({ configDirectory: host, sessionId: task.id });
      expect(options.env).toMatchObject({ CLAUDE_CONFIG_DIR: host, ANTHROPIC_BASE_URL: "https://gateway.example.invalid",
        ANTHROPIC_AUTH_TOKEN: "fixture gateway token", CLAUDE_CODE_SUBAGENT_MODEL: "gateway-subagent", CLAUDE_CODE_EFFORT_LEVEL: "high" });
      options.beforeStart?.();
      fs.writeFileSync(transcript, "{}");
      const process = new FakePty(); processes.push(process); return process;
    });
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["--session-id", task.id]);
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ state: "stopped", nativeSessionId: task.id, canResume: true });
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["--resume", task.id]);
    await service.stop(task.id, owner);

    const savedBinding = fs.readFileSync(binding);
    fs.unlinkSync(binding);
    await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" });
    expect(service.task(task.id, owner).cleanupState).toBe("failed");
    expect(fs.existsSync(transcript)).toBe(true);
    fs.writeFileSync(binding, savedBinding);
    await service.remove(task.id, owner);
    expect(fs.existsSync(transcript)).toBe(false);
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
    expect(fs.readFileSync(unrelated, "utf8")).toBe("native host conversation");
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({ model: "host-model", theme: "dark" });
  });

  it("lists tasks by last update descending for administration", async () => {
    const oldest = await create(); const newest = await create("claude", editor); const middle = await create("opencode");
    const update = db.prepare("UPDATE agent_tasks SET updated_at = ? WHERE id = ?");
    update.run("2026-10-25T10:00:00Z", oldest.id);
    update.run("2026-10-25T12:00:00Z", newest.id);
    update.run("2026-10-25T11:00:00Z", middle.id);
    const tasks = service.list(admin, true, {}).tasks;
    expect(tasks.map((task) => task.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect(tasks).toMatchObject([
      { userName: editor.display_name, userUsername: editor.username },
      { userName: owner.display_name, userUsername: owner.username },
      { userName: owner.display_name, userUsername: owner.username }
    ]);
  });

  it("defaults off and distinguishes missing installations from administrator policy", async () => {
    expect(service.policy()).toEqual({ allowed: [] });
    await expect(service.create(projectId, owner, "codex", "Test")).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    await enable();
    vi.mocked(registry.detect).mockResolvedValue({ executable: null, version: null, features: new Set() });
    const catalog = await service.catalog();
    expect(catalog.agents[0]).toMatchObject({ installed: false, enabled: true });
    await expect(service.create(projectId, owner, "codex", "Test")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
  });

  it("allows independent tasks with the same project/user/agent and denies readers", async () => {
    const a = await create(); const b = await create(); const c = await create("codex", editor);
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(fs.readFileSync(workingFile(a), "utf8")).toBe(fs.readFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "utf8"));
    expect(spawn).not.toHaveBeenCalled();
    await expect(service.create(projectId, reader, "codex", "Read only")).rejects.toMatchObject({ code: "PROJECT_EDIT_FORBIDDEN" });
    expect(service.list(owner, false, {}).tasks).toHaveLength(2);
    expect(() => service.task(c.id, owner)).toThrow();
    expect(service.list(admin, true, { project: "Paper" }).total).toBe(3);
    expect(db.prepare("PRAGMA table_info(agent_tasks)").all()).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "archived" })]));
  });

  it("generates a six-character task name when the optional name is omitted or blank", async () => {
    await enable();
    const tasks = await Promise.all([undefined, "", "   "].map((title) => service.create(projectId, owner, "codex", title)));
    for (const task of tasks) expect(task.title).toMatch(/^[A-Za-z0-9-]{6}$/);
    expect(new Set(tasks.map((task) => task.id)).size).toBe(3);
    expect((await service.create(projectId, owner, "codex", "  Abstract  ")).title).toBe("Abstract");
  });

  it("claims a project before asynchronous preparation and rejects all other tasks, including other users/agents", async () => {
    const a = await create(); const b = await create("claude", editor); const c = await create("opencode");
    let release!: () => void;
    vi.mocked(adapters[0].prepare).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const starting = service.start(a.id, owner);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await expect(service.start(b.id, editor)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    await expect(service.start(c.id, owner)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    release(); await starting;
    await service.start(a.id, owner);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(process.execPath, [], expect.objectContaining({ cwd: sourceRoot(config, projectId) }));
    expect(service.list(editor, false, { project: projectId }).activeTaskId).toBe(a.id);
    await service.stop(a.id, owner);
    await service.start(b.id, editor);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBe(b.id);
  });

  it("allows agents in different projects to run concurrently", async () => {
    const a = await create();
    const other = anotherProject();
    const b = await service.create(other, editor, "claude", "Other paper");
    await Promise.all([service.start(a.id, owner), service.start(b.id, editor)]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("releases a failed startup claim and never copies source files", async () => {
    const a = await create(); const b = await create("claude", editor);
    expect(fs.readdirSync(agentTaskRoot(config, a.id))).toEqual(["state"]);
    vi.mocked(adapters[0].prepare).mockRejectedValueOnce(new Error("Credentials unavailable"));
    await expect(service.start(a.id, owner)).rejects.toThrow("Credentials unavailable");
    await service.start(b.id, editor);
    expect(service.task(b.id, editor).state).toBe("running");
  });

  it("does not scan or attribute existing files to an agent when startup cannot establish a baseline", async () => {
    const task = await create();
    const main = workingFile(task);
    const original = fs.readFileSync(main, "utf8");
    vi.spyOn(coordinator, "runConsistentRead").mockRejectedValueOnce(new Error("Initial source read failed"));
    await expect(service.start(task.id, owner)).rejects.toThrow("Initial source read failed");
    expect(recordHistory.mock.calls.every(([, , , , options]) => !options?.hasAgent)).toBe(true);
    expect(fs.readFileSync(main, "utf8")).toBe(original);
    expect(db.prepare("SELECT 1 FROM project_edit_segments WHERE project_id = ? AND has_agent = 1").get(projectId)).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    await service.start(task.id, owner);
  });

  it("keeps the project reserved after final sync fails and retries without reaping or launching again", async () => {
    const task = await create();
    const next = await create("claude", editor);
    const room = await liveRoom();
    await service.start(task.id, owner);
    const pty = processes[0];
    const stop = vi.spyOn(pty, "end");
    const socket = new FakeSocket();
    service.attach(task.id, owner, socket.ws, () => true);
    fs.writeFileSync(workingFile(task), "Final agent edit\n");
    vi.spyOn(coordinator, "flushProject").mockImplementationOnce(() => { throw new Error("Final source flush failed"); });
    // A natural exit uses the same finalization path as End execution.
    pty.end(7);
    await vi.waitFor(() => expect(service.task(task.id, owner)).toMatchObject({
      state: "stopping", errorCode: "AGENT_FINAL_SYNC_FAILED"
    }));
    expect(socket.messages.at(-1)).toMatchObject({ type: "state", task: { errorCode: "AGENT_FINAL_SYNC_FAILED" } });
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBe(task.id);
    await expect(service.start(next.id, editor)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    const stopsBeforeRetry = stop.mock.calls.length;
    expect(await service.stop(task.id, owner)).toMatchObject({ state: "exited", exitCode: 7, errorCode: null });
    expect(stop).toHaveBeenCalledTimes(stopsBeforeRetry);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(socket.close).toHaveBeenCalledWith(1000, "Execution ended");
    expect(room.doc.getText("source:main.tex").toString()).toBe("Final agent edit\n");
    expect(recordHistory.mock.calls.filter(([, , , paths, options]) => paths?.includes("main.tex") && options?.hasAgent)).toHaveLength(1);
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    await service.start(next.id, editor);
  });

  it("retains the project claim when process termination fails, and releases it after retry", async () => {
    const a = await create(); const b = await create("claude", editor);
    await service.dispose();
    const stop = vi.fn<(process: AgentPty) => Promise<void>>(async () => { throw new Error("Cannot stop process group"); });
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: stop });
    await service.start(a.id, owner);
    await expect(service.stop(a.id, owner)).rejects.toThrow("Cannot stop process group");
    await expect(service.start(b.id, editor)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    stop.mockImplementation(async (process) => { (process as FakePty).end(); });
    await service.stop(a.id, owner);
    await service.start(b.id, editor);
  });

  it("waits for other tasks and their last writes before reporting a shutdown failure", async () => {
    const a = await create();
    const b = await service.create(anotherProject(), editor, "claude", "Other paper");
    await service.dispose();
    const failure = new Error("Cannot stop the first process group");
    let failingProcess: AgentPty | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stop = vi.fn(async (process: AgentPty) => {
      if (process === failingProcess) throw failure;
      await gate;
      fs.writeFileSync(workingFile(b, "last.txt"), "Final agent write during shutdown");
      (process as FakePty).end();
    });
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory,
      recordEdits: (id, edits) => new ProjectEditHistoryService(db).record(id, edits) },
    { registry, loadPty: async () => spawn, stopPty: stop });
    await Promise.all([service.start(a.id, owner), service.start(b.id, editor)]);
    failingProcess = processes[spawn.mock.calls.findIndex(([, , options]) => options.cwd === sourceRoot(config, a.projectId))];
    let settled = false;
    const disposing = service.dispose().then(() => { settled = true; return null; }, (error: unknown) => { settled = true; return error; });
    try {
      await vi.waitFor(() => {
        expect(stop).toHaveBeenCalledTimes(2);
        expect(service.task(a.id, owner)).toMatchObject({ state: "stopping", errorCode: "AGENT_STOP_FAILED" });
      });
      expect(settled).toBe(false);
      release();
      const result = await disposing;
      expect(result).toBeInstanceOf(AggregateError);
      expect((result as AggregateError).errors).toEqual([failure]);
      expect(service.task(b.id, editor)).toMatchObject({ state: "stopped", errorCode: null });
      expect(recordHistory).toHaveBeenCalledWith(b.projectId, editor.id, "file", ["last.txt"], { hasAgent: true });
      expect(service.list(editor, false, { project: b.projectId }).activeTaskId).toBeNull();
      expect(service.list(owner, false, { project: a.projectId }).activeTaskId).toBe(a.id);
      expect(fs.existsSync(agentTaskRoot(config, a.id))).toBe(true);
    } finally {
      release();
      await disposing;
      stop.mockImplementation(async (process) => { (process as FakePty).end(); });
    }
    // A failed task remains stoppable even after shutdown has been requested.
    await service.dispose();
    expect(service.task(a.id, owner).state).toBe("stopped");
  });

  it("reports every failed task stop and preserves their records for retry", async () => {
    const a = await create();
    const b = await service.create(anotherProject(), editor, "claude", "Other paper");
    await service.dispose();
    const failures = [new Error("First group failed"), new Error("Second group failed")];
    const stop = vi.fn<(process: AgentPty) => Promise<void>>(async (process) => { throw failures[processes.indexOf(process as FakePty)]; });
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: stop });
    await Promise.all([service.start(a.id, owner), service.start(b.id, editor)]);
    try {
      await expect(service.dispose()).rejects.toMatchObject({ errors: failures });
      expect(stop).toHaveBeenCalledTimes(2);
      for (const task of [a, b]) expect(service.task(task.id, admin, true)).toMatchObject({
        state: "stopping", errorCode: "AGENT_STOP_FAILED", cleanupState: "none"
      });
    } finally {
      stop.mockImplementation(async (process) => { (process as FakePty).end(); });
    }
    await service.dispose();
    expect(service.list(admin, true, { state: "running" }).total).toBe(0);
  });

  it("keeps processes across disconnect/project archive and stops without deleting context", async () => {
    const task = await create(); await service.start(task.id, owner);
    const socket = new FakeSocket(); service.attach(task.id, owner, socket.ws, () => true);
    socket.close();
    db.prepare("INSERT INTO user_project_archives (user_id, project_id, archived_at) VALUES (?, ?, ?)").run(owner.id, projectId, new Date().toISOString());
    await service.reconcilePermissions();
    expect(service.task(task.id, owner).state).toBe("running");
    expect(service.list(owner, false, { state: "running" }).tasks[0].id).toBe(task.id);
    expect(service.task(task.id, owner)).not.toHaveProperty("archived");
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ state: "stopped", canResume: true, nativeSessionId: task.id });
    expect(fs.existsSync(workingFile(task))).toBe(true);
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["resume", task.id]);
  });

  it("always resumes an existing task and uses a separate task for a new conversation", async () => {
    const task = await create();
    const firstLaunch = vi.spyOn(adapters[0], "start");
    const resume = vi.spyOn(adapters[0], "resume");
    await service.start(task.id, owner);
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner).nativeSessionId).toBe(task.id);
    await service.start(task.id, owner);
    expect(firstLaunch).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ nativeSessionId: task.id }));
    expect(service.task(task.id, owner).nativeSessionId).toBe(task.id);
    await service.stop(task.id, owner);
    const next = await create();
    await service.start(next.id, owner);
    expect(firstLaunch).toHaveBeenCalledTimes(2);
    expect(firstLaunch.mock.calls[0][0].stateDirectory).not.toBe(firstLaunch.mock.calls[1][0].stateDirectory);
  });

  it("does not silently replace a conversation when native context is unavailable", async () => {
    const task = await create();
    const firstLaunch = vi.spyOn(adapters[0], "start");
    const resume = vi.spyOn(adapters[0], "resume");
    vi.spyOn(adapters[0], "findNativeSession").mockResolvedValue({ status: "unknown" });
    await service.start(task.id, owner);
    await service.stop(task.id, owner);
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CONTEXT_CHECK_FAILED" });
    expect(firstLaunch).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(service.task(task.id, owner).state).toBe("stopped");
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    const next = await create();
    await service.start(next.id, owner);
    expect(firstLaunch).toHaveBeenCalledTimes(2);
  });

  it.each(AGENT_IDS)("allows %s to start again before its first conversation, then resumes the established one", async (agentId) => {
    const adapter = adapters.find((value) => value.id === agentId)!;
    const inspect = vi.spyOn(adapter, "findNativeSession").mockResolvedValue({ status: "empty" });
    const launch = vi.spyOn(adapter, "start"); const resume = vi.spyOn(adapter, "resume");
    const task = await create(agentId);
    await service.start(task.id, owner); await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ state: "stopped", canResume: false, nativeSessionId: null });
    await service.start(task.id, owner);
    expect(launch).toHaveBeenCalledTimes(2); expect(resume).not.toHaveBeenCalled();
    expect(launch.mock.calls[1][0].stateDirectory).toBe(launch.mock.calls[0][0].stateDirectory);
    inspect.mockResolvedValue({ status: "found", id: "existing-conversation" });
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner)).toMatchObject({ canResume: true, nativeSessionId: "existing-conversation" });
    await service.start(task.id, owner);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ nativeSessionId: "existing-conversation" }));
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("retries uncertain discovery without resetting a task or holding its project claim", async () => {
    const task = await create("opencode");
    const inspect = vi.spyOn(adapters[1], "findNativeSession").mockResolvedValue({ status: "unknown" });
    const launch = vi.spyOn(adapters[1], "start");
    await service.start(task.id, owner); await service.stop(task.id, owner);
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CONTEXT_CHECK_FAILED" });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    inspect.mockResolvedValue({ status: "empty" });
    await service.start(task.id, owner);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(service.task(task.id, owner).id).toBe(task.id);
  });

  it("does not discard a saved conversation ID even when later discovery is empty", async () => {
    const task = await create();
    const launch = vi.spyOn(adapters[0], "start"); const resume = vi.spyOn(adapters[0], "resume");
    await service.start(task.id, owner); await service.stop(task.id, owner);
    vi.spyOn(adapters[0], "findNativeSession").mockResolvedValue({ status: "empty" });
    resume.mockImplementationOnce(() => { throw new Error("Native conversation was deleted"); });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_START_FAILED" });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(service.task(task.id, owner).nativeSessionId).toBe(task.id);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ nativeSessionId: task.id }));
  });

  it("preserves the original context after a failed resume, without falling back to a fresh start", async () => {
    const task = await create();
    const firstLaunch = vi.spyOn(adapters[0], "start");
    const resume = vi.spyOn(adapters[0], "resume");
    await service.start(task.id, owner);
    await service.stop(task.id, owner);
    resume.mockImplementationOnce(() => { throw new Error("Native resume failed"); });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_START_FAILED" });
    expect(service.task(task.id, owner)).toMatchObject({ state: "failed", nativeSessionId: task.id });
    expect(firstLaunch).toHaveBeenCalledTimes(1);
    await service.start(task.id, owner);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["resume", task.id]);
  });

  it.each(["write", "resize"] as const)("handles a PTY %s failure while the process exits", async (operation) => {
    const task = await create();
    await service.start(task.id, owner);
    const socket = new FakeSocket();
    service.attach(task.id, owner, socket.ws, () => true);
    processes[0][operation].mockImplementationOnce(() => { throw new Error("exited"); });
    socket.input(operation === "write" ? { type: "input", data: "a" } : { type: "resize", cols: 143, rows: 39 });
    expect(socket.close).toHaveBeenCalledWith(1011, "Terminal unavailable");
    const peer = new FakeSocket();
    service.attach(task.id, owner, peer.ws, () => true);
    expect(peer.messages).not.toContainEqual({ type: "size", cols: 143, rows: 39 });
  });

  it("records the final edit of a deleted member and releases the project", async () => {
    const task = await create("codex", editor);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), "Final change\n");
    db.prepare("DELETE FROM users WHERE id = ?").run(editor.id);
    await service.reconcilePermissions(true);
    expect(recordHistory).toHaveBeenCalledWith(projectId, null, "file", ["main.tex"], { hasAgent: true });
    expect(db.prepare("SELECT author_id FROM project_edit_segments WHERE project_id = ? AND has_agent = 1").get(projectId))
      .toEqual({ author_id: null });
    const next = await create();
    await service.start(next.id, owner);
    expect(service.task(next.id, owner).state).toBe("running");
  });

  it("skips line-ending-only agent edits without losing a subsequent edit", async () => {
    const task = await create();
    fs.writeFileSync(workingFile(task), "before\r\n");
    await service.start(task.id, owner);
    fs.writeFileSync(workingFile(task), "before\n");
    await service.stop(task.id, owner);
    const edits = () => db.prepare("SELECT steps_json FROM project_edit_segments WHERE project_id = ? AND has_agent = 1").all(projectId);
    expect(edits()).toHaveLength(0);
    await service.start(task.id, owner);
    fs.writeFileSync(workingFile(task), "after\r\n");
    await service.stop(task.id, owner);
    expect(edits()).toHaveLength(1);
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("after\r\n");
  });

  it("isolates terminal access and implements single-input ownership and takeover", async () => {
    const task = await create(); await service.start(task.id, owner);
    const first = new FakeSocket(); const second = new FakeSocket();
    service.attach(task.id, owner, first.ws, () => true); service.attach(task.id, owner, second.ws, () => true);
    expect(() => service.attach(task.id, admin, new FakeSocket().ws, () => true)).toThrow();
    second.input({ type: "input", data: "ignored" }); expect(processes[0].write).not.toHaveBeenCalled();
    first.input({ type: "input", data: "hello" }); expect(processes[0].write).toHaveBeenCalledWith("hello");
    second.input({ type: "takeControl" }); second.input({ type: "resize", cols: 120, rows: 35 });
    expect(processes[0].resize).toHaveBeenCalledWith(120, 35);
    expect(first.messages).toContainEqual({ type: "size", cols: 120, rows: 35 });
    first.close(); processes[0].output("output\r\n");
    expect(second.messages.at(-1)).toEqual({ type: "output", data: "output\r\n" });
    const reconnect = new FakeSocket(); service.attach(task.id, owner, reconnect.ws, () => true);
    expect(reconnect.messages).toContainEqual({ type: "size", cols: 120, rows: 35 });
    expect(reconnect.messages).toContainEqual({ type: "output", data: "output\r\n" });
    second.input({ type: "resize", cols: -1, rows: 35 }); expect(second.close).toHaveBeenCalledWith(1008, "Invalid terminal message");
  });

  it("drops slow/expired attachments without stopping a task just because no browser is attached", async () => {
    const task = await create(); await service.start(task.id, owner);
    const slow = new FakeSocket(); const expired = new FakeSocket();
    service.attach(task.id, owner, slow.ws, () => true); service.attach(task.id, owner, expired.ws, () => false);
    slow.bufferedAmount = 1024 * 1024; processes[0].output("progress");
    expect(slow.close).toHaveBeenCalledWith(1013, expect.any(String));
    expect(expired.close).toHaveBeenCalledWith(1008, expect.any(String));
    expect(service.task(task.id, owner).state).toBe("running");
  });

  it("does not requery project permissions for every output chunk", async () => {
    const task = await create(); await service.start(task.id, owner);
    const socket = new FakeSocket(); service.attach(task.id, owner, socket.ws, () => true);
    const prepare = vi.spyOn(db, "prepare");
    try {
      for (let i = 0; i < 100; i++) processes[0].output("progress");
      expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT * FROM agent_tasks WHERE id = ?")).toHaveLength(1);
      expect(socket.messages.filter(message => message.type === "output")).toHaveLength(100);
    } finally { prepare.mockRestore(); }
  });

  it("stops executions when access is revoked, but preserves the task for cleanup", async () => {
    const task = await create("codex", editor); await service.start(task.id, editor);
    db.prepare("UPDATE project_members SET permission = 'read' WHERE user_id = ? AND project_id = ?").run(editor.id, projectId);
    await service.reconcilePermissions();
    expect(service.task(task.id, editor).state).toBe("stopped");
    await expect(service.start(task.id, editor)).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    await service.remove(task.id, admin, true);
    expect(service.list(admin, true, {}).total).toBe(0);
  });

  it("administrator disablement stops active executions while cleanup remains available", async () => {
    const task = await create(); await service.start(task.id, owner);
    await service.setPolicy({ allowed: [] });
    expect(service.task(task.id, owner).state).toBe("stopped");
    await service.remove(task.id, owner);
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
    expect(db.prepare("SELECT result FROM agent_cleanup_events WHERE task_id = ?").get(task.id)).toEqual({ result: "ok" });
  });

  it("stops only the deselected agent while other allowed agents continue", async () => {
    const codex = await create("codex");
    const opencode = await service.create(anotherProject(), owner, "opencode", "Other project");
    await service.start(codex.id, owner);
    await service.start(opencode.id, owner);
    await service.setPolicy({ allowed: ["opencode"] });
    expect(service.policy()).toEqual({ allowed: ["opencode"] });
    expect(service.task(codex.id, owner).state).toBe("stopped");
    expect(service.task(opencode.id, owner).state).toBe("running");
    await expect(service.start(codex.id, owner)).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    await service.remove(codex.id, owner);
  });

  it("keeps failed native cleanup retryable and never purges unrelated data", async () => {
    const task = await create(); await service.start(task.id, owner);
    vi.mocked(adapters[0].cleanup).mockRejectedValueOnce(new Error("cleanup unavailable"));
    fs.writeFileSync(path.join(root, "unrelated"), "keep");
    await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" });
    expect(service.task(task.id, owner)).toMatchObject({ cleanupState: "failed", state: "stopped", errorCode: "AGENT_CLEANUP_FAILED" });
    expect(fs.existsSync(workingFile(task))).toBe(true);
    await service.remove(task.id, admin, true);
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
    expect(fs.readFileSync(path.join(root, "unrelated"), "utf8")).toBe("keep");
  });

  it("manages only registered OpenCode sessions while preserving host credentials, native history and shared caches", async () => {
    const cache = path.join(root, "host-cache");
    const catalog = path.join(cache, "opencode", "models.json");
    fs.mkdirSync(path.dirname(catalog), { recursive: true });
    fs.writeFileSync(catalog, "shared model catalog");
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv("XDG_DATA_HOME", path.join(root, "host-data-without-credentials"));
    const filename = path.join(root, "host-opencode.db");
    vi.stubEnv("OPENCODE_DB", filename);
    const native = new Database(filename);
    native.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('ses_native'); CREATE TABLE credential (value TEXT); INSERT INTO credential VALUES ('host fixture credential')");
    native.close();
    vi.spyOn(registry, "adapter").mockImplementation((id) => id === "opencode" ? opencodeAdapter : adapters.find((adapter) => adapter.id === id)!);
    vi.mocked(registry.detect).mockResolvedValue({ executable: process.execPath, version: "2.1.4", features: new Set(["standalone"]) });

    const first = await create("opencode");
    const second = await service.create(anotherProject(), editor, "opencode", "Other project");
    for (const task of [first, second]) {
      for (const command of ["debug", "session"]) fs.copyFileSync(new URL("./fixtures/opencode-session.cjs", import.meta.url), workingFile(task, command));
    }
    await service.start(first.id, owner);
    await service.start(second.id, editor);
    const firstEnv = spawn.mock.calls[0][2].env;
    const secondEnv = spawn.mock.calls[1][2].env;
    expect(firstEnv.XDG_CACHE_HOME).toBe(cache);
    expect(secondEnv.XDG_CACHE_HOME).toBe(cache);
    expect(firstEnv.OPENCODE_DB).toBe(filename);
    expect(secondEnv.OPENCODE_DB).toBe(filename);
    const firstId = spawn.mock.calls[0][1].at(-1)!;
    const secondId = spawn.mock.calls[1][1].at(-1)!;
    expect(firstId).not.toBe(secondId);
    const conversations = new Database(filename);
    conversations.prepare("INSERT INTO session_v2 VALUES (?)").run(firstId);
    conversations.prepare("INSERT INTO session_v2 VALUES (?)").run(secondId);
    conversations.close();
    expect(service.list(admin, true, {}).tasks.map((task) => task.id).sort()).toEqual([first.id, second.id].sort());
    await expect(service.remove("ses_native", admin, true)).rejects.toMatchObject({ code: "AGENT_SESSION_NOT_FOUND" });
    await expect(service.stop("ses_native", admin, true)).rejects.toMatchObject({ code: "AGENT_SESSION_NOT_FOUND" });
    const retained = path.join(agentTaskRoot(config, second.id), "state", "private-context");
    fs.writeFileSync(retained, "other task state");

    await service.stop(first.id, owner);
    expect(service.task(first.id, owner)).toMatchObject({ nativeSessionId: firstId, canResume: true });
    await service.start(first.id, owner);
    expect(spawn.mock.calls.at(-1)![1]).toEqual(["--standalone", "--session", firstId]);
    await service.remove(first.id, owner);
    expect(fs.existsSync(agentTaskRoot(config, first.id))).toBe(false);
    expect(fs.readFileSync(catalog, "utf8")).toBe("shared model catalog");
    expect(fs.readFileSync(retained, "utf8")).toBe("other task state");
    expect(service.task(second.id, editor).state).toBe("running");
    const check = new Database(filename, { readonly: true });
    try {
      expect(check.prepare("SELECT id FROM session_v2 ORDER BY id").all()).toEqual(["ses_native", secondId].sort().map((id) => ({ id })));
      expect(check.prepare("SELECT value FROM credential").get()).toEqual({ value: "host fixture credential" });
    } finally { check.close(); }
  });

  it("retains an OpenCode task with a missing shared binding even when discovery cannot identify the CLI", async () => {
    const filename = path.join(root, "host-opencode.db");
    vi.stubEnv("OPENCODE_DB", filename);
    const dbNative = new Database(filename);
    try {
      dbNative.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('ses_native')");
      vi.spyOn(registry, "adapter").mockImplementation((id) => id === "opencode" ? opencodeAdapter : adapters.find((adapter) => adapter.id === id)!);
      vi.mocked(registry.detect).mockResolvedValue({ executable: process.execPath, version: "2.1.4", features: new Set(["standalone"]) });
      const task = await create("opencode");
      const fixture = new URL("./fixtures/opencode-session.cjs", import.meta.url);
      for (const command of ["debug", "session"]) fs.copyFileSync(fixture, workingFile(task, command));
      spawn.mockImplementationOnce((_executable, _args, options) => {
        options.beforeStart!();
        expect(db.prepare("SELECT native_session_storage FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ native_session_storage: "shared" });
        const process = new FakePty(); processes.push(process); return process;
      });
      await service.start(task.id, owner);
      const id = spawn.mock.calls.at(-1)![1].at(-1)!;
      dbNative.prepare("INSERT INTO session_v2 VALUES (?)").run(id);
      const binding = path.join(agentTaskRoot(config, task.id), "state", "opencode-session.json");
      const original = fs.readFileSync(binding);
      fs.unlinkSync(binding);
      vi.mocked(registry.detect).mockResolvedValue({ executable: null, version: null, features: new Set() });
      await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" });
      expect(service.task(task.id, owner)).toMatchObject({ cleanupState: "failed", nativeSessionId: null });
      expect(dbNative.prepare("SELECT id FROM session_v2 WHERE id = ?").get(id)).toEqual({ id });

      fs.writeFileSync(binding, original);
      vi.mocked(registry.detect).mockResolvedValue({ executable: process.execPath, version: "2.1.4", features: new Set(["standalone"]) });
      await service.remove(task.id, admin, true);
      expect(dbNative.prepare("SELECT id FROM session_v2").all()).toEqual([{ id: "ses_native" }]);
      expect(service.list(admin, true, {}).total).toBe(0);
    } finally { dbNative.close(); }
  });

  it("retains cleanup locators across deletion of projects/users and cleans owned resources", async () => {
    const task = await create(); await service.start(task.id, owner);
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    expect(service.list(admin, true, {}).total).toBe(1);
    await service.reconcilePermissions(true);
    expect(service.list(admin, true, {}).total).toBe(0);
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
  });

  it("cleans a shared OpenCode session after the project directory and database row have been deleted", async () => {
    const filename = path.join(root, "host-opencode.db");
    vi.stubEnv("OPENCODE_DB", filename);
    const native = new Database(filename);
    try {
      native.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); INSERT INTO session_v2 VALUES ('ses_native')");
      vi.spyOn(registry, "adapter").mockImplementation((id) => id === "opencode" ? opencodeAdapter : adapters.find((adapter) => adapter.id === id)!);
      vi.mocked(registry.detect).mockResolvedValue({ executable: process.execPath, version: "2.1.4", features: new Set(["standalone"]) });
      const task = await create("opencode");
      const fixture = new URL("./fixtures/opencode-session.cjs", import.meta.url);
      fs.copyFileSync(fixture, workingFile(task, "debug"));
      // Simulate an installed CLI independently of the removed source tree.
      fs.copyFileSync(fixture, path.join(agentTaskRoot(config, task.id), "state", "session"));
      await service.start(task.id, owner);
      const nativeId = spawn.mock.calls.at(-1)![1].at(-1)!;
      native.prepare("INSERT INTO session_v2 VALUES (?)").run(nativeId);
      await service.stop(task.id, owner);
      removeProjectDirectory(config, projectId);
      db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
      await service.reconcilePermissions(true);
      expect(service.list(admin, true, {}).total).toBe(0);
      expect(native.prepare("SELECT id FROM session_v2").all()).toEqual([{ id: "ses_native" }]);
      expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
      expect(fs.existsSync(sourceRoot(config, projectId))).toBe(false);
    } finally { native.close(); }
  });

  it("preserves orphan records when native cleanup fails", async () => {
    const task = await create(); await service.start(task.id, owner);
    vi.mocked(adapters[0].cleanup).mockRejectedValueOnce(new Error("cleanup unavailable"));
    db.prepare("UPDATE projects SET owner_id = ? WHERE id = ?").run(admin.id, projectId);
    db.prepare("DELETE FROM users WHERE id = ?").run(owner.id);
    await service.reconcilePermissions(true);
    expect(service.list(admin, true, {}).tasks[0]).toMatchObject({ id: task.id, projectName: "Paper", userName: owner.display_name, userUsername: null, cleanupState: "failed", state: "stopped" });
    await service.remove(task.id, admin, true);
    expect(service.list(admin, true, {}).total).toBe(0);
  });

  it("reclaims state after failed cleanup without removing the task prematurely", async () => {
    const task = await create(); await service.start(task.id, owner);
    vi.mocked(adapters[0].cleanup).mockRejectedValueOnce(new Error("unavailable"));
    await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" });
    expect(service.task(task.id, owner).cleanupState).toBe("failed");
    expect(db.prepare("SELECT native_cleanup_done FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ native_cleanup_done: 0 });
    await service.remove(task.id, owner);
    expect(service.list(owner, false, {}).total).toBe(0);
  });

  it("continues local cleanup after partial removal destroys the Claude binding and the service restarts", async () => {
    const host = path.join(root, "host-claude");
    const transcripts = path.join(host, "projects", "paper");
    fs.mkdirSync(transcripts, { recursive: true });
    const unrelated = path.join(transcripts, `${randomUUID()}.jsonl`);
    fs.writeFileSync(unrelated, "other conversation");
    vi.stubEnv("CLAUDE_CONFIG_DIR", host);
    vi.spyOn(registry, "adapter").mockImplementation((id) => id === "claude" ? claudeAdapter : adapters.find((adapter) => adapter.id === id)!);
    const task = await create("claude");
    await service.start(task.id, owner);
    const transcript = path.join(transcripts, `${task.id}.jsonl`);
    fs.writeFileSync(transcript, "{}");
    await service.stop(task.id, owner);
    const taskRoot = agentTaskRoot(config, task.id);
    const binding = path.join(taskRoot, "state", "claude-session.json");
    const originalRm = fs.promises.rm.bind(fs.promises);
    const remove = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (target === taskRoot) {
        fs.unlinkSync(binding);
        throw Object.assign(new Error("Partial task directory removal"), { code: "EACCES" });
      }
      return originalRm(target, options);
    });
    try { await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" }); }
    finally { remove.mockRestore(); }
    expect(fs.existsSync(binding)).toBe(false);
    expect(fs.existsSync(transcript)).toBe(false);
    expect(db.prepare("SELECT native_cleanup_done FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ native_cleanup_done: 1 });
    expect(service.task(task.id, owner)).toMatchObject({ cleanupState: "failed", canResume: false });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_SESSION_BUSY" });
    await service.stop(task.id, owner);
    await service.dispose();
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    // Finishing local cleanup needs neither a binding nor an installed CLI.
    vi.mocked(registry.detect).mockRejectedValue(new Error("CLI no longer installed"));
    await service.remove(task.id, admin, true);
    expect(service.list(admin, true, {}).total).toBe(0);
    expect(fs.existsSync(taskRoot)).toBe(false);
    expect(fs.readFileSync(unrelated, "utf8")).toBe("other conversation");
    expect(fs.existsSync(workingFile(task))).toBe(true);
  });

  it("retries deletion after local files are gone but the final database transaction failed", async () => {
    const task = await create(); await service.start(task.id, owner);
    db.exec("CREATE TRIGGER fail_agent_delete BEFORE DELETE ON agent_tasks BEGIN SELECT RAISE(ABORT, 'Injected deletion failure'); END");
    await expect(service.remove(task.id, owner)).rejects.toMatchObject({ code: "AGENT_CLEANUP_FAILED" });
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
    expect(db.prepare("SELECT native_cleanup_done FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ native_cleanup_done: 1 });
    expect(db.prepare("SELECT result FROM agent_cleanup_events WHERE task_id = ? AND action = 'delete'").all(task.id)).toEqual([{ result: "failed" }]);
    expect(adapters[0].cleanup).toHaveBeenCalledOnce();
    db.exec("DROP TRIGGER fail_agent_delete");
    await service.remove(task.id, owner);
    expect(adapters[0].cleanup).toHaveBeenCalledOnce();
    expect(service.list(owner, false, {}).total).toBe(0);
  });

  it("does not start processes when PTY support is missing", async () => {
    const task = await create(); await service.dispose();
    service = new AgentService({ config, db, collaboration, projectMutations: new ProjectMutationCoordinator(collaboration), recordHistory, recordEdits: () => undefined }, { registry, loadPty: async () => null });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_PTY_UNAVAILABLE" });
    expect(service.task(task.id, owner).state).toBe("ready");
    expect((await service.catalog()).ptyAvailable).toBe(false);
  });

  it("handles process launch failure without leaving a task apparently running", async () => {
    const task = await create(); spawn.mockImplementationOnce(() => { throw new Error("native spawn failure"); });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_START_FAILED" });
    expect(service.task(task.id, owner)).toMatchObject({ state: "failed", errorCode: "AGENT_START_FAILED" });
  });

  it("lets Stop recover a retained launch record without restarting the service", async () => {
    const task = await create();
    const next = await create("claude", editor);
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    spawn.mockImplementationOnce((_executable, _args, options) => {
      fs.writeFileSync(options.executionFile!, JSON.stringify({
        version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null
      }));
      throw new Error("Launch failed and retained its execution record");
    });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_RECOVERY_FAILED" });
    expect(service.task(task.id, owner)).toMatchObject({ state: "stopping", errorCode: "AGENT_RECOVERY_FAILED" });
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBe(task.id);
    await expect(service.start(next.id, editor)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    expect(await service.stop(task.id, owner)).toMatchObject({ state: "stopped", errorCode: null });
    expect(fs.existsSync(filename)).toBe(false);
    expect((await service.start(next.id, editor)).state).toBe("running");
  });

  it("persists native cleanup ownership before the launcher may create a conversation", async () => {
    const task = await create();
    spawn.mockImplementationOnce((_command, _args, options) => {
      options.beforeStart?.();
      expect(db.prepare("SELECT ever_started FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ ever_started: 1 });
      throw new Error("Execution interrupted after the launch permit");
    });
    await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_START_FAILED" });
    await service.remove(task.id, owner);
    expect(adapters[0].cleanup).toHaveBeenCalled();
  });

  it.each(["membership", "policy"])("denies native launch if %s is revoked while the launcher is preparing", async (revocation) => {
    const task = await create("codex", editor);
    const next = await create("claude", owner);
    const launched = vi.fn();
    const waiting = deferred<void>();
    const permit = deferred<void>();
    spawn.mockImplementationOnce(async (_command, _args, options) => {
      waiting.resolve();
      await permit.promise;
      options.beforeStart!();
      launched();
      const process = new FakePty(); processes.push(process); return process;
    });
    const starting = service.start(task.id, editor);
    const rejected = expect(starting).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    try {
      await Promise.race([waiting.promise, starting]);
      if (revocation === "membership") {
        db.prepare("UPDATE project_members SET permission = 'read' WHERE user_id = ? AND project_id = ?").run(editor.id, projectId);
        await service.reconcilePermissions();
      } else await service.setPolicy({ allowed: ["claude"] });
    } finally {
      permit.resolve();
      await rejected;
    }
    expect(launched).not.toHaveBeenCalled();
    expect(db.prepare("SELECT ever_started FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ ever_started: 0 });
    expect(service.task(task.id, editor)).toMatchObject({ state: "failed", errorCode: "AGENT_DISABLED" });
    expect((await service.start(next.id, owner)).state).toBe("running");
  });

  it("releases naturally exited executions without automatically restarting them", async () => {
    const task = await create(); await service.start(task.id, owner);
    processes[0].end(7);
    await vi.waitFor(() => expect(service.task(task.id, owner)).toMatchObject({ state: "exited", exitCode: 7, nativeSessionId: task.id }));
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(workingFile(task))).toBe(true);
  });

  it("marks previous executions interrupted on restart without launching them", async () => {
    const task = await create();
    db.prepare("UPDATE agent_tasks SET state = 'running', ever_started = 1 WHERE id = ?").run(task.id);
    await service.dispose();
    service = new AgentService({ config, db, collaboration, projectMutations: new ProjectMutationCoordinator(collaboration), recordHistory, recordEdits: () => undefined }, { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    expect(service.task(task.id, owner).state).toBe("interrupted"); expect(spawn).not.toHaveBeenCalled();
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["resume", task.id]);
  });

  it("cancels a durable uncommitted execution on restart before releasing its project", async () => {
    const task = await create();
    await service.dispose();
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    db.prepare("UPDATE agent_tasks SET state = 'starting' WHERE id = ?").run(task.id);
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();
    expect(fs.existsSync(filename)).toBe(false);
    expect(service.task(task.id, owner)).toMatchObject({ state: "interrupted", errorCode: null });
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(recordHistory).toHaveBeenCalledWith(projectId, owner.id, "file", undefined, { hasAgent: true, throwOnFailure: true });
    await service.start(task.id, owner);
    expect(service.task(task.id, owner).state).toBe("running");
  });

  it("retries the outstanding recovery snapshot after restart even after reaping removed the execution file", async () => {
    const task = await create();
    const next = await create();
    await service.dispose();
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    const restart = () => new AgentService({ config, db, collaboration, projectMutations: new ProjectMutationCoordinator(collaboration),
      recordHistory, recordEdits: () => undefined }, { registry });
    recordHistory.mockImplementationOnce(() => { throw new Error("snapshot write failed"); });
    service = restart();
    await service.ready();
    expect(fs.existsSync(filename)).toBe(false);
    await expect(service.start(next.id, owner)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
    expect(service.task(task.id, owner).errorCode).toBe("AGENT_RECOVERY_FAILED");
    recordHistory.mockClear();
    service = restart(); // Simulate losing the first service's in-memory claim.
    await service.ready();
    expect(recordHistory).toHaveBeenCalledOnce();
    expect(service.task(task.id, owner)).toMatchObject({ state: "interrupted", errorCode: null });
    expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    await service.dispose();
    service = restart();
    await service.ready();
    expect(recordHistory).toHaveBeenCalledOnce();
  });

  it("keeps an unverifiable recovered task manageable and blocks project replacement or duplicate execution", async () => {
    const task = await create();
    const next = await create("claude", editor);
    await service.dispose();
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    try {
      await service.ready();
      expect(service.list(admin, true, { state: "running" }).tasks).toEqual(expect.arrayContaining([expect.objectContaining({
        id: task.id, state: "stopping", errorCode: "AGENT_RECOVERY_FAILED"
      })]));
      expect(service.list(editor, false, { project: projectId }).activeTaskId).toBe(task.id);
      await expect(service.start(next.id, editor)).rejects.toMatchObject({ code: "AGENT_PROJECT_BUSY" });
      await expect(service.start(task.id, owner)).rejects.toMatchObject({ code: "AGENT_RECOVERY_FAILED" });
      const replace = vi.fn();
      await expect(coordinator.runExclusive(projectId, "test replacement", replace)).rejects.toMatchObject({ code: "AGENT_RECOVERY_FAILED" });
      expect(replace).not.toHaveBeenCalled();
      await expect(service.remove(task.id, admin, true)).rejects.toMatchObject({ code: "AGENT_RECOVERY_FAILED" });
      expect(fs.existsSync(filename)).toBe(true);
      expect(service.task(task.id, admin, true).cleanupState).toBe("failed");
      // The administrator can retry after fixing host/process metadata; no
      // record or native conversation is silently forgotten in the meantime.
      fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
      await service.remove(task.id, admin, true);
      expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
      expect(service.list(editor, false, { project: projectId }).activeTaskId).toBeNull();
      await service.start(next.id, editor);
      expect(service.task(next.id, editor).state).toBe("running");
    } finally {
      if (fs.existsSync(filename)) {
        fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
        await service.stop(task.id, admin, true);
      }
    }
  });

  it("relaunches an unused interrupted task after restart without requiring a new task", async () => {
    const task = await create("opencode");
    vi.spyOn(adapters[1], "findNativeSession").mockResolvedValue({ status: "empty" });
    db.prepare("UPDATE agent_tasks SET state = 'running', ever_started = 1 WHERE id = ?").run(task.id);
    await service.dispose();
    service = new AgentService({ config, db, collaboration, projectMutations: new ProjectMutationCoordinator(collaboration), recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    expect(service.task(task.id, owner)).toMatchObject({ state: "interrupted", canResume: false });
    await service.start(task.id, owner);
    expect(spawn.mock.calls.at(-1)?.[1]).toEqual([]);
  });

  it("paginates task metadata without enforcing a task-count limit", async () => {
    const task = await create();
    const insert = db.prepare("INSERT INTO agent_tasks (id, project_id, user_id, project_name, user_name, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, 'Paper', 'Owner', 'codex', 'Another task', ?, ?)");
    for (let i = 0; i < 50; i++) insert.run(randomUUID(), projectId, owner.id, task.createdAt, task.updatedAt);
    const first = service.list(admin, true, {});
    const second = service.list(owner, false, { page: "2" });
    expect(first).toMatchObject({ total: 51, page: 1, pageSize: 50 });
    expect(first.tasks).toHaveLength(50);
    expect(second).toMatchObject({ total: 51, page: 2, pageSize: 50 });
    expect(second.tasks).toHaveLength(1);
    expect(new Set([...first.tasks, ...second.tasks].map((entry) => entry.id)).size).toBe(51);
    expect(service.list(owner, false, { page: "99" })).toEqual(second);
    expect(service.list(owner, false, { page: "invalid" }).page).toBe(1);
    expect(service.list(editor, false, {})).toMatchObject({ tasks: [], total: 0, page: 1, pageSize: 50 });
  });
});

describe("agent direct project editing", () => {
  it("copies fixed instructions only on launch and records the new project file", async () => {
    const task = await create("claude", editor);
    expect(fs.existsSync(workingFile(task, "AGENTS.md"))).toBe(false);
    const update = vi.spyOn(collaboration, "updateFile");
    await service.start(task.id, editor);
    const template = fs.readFileSync(new URL("../templates/agents/AGENTS.md", import.meta.url), "utf8");
    expect(fs.readFileSync(workingFile(task, "AGENTS.md"), "utf8")).toBe(template);
    expect(template).toContain("../output");
    expect(template).toContain("TEXLITE_COMPILE_LOG");
    expect(template).toContain("LaTeX and academic-writing assistant");
    expect(template).toContain("Refuse out-of-scope requests before using tools.");
    expect(template).toContain("Never fabricate references, quotations, experimental results");
    expect(fs.existsSync(workingFile(task, "CLAUDE.md"))).toBe(false);
    expect(template).not.toContain(root);
    expect(update).toHaveBeenCalledWith(projectId, "AGENTS.md", template, editor.id);
    expect(recordHistory).toHaveBeenCalledWith(projectId, editor.id, "file", ["AGENTS.md"]);
    await service.stop(task.id, editor);
    recordHistory.mockClear();
    await service.start(task.id, editor);
    expect(fs.readFileSync(workingFile(task, "AGENTS.md"), "utf8")).toBe(template);
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it.each(["# Custom project instructions\nKeep this verbatim.\n", ""])("preserves an existing AGENTS.md verbatim: %j", async (content) => {
    const task = await create();
    fs.writeFileSync(workingFile(task, "AGENTS.md"), content);
    await service.start(task.id, owner);
    expect(fs.readFileSync(workingFile(task, "AGENTS.md"), "utf8")).toBe(content);
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it("does not start a CLI when instructions cannot be copied, and releases the project claim", async () => {
    const task = await create();
    const copy = vi.spyOn(fs.promises, "copyFile").mockRejectedValueOnce(Object.assign(new Error("Instructions unwritable"), { code: "EACCES" }));
    try {
      await expect(service.start(task.id, owner)).rejects.toThrow("Instructions unwritable");
      expect(spawn).not.toHaveBeenCalled();
      expect(service.list(owner, false, { project: projectId }).activeTaskId).toBeNull();
    } finally { copy.mockRestore(); }
    await service.start(task.id, owner);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("runs a real PTY with a deterministic local CLI without calling any model", async (test) => {
    const factory = await loadAgentPty();
    if (!factory) { test.skip(); return; }
    const task = await create();
    await service.dispose();
    adapters[0].start = () => ({ executable: process.execPath, args: ["-e", `
      const fs = require('node:fs');
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore'});
      process.stdout.write('CHILD:' + child.pid + '\\r\\n');
      process.stdout.write('NATIVE_READY\\r\\n');
      process.stdin.on('data', data => { fs.writeFileSync('agent.txt', data); process.stdout.write('NATIVE_REPLY\\r\\n'); });
      setInterval(() => {}, 1000);
    `], env: { PATH: process.env.PATH ?? "", TERM: "xterm-256color" } });
    service = new AgentService({ config, db, collaboration, projectMutations: new ProjectMutationCoordinator(collaboration), recordHistory,
      recordEdits: (id, edits) => new ProjectEditHistoryService(db).record(id, edits) }, { registry, loadPty: async () => factory });
    await service.start(task.id, owner);
    const socket = new FakeSocket(); service.attach(task.id, owner, socket.ws, () => true);
    await vi.waitFor(() => expect(socket.messages.some((message) => message.type === "output" && message.data.includes("NATIVE_READY"))).toBe(true));
    socket.input({ type: "input", data: "hello\r" });
    await vi.waitFor(() => expect(fs.existsSync(workingFile(task, "agent.txt"))).toBe(true));
    expect(fs.existsSync(path.join(sourceRoot(config, projectId), "agent.txt"))).toBe(true);
    await service.stop(task.id, owner);
    expect(service.task(task.id, owner).state).toBe("stopped");
    if (process.platform === "linux") {
      const output = socket.messages.filter((message) => message.type === "output").map((message) => message.data).join("");
      const child = output.match(/CHILD:(\d+)/)?.[1]; expect(child).toBeDefined();
      try { expect(fs.readFileSync(`/proc/${child}/stat`, "utf8").split(") ")[1][0]).toBe("Z"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "agent.txt"), "utf8")).toContain("hello");
  });

  it("attributes direct edits to the initiating user and preserves project source when deleting a task", async () => {
    const task = await create("claude", editor);
    const before = fs.readFileSync(workingFile(task), "utf8");
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), before + "\nAgent revision.\n");
    await service.stop(task.id, editor);
    // The initiating user stays the author; the flag records that a coding agent wrote it.
    expect(db.prepare("SELECT author_id, has_agent FROM project_edit_segments WHERE project_id = ?").get(projectId)).toEqual({ author_id: editor.id, has_agent: 1 });
    expect(recordHistory).toHaveBeenCalledWith(projectId, editor.id, "file", ["main.tex"], { hasAgent: true });
    await service.remove(task.id, editor);
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe(before + "\nAgent revision.\n");
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
  });

  it("synchronizes disk writes to a live Yjs room and updates comment anchors", async () => {
    const room = await liveRoom();
    const before = room.doc.getText("source:main.tex").toString();
    const anchor = createSourceAnchor(before, 0, 14);
    const commentId = randomUUID();
    db.prepare("INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset, context_before, context_after, created_at, updated_at) VALUES (?, ?, 'main.tex', ?, 'Review', ?, ?, ?, ?, ?, ?, ?)")
      .run(commentId, projectId, owner.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, new Date().toISOString(), new Date().toISOString());
    const task = await create("codex", editor);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), "% Added by agent\n" + before);
    await vi.waitFor(() => expect(collaboration.fileContent(projectId, "main.tex")).toBe("% Added by agent\n" + before), { timeout: 3000 });
    expect(db.prepare("SELECT start_offset FROM comments WHERE id = ?").get(commentId)).toEqual({ start_offset: 17 });
    expect(db.prepare("SELECT author_id FROM project_edit_segments WHERE project_id = ?").get(projectId)).toEqual({ author_id: editor.id });
    await service.stop(task.id, editor);
  });

  it.each([false, true])("detaches comments after an unrelated agent rewrite and recovers the original on undo (live room: %s)", async (live) => {
    const before = "\\documentclass{article}\n\\begin{document}\n\\begin{itemize}\n  \\item First item $x^10$\n  \\item Second one\n\\end{itemize}\n\\end{document}\n";
    const after = "\\documentclass{article}\n\\begin{document}\n\\section{Features}\nProjects support folders, ZIP import/export, sharing and a private citation library. Editing is based on CodeMirror, with LaTeX and BibTeX highlighting, completion, SyncTeX navigation and optional Vim mode. Real-time collaboration is built on Yjs, with comments, replies and reviewer permissions.\n\\end{document}\n";
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), before);
    const room = live ? await liveRoom() : null;
    const selected = "  \\item Second one";
    const anchor = createSourceAnchor(before, before.indexOf(selected), before.indexOf(selected) + selected.length);
    const commentId = randomUUID();
    db.prepare("INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset, context_before, context_after, created_at, updated_at) VALUES (?, ?, 'main.tex', ?, 'Review', ?, ?, ?, ?, ?, ?, ?)")
      .run(commentId, projectId, owner.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, new Date().toISOString(), new Date().toISOString());
    const task = await create("codex", editor);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), after);
    await service.stop(task.id, editor);
    const read = () => db.prepare("SELECT selected_text, orphaned, start_offset FROM comments WHERE id = ?").get(commentId);
    expect(read()).toMatchObject({ selected_text: selected, orphaned: 1 });
    if (room) expect(room.doc.getText("source:main.tex").toString()).toBe(after);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), before);
    await service.stop(task.id, editor);
    expect(read()).toMatchObject({ selected_text: selected, orphaned: 0, start_offset: anchor.startOffset });
    if (room) expect(room.doc.getText("source:main.tex").toString()).toBe(before);
  });

  it("keeps actual human edits distinct from inferred agent edits in the same flush", async () => {
    const before = "Before\nWe use large models.\nAfter";
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), before);
    const room = await liveRoom();
    const selected = "We use large models.";
    const anchor = createSourceAnchor(before, before.indexOf(selected), before.indexOf(selected) + selected.length);
    const commentId = randomUUID();
    db.prepare("INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset, context_before, context_after, created_at, updated_at) VALUES (?, ?, 'main.tex', ?, 'Review', ?, ?, ?, ?, ?, ?, ?)")
      .run(commentId, projectId, owner.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, new Date().toISOString(), new Date().toISOString());
    const text = room.doc.getText("source:main.tex");
    room.doc.transact(() => text.insert(before.indexOf("large") + 5, " language"), { socket: {}, user: editor });
    const after = text.toString().replace("large", "small");
    expect(collaboration.importExternalText(projectId, "main.tex", after, editor.id)).toBe(true);
    expect(collaboration.flushProject(projectId)?.ok).toBe(true);
    expect(db.prepare("SELECT selected_text, orphaned FROM comments WHERE id = ?").get(commentId))
      .toEqual({ selected_text: "We use small language models.", orphaned: 0 });
  });

  it.each(["browser", "agent-live", "agent-cold", "agent-hydrated"] as const)(
    "retains reversible large replacements from %s without per-span truncation", async (mode) => {
      const filePath = path.join(sourceRoot(config, projectId), "main.tex");
      const before = "\\begin{abstract}\n" + "甲".repeat(7500) + "\n\\end{abstract}\n";
      const after = "\\begin{abstract}\n" + "乙".repeat(8000) + "\n\\end{abstract}\n";
      fs.writeFileSync(filePath, before);
      if (mode === "browser") {
        const room = await liveRoom();
        const text = room.doc.getText("source:main.tex");
        room.doc.transact(() => { text.delete(0, text.length); text.insert(0, after); }, { socket: {}, user: editor });
        expect(collaboration.flushProject(projectId)?.ok).toBe(true);
      } else {
        if (mode === "agent-live") await liveRoom();
        const task = await create("codex", editor);
        await service.start(task.id, editor);
        fs.writeFileSync(filePath, after);
        if (mode === "agent-hydrated") await liveRoom();
        await service.stop(task.id, editor);
      }
      const rows = db.prepare("SELECT steps_json, author_id FROM project_edit_segments WHERE project_id = ? AND file_path = 'main.tex'")
        .all(projectId) as { steps_json: string; author_id: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].author_id).toBe(editor.id);
      const steps = JSON.parse(rows[0].steps_json) as EditHistoryStep[];
      // Replay persisted replacements, not a second diff, to verify their full payload and coordinates.
      let restored = after;
      for (const step of [...steps].reverse()) {
        for (const span of [...step.spans].reverse()) {
          expect(span.truncated).toBe(false);
          expect(span.deletedPreview.length).toBe(span.deletedLength);
          expect(span.insertedPreview.length).toBe(span.insertedLength);
          expect(restored.slice(span.afterStart, span.afterEnd)).toBe(span.insertedPreview);
          restored = restored.slice(0, span.afterStart) + span.deletedPreview + restored.slice(span.afterEnd);
        }
      }
      expect(restored).toBe(before);
      const result = new ProjectEditHistoryService(db).selectionHistory(projectId, "main.tex", after, 0, after.length);
      expect(result.chainComplete).toBe(true);
      expect(result.entries[0].contentTruncated).toBe(true);
      expect(result.baseline).toEqual({ content: `${before.slice(0, 2999)}…${before.slice(-2999)}`, contentTruncated: true });
    }
  );

  it("keeps the many-span Yjs fallback reversible for formatter-sized transactions", async () => {
    const before = Array.from({ length: 110 }, (_, index) => `Original paragraph ${index}.\n`).join("");
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), before);
    const room = await liveRoom();
    const text = room.doc.getText("source:main.tex");
    room.doc.transact(() => {
      for (let position = before.length - 1; position >= 0; position--) {
        if (before[position] === "\n") text.insert(position, "!");
      }
    }, { socket: {}, user: owner });
    expect(collaboration.flushProject(projectId)?.ok).toBe(true);
    const row = db.prepare("SELECT steps_json FROM project_edit_segments WHERE project_id = ?").get(projectId) as { steps_json: string };
    const steps = JSON.parse(row.steps_json) as EditHistoryStep[];
    expect(steps[0].spans).toHaveLength(1);
    expect(steps[0].spans[0]).toMatchObject({ truncated: false });
    expect(steps[0].spans[0].deletedLength).toBeGreaterThan(1200);
    const result = new ProjectEditHistoryService(db).selectionHistory(projectId, "main.tex", text.toString(), 0, text.length);
    expect(result).toMatchObject({ chainComplete: true, baseline: { content: before, contentTruncated: false } });
  });

  it("merges non-overlapping human drafts before autosave and retains both authors in edit history", async () => {
    const room = await liveRoom();
    const task = await create("codex", editor);
    const text = room.doc.getText("source:main.tex");
    const before = text.toString();
    await service.start(task.id, editor);
    room.doc.transact(() => text.insert(text.length, "\nHuman appendix.\n"), { socket: {}, user: owner });
    fs.writeFileSync(workingFile(task), "% Agent header\n" + before);
    const receipt = collaboration.flushProject(projectId);
    expect(receipt?.ok).toBe(true);
    expect(text.toString()).toBe("% Agent header\n" + before + "\nHuman appendix.\n");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe(text.toString());
    expect(db.prepare("SELECT DISTINCT author_id FROM project_edit_segments WHERE project_id = ?").all(projectId)).toEqual(expect.arrayContaining([{ author_id: owner.id }, { author_id: editor.id }]));
    await service.stop(task.id, editor);
  });

  it("does not misattribute ordinary browser saves or HTTP file writes to the agent", async () => {
    const room = await liveRoom();
    const task = await create("claude", editor);
    await service.start(task.id, editor);
    const text = room.doc.getText("source:main.tex");
    room.doc.transact(() => text.insert(text.length, "\nHuman only.\n"), { socket: {}, user: owner });
    collaboration.flushProject(projectId);
    const content = text.toString() + "\nHTTP update.\n";
    fs.writeFileSync(workingFile(task), content);
    collaboration.updateFile(projectId, "main.tex", content, owner.id);
    await service.stop(task.id, editor);
    expect(db.prepare("SELECT DISTINCT author_id FROM project_edit_segments WHERE project_id = ?").all(projectId)).toEqual([{ author_id: owner.id }]);
  });

  it("records an external edit even if a cold room hydrates it before the next poll", async () => {
    const task = await create("codex", editor);
    await service.start(task.id, editor);
    const next = fs.readFileSync(workingFile(task), "utf8") + "\nAgent edit before reconnect\n";
    fs.writeFileSync(workingFile(task), next);
    await liveRoom();
    await service.stop(task.id, editor);
    expect(collaboration.fileContent(projectId, "main.tex")).toBe(next);
    expect(db.prepare("SELECT DISTINCT author_id FROM project_edit_segments WHERE project_id = ?").all(projectId)).toEqual([{ author_id: editor.id }]);
  });

  it("keeps cold-room agent edits and deletions after a prior collaboration room evicted", async () => {
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "obsolete.tex"), "remove me");
    const firstRoom = await liveRoom();
    firstRoom.doc.getText("source:main.tex").insert(0, "% before agent\n");
    collaboration.flushProject(projectId);
    const internals = collaboration as unknown as { destroyRoom: (room: { doc: Y.Doc }) => void };
    internals.destroyRoom(firstRoom);
    expect(collaboration.stats().rooms).toBe(0);
    expect(fs.existsSync(collaborationStatePath(config, projectId))).toBe(true);

    const task = await create("codex", editor);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), "edited by cold agent\n");
    fs.writeFileSync(workingFile(task, "agent-note.tex"), "new file\n");
    fs.rmSync(workingFile(task, "obsolete.tex"));
    await service.stop(task.id, editor);

    const reopened = await liveRoom();
    expect(reopened.doc.getText("source:main.tex").toString()).toBe("edited by cold agent\n");
    expect(reopened.doc.getText("source:agent-note.tex").toString()).toBe("new file\n");
    expect(reopened.doc.getText("source:obsolete.tex").toString()).toBe("");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("edited by cold agent\n");
    expect(fs.readFileSync(workingFile(task, "agent-note.tex"), "utf8")).toBe("new file\n");
    expect(fs.existsSync(workingFile(task, "obsolete.tex"))).toBe(false);
  });

  it("persists synced collaboration.bin immediately when a cold room hydrates an active agent's disk edit", async () => {
    const firstRoom = await liveRoom();
    firstRoom.doc.getText("source:main.tex").insert(0, "% before agent\n");
    collaboration.flushProject(projectId);
    const internals = collaboration as unknown as { destroyRoom: (room: { doc: Y.Doc }) => void };
    internals.destroyRoom(firstRoom);

    const task = await create("codex", editor);
    await service.start(task.id, editor);
    fs.writeFileSync(workingFile(task), "agent live disk edit\n");

    const hydrated = await liveRoom();
    expect(hydrated.doc.getText("source:main.tex").toString()).toBe("agent live disk edit\n");
    const persisted = new Y.Doc();
    try {
      Y.applyUpdate(persisted, collaborationStateUpdate(fs.readFileSync(collaborationStatePath(config, projectId))));
      expect(persisted.getText("source:main.tex").toString()).toBe("agent live disk edit\n");
    } finally { persisted.destroy(); }
    await service.stop(task.id, editor);
  });

  it("preserves crashed agent edits across startup recovery and blocks stale collaboration.bin during failed recovery", async () => {
    const firstRoom = await liveRoom();
    firstRoom.doc.getText("source:main.tex").insert(0, "% before crash\n");
    collaboration.flushProject(projectId);
    const internals = collaboration as unknown as { destroyRoom: (room: { doc: Y.Doc }) => void };
    internals.destroyRoom(firstRoom);

    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "crashed agent edit\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');

    // Failed startup recovery must keep pre-crash collaboration.bin from overwriting disk.
    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();
    expect(service.task(task.id, owner).errorCode).toBe("AGENT_RECOVERY_FAILED");
    const duringFailure = await liveRoom();
    expect(duringFailure.doc.getText("source:main.tex").toString()).toBe("crashed agent edit\n");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("crashed agent edit\n");

    // Once execution metadata is fixed and recovery finishes, collaboration state resets cleanly from disk.
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    await service.stop(task.id, owner);
    expect(fs.existsSync(collaborationStatePath(config, projectId))).toBe(false);
    const afterRecovery = await liveRoom();
    expect(afterRecovery.doc.getText("source:main.tex").toString()).toBe("crashed agent edit\n");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("crashed agent edit\n");
  });

  it("flushes unsaved live collaborator edits before retrying agent recovery", async () => {
    const firstRoom = await liveRoom();
    firstRoom.doc.getText("source:main.tex").insert(0, "% before crash\n");
    collaboration.flushProject(projectId);
    const internals = collaboration as unknown as { destroyRoom: (room: { doc: Y.Doc }) => void };
    internals.destroyRoom(firstRoom);

    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "crashed agent edit\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();
    expect(service.task(task.id, owner).errorCode).toBe("AGENT_RECOVERY_FAILED");

    // User opens the project and types while recovery is pending, before autosave fires.
    const duringFailure = await liveRoom();
    const text = duringFailure.doc.getText("source:main.tex");
    duringFailure.doc.transact(() => text.insert(text.length, "LIVE collaborator edit\n"), { socket: {}, user: owner });
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("crashed agent edit\n");

    // Unedited files touched on disk before reaping must also survive recovery.
    fs.writeFileSync(workingFile(task, "agent-late.tex"), "late agent file\n");

    // If flushing live edits fails, recovery must fail without discarding the room.
    const originalRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === workingFile(task)) throw new Error("Simulated disk failure");
      return originalRename(from, to);
    });
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    try {
      await expect(service.stop(task.id, owner)).rejects.toMatchObject({ code: "AGENT_RECOVERY_FAILED" });
      expect(duringFailure.doc.getText("source:main.tex").toString()).toBe("crashed agent edit\nLIVE collaborator edit\n");
    } finally { renameSpy.mockRestore(); }

    let diskAtSnapshot = "";
    recordHistory.mockImplementationOnce(() => {
      diskAtSnapshot = fs.readFileSync(workingFile(task), "utf8");
    });
    await service.stop(task.id, owner);

    const expected = "crashed agent edit\nLIVE collaborator edit\n";
    expect(diskAtSnapshot).toBe(expected);
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe(expected);
    expect(fs.readFileSync(workingFile(task, "agent-late.tex"), "utf8")).toBe("late agent file\n");
    const afterRecovery = await liveRoom();
    expect(afterRecovery.doc.getText("source:main.tex").toString()).toBe(expected);
    expect(afterRecovery.doc.getText("source:agent-late.tex").toString()).toBe("late agent file\n");
  });

  it("merges non-overlapping late agent disk edits with live collaborator edits during recovery retry", async () => {
    const firstRoom = await liveRoom();
    firstRoom.doc.getText("source:main.tex").insert(0, "% before crash\n");
    collaboration.flushProject(projectId);
    const internals = collaboration as unknown as { destroyRoom: (room: { doc: Y.Doc }) => void };
    internals.destroyRoom(firstRoom);

    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "crashed agent edit\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();
    expect(service.task(task.id, owner).errorCode).toBe("AGENT_RECOVERY_FAILED");

    // User opens project and edits the end of main.tex while an unreaped agent
    // modifies the top of the same file on disk.
    const duringFailure = await liveRoom();
    const text = duringFailure.doc.getText("source:main.tex");
    duringFailure.doc.transact(() => text.insert(text.length, "LIVE collaborator edit\n"), { socket: {}, user: owner });
    fs.writeFileSync(workingFile(task), "late agent edit\ncrashed agent edit\n");

    let diskAtSnapshot = "";
    recordHistory.mockImplementationOnce(() => {
      diskAtSnapshot = fs.readFileSync(workingFile(task), "utf8");
    });
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    await service.stop(task.id, owner);

    const expected = "late agent edit\ncrashed agent edit\nLIVE collaborator edit\n";
    expect(diskAtSnapshot).toBe(expected);
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe(expected);
    const afterRecovery = await liveRoom();
    expect(afterRecovery.doc.getText("source:main.tex").toString()).toBe(expected);
  });

  it("preserves conflicting late agent disk edits in a conflict file during recovery retry", async () => {
    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "base line\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();

    const duringFailure = await liveRoom();
    const text = duringFailure.doc.getText("source:main.tex");
    duringFailure.doc.transact(() => { text.delete(0, text.length); text.insert(0, "HUMAN replacement\n"); }, { socket: {}, user: owner });
    fs.writeFileSync(workingFile(task), "LATE AGENT replacement\n");

    expect(collaboration.flushProject(projectId)?.ok).toBe(true);
    duringFailure.doc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, "SECOND HUMAN\n");
    }, { socket: {}, user: owner });
    fs.writeFileSync(workingFile(task), "SECOND AGENT\n");

    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    await service.stop(task.id, owner);

    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("SECOND HUMAN\n");
    const conflicts = workingFile(task, `.texlite-agent-conflicts/${task.id}`);
    expect(fs.readFileSync(path.join(conflicts, "main.tex"), "utf8")).toBe("LATE AGENT replacement\n");
    const copies = fs.readdirSync(conflicts, { recursive: true, encoding: "utf8" }).filter((file) => file !== "main.tex" && file.endsWith("main.tex"));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(conflicts, copies[0]), "utf8")).toBe("SECOND AGENT\n");
  });

  it("does not falsely accept a pending deletion suggestion when opening a room during failed agent recovery", async () => {
    const original = "We prove this theorem.\n";
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), original);
    const room = await liveRoom();
    collaboration.flushProject(projectId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
    const vector = Y.encodeStateVector(doc);
    const text = doc.getText("source:main.tex");
    const from = original.indexOf("prove ");
    const to = from + "prove ".length;
    doc.transact(() => { text.delete(from, to - from); });
    const update = Y.encodeStateAsUpdate(doc, vector);
    const range = JSON.stringify([
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, 0)),
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, -1))
    ]);
    doc.destroy();
    const internals = collaboration as unknown as { destroyRoom: (target: { doc: Y.Doc }) => void };
    internals.destroyRoom(room);

    const commentId = randomUUID();
    const anchor = createSourceAnchor(original, from, to);
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset,
      context_before, context_after, start_line, end_line, anchor_normalized, created_at, updated_at)
      VALUES (?, ?, 'main.tex', ?, 'Delete word', ?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`)
      .run(commentId, projectId, editor.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, timestamp, timestamp);
    db.prepare(`INSERT INTO comment_suggestions (comment_id, original_text, replacement_text, reviewer_id, status, decided_by, decided_at, apply_update, apply_range)
      VALUES (?, 'prove ', '', ?, 'pending', ?, ?, ?, ?)`)
      .run(commentId, owner.id, owner.id, timestamp, Buffer.from(update), range);

    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "Completely rewritten by crashed agent.\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, '{"version":999}');

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();
    expect(service.task(task.id, owner).errorCode).toBe("AGENT_RECOVERY_FAILED");

    // Opening the room while recovery is failed must roll the overwritten
    // deletion suggestion back to pending instead of accepting it — even if
    // the first attempt hits a transient SQLite failure before finishing.
    db.exec(`CREATE TRIGGER fail_suggestion_discard BEFORE UPDATE ON comment_suggestions
      BEGIN SELECT RAISE(FAIL, 'Simulated database failure'); END;`);
    try {
      await expect(liveRoom()).rejects.toThrow("Simulated database failure");
    } finally {
      db.exec("DROP TRIGGER fail_suggestion_discard");
    }

    const opened = await liveRoom();
    expect(opened.doc.getText("source:main.tex").toString()).toBe("Completely rewritten by crashed agent.\n");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("Completely rewritten by crashed agent.\n");
    expect(db.prepare("SELECT status, apply_update, decided_by FROM comment_suggestions WHERE comment_id = ?").get(commentId))
      .toEqual({ status: "pending", apply_update: null, decided_by: null });

    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));
    await service.stop(task.id, owner);
  });

  it("rolls back a coexisting pending deletion suggestion when startup agent recovery overwrote its file", async () => {
    const original = "We prove this theorem.\n";
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), original);
    const room = await liveRoom();
    collaboration.flushProject(projectId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
    const vector = Y.encodeStateVector(doc);
    const text = doc.getText("source:main.tex");
    const from = original.indexOf("prove ");
    const to = from + "prove ".length;
    doc.transact(() => { text.delete(from, to - from); });
    const update = Y.encodeStateAsUpdate(doc, vector);
    const range = JSON.stringify([
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, 0)),
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, -1))
    ]);
    doc.destroy();
    const internals = collaboration as unknown as { destroyRoom: (target: { doc: Y.Doc }) => void };
    internals.destroyRoom(room);

    const commentId = randomUUID();
    const anchor = createSourceAnchor(original, from, to);
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset,
      context_before, context_after, start_line, end_line, anchor_normalized, created_at, updated_at)
      VALUES (?, ?, 'main.tex', ?, 'Delete word', ?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`)
      .run(commentId, projectId, editor.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, timestamp, timestamp);
    db.prepare(`INSERT INTO comment_suggestions (comment_id, original_text, replacement_text, reviewer_id, status, decided_by, decided_at, apply_update, apply_range)
      VALUES (?, 'prove ', '', ?, 'pending', ?, ?, ?, ?)`)
      .run(commentId, owner.id, owner.id, timestamp, Buffer.from(update), range);

    const task = await create("codex", owner);
    await service.dispose();
    fs.writeFileSync(workingFile(task), "Completely rewritten by crashed agent.\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();

    // Must not falsely accept the deletion suggestion or wedge recovery.
    expect(db.prepare("SELECT status, apply_update, decided_by FROM comment_suggestions WHERE comment_id = ?").get(commentId))
      .toEqual({ status: "pending", apply_update: null, decided_by: null });
    const reopened = await liveRoom();
    expect(reopened.doc.getText("source:main.tex").toString()).toBe("Completely rewritten by crashed agent.\n");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("Completely rewritten by crashed agent.\n");
  });

  it("finalizes a flushed pending suggestion during startup agent recovery when the agent edited another file", async () => {
    const original = "We prove this theorem.\n";
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), original);
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "appendix.tex"), "Old appendix.\n");
    const room = await liveRoom();
    collaboration.flushProject(projectId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
    const vector = Y.encodeStateVector(doc);
    const text = doc.getText("source:main.tex");
    const from = original.indexOf("prove");
    const to = from + "prove".length;
    doc.transact(() => { text.delete(from, to - from); text.insert(from, "suggest"); });
    const update = Y.encodeStateAsUpdate(doc, vector);
    const range = JSON.stringify([
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, 0)),
      Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from + "suggest".length, -1))
    ]);
    doc.destroy();
    const internals = collaboration as unknown as { destroyRoom: (target: { doc: Y.Doc }) => void };
    internals.destroyRoom(room);

    const commentId = randomUUID();
    const anchor = createSourceAnchor(original, from, to);
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO comments (id, project_id, file_path, author_id, content, selected_text, start_offset, end_offset,
      context_before, context_after, start_line, end_line, anchor_normalized, created_at, updated_at)
      VALUES (?, ?, 'main.tex', ?, 'Soften claim', ?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`)
      .run(commentId, projectId, editor.id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter, timestamp, timestamp);
    db.prepare(`INSERT INTO comment_suggestions (comment_id, original_text, replacement_text, reviewer_id, status, decided_by, decided_at, apply_update, apply_range)
      VALUES (?, 'prove', 'suggest', ?, 'pending', ?, ?, ?, ?)`)
      .run(commentId, owner.id, owner.id, timestamp, Buffer.from(update), range);

    const task = await create("codex", owner);
    await service.dispose();
    // Suggestion already reached main.tex on disk before crash; crashed agent edited appendix.tex.
    fs.writeFileSync(workingFile(task, "main.tex"), original.replace("prove", "suggest"));
    fs.writeFileSync(workingFile(task, "appendix.tex"), "Agent appendix.\n");
    const filename = path.join(agentTaskRoot(config, task.id), "execution.json");
    fs.writeFileSync(filename, JSON.stringify({ version: 1, executionId: randomUUID(), platform: process.platform, pid: null, identity: null }));

    service = new AgentService({ config, db, collaboration, projectMutations: coordinator, recordHistory, recordEdits: () => undefined },
      { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() });
    await service.ready();

    expect(db.prepare("SELECT status, apply_update FROM comment_suggestions WHERE comment_id = ?").get(commentId))
      .toEqual({ status: "accepted", apply_update: null });
    const reopened = await liveRoom();
    expect(reopened.doc.getText("source:main.tex").toString()).toBe(original.replace("prove", "suggest"));
    expect(reopened.doc.getText("source:appendix.tex").toString()).toBe("Agent appendix.\n");
  });

  it("preserves conflicting agent content, keeps the human draft and ends execution", async () => {
    const room = await liveRoom();
    const task = await create("codex", editor);
    await service.start(task.id, editor);
    const text = room.doc.getText("source:main.tex");
    room.doc.transact(() => { text.delete(0, text.length); text.insert(0, "Human replacement"); }, { socket: {}, user: owner });
    fs.writeFileSync(workingFile(task), "Agent replacement");
    expect(collaboration.flushProject(projectId)?.ok).toBe(true);
    expect(text.toString()).toBe("Human replacement");
    expect(fs.readFileSync(workingFile(task), "utf8")).toBe("Human replacement");
    expect(fs.readFileSync(workingFile(task, ".texlite-agent-conflicts/" + task.id + "/main.tex"), "utf8")).toBe("Agent replacement");
    await vi.waitFor(() => expect(service.task(task.id, editor).state).toBe("stopped"));
    expect(service.task(task.id, editor).errorCode).toBe("AGENT_SYNC_CONFLICT");
  });

  it("handles new text, deleted files, binary updates and files written just before exit", async () => {
    const old = path.join(sourceRoot(config, projectId), "old.txt");
    fs.writeFileSync(old, "Old");
    const task = await create(); await service.start(task.id, owner);
    fs.rmSync(old);
    fs.writeFileSync(workingFile(task, "image.png"), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(workingFile(task, "new.tex"), "New text");
    processes[0].end();
    await vi.waitFor(() => expect(service.task(task.id, owner).state).toBe("exited"));
    expect(recordHistory).toHaveBeenCalledWith(projectId, owner.id, "file", expect.arrayContaining(["old.txt", "image.png", "new.tex"]), { hasAgent: true });
    expect(fs.readFileSync(workingFile(task, "new.tex"), "utf8")).toBe("New text");
    const next = await create("claude", editor); await service.start(next.id, editor);
  });

  it("flushes edits before launch and ends the agent before an exclusive tree replacement", async () => {
    const room = await liveRoom();
    const text = room.doc.getText("source:main.tex");
    room.doc.transact(() => text.insert(text.length, "\nBefore launch\n"), { socket: {}, user: owner });
    const task = await create(); await service.start(task.id, owner);
    expect(fs.readFileSync(workingFile(task), "utf8")).toContain("Before launch");
    fs.writeFileSync(workingFile(task, "last.txt"), "Last agent write");
    await coordinator.runExclusive(projectId, "test restore", () => {
      expect(service.task(task.id, owner).state).toBe("stopped");
      expect(service.task(task.id, owner).errorCode).toBe("AGENT_STOPPED_BY_PROJECT_OPERATION");
      expect(fs.readFileSync(workingFile(task, "last.txt"), "utf8")).toBe("Last agent write");
    });
    await service.start(task.id, owner);
    expect(service.task(task.id, owner).errorCode).toBeNull();
  });

  it("skips unchanged recovery-state writes, persists CRDT-only updates and retries failed writes", async () => {
    const room = await liveRoom();
    const statePath = collaborationStatePath(config, projectId);
    collaboration.flushProject(projectId);
    const original = fs.writeFileSync.bind(fs);
    const writes = vi.spyOn(fs, "writeFileSync");
    const stateWrites = () => writes.mock.calls.filter(([file]) => String(file) === `${statePath}.tmp`).length;
    try {
      collaboration.flushProject(projectId);
      collaboration.flushProject(projectId);
      expect(stateWrites()).toBe(0);
      room.doc.getMap("test:durable").set("value", "state-only");
      collaboration.flushProject(projectId);
      expect(stateWrites()).toBe(1);
      const recovered = new Y.Doc();
      try {
        Y.applyUpdate(recovered, collaborationStateUpdate(fs.readFileSync(statePath)));
        expect(recovered.getMap("test:durable").get("value")).toBe("state-only");
      } finally { recovered.destroy(); }
      collaboration.signalComments(projectId);
      collaboration.flushProject(projectId);
      expect(stateWrites()).toBe(1);
      const text = room.doc.getText("source:main.tex");
      room.doc.transact(() => text.insert(text.length, "\nRetry me\n"), { externalUserId: owner.id });
      writes.mockImplementationOnce(() => { throw new Error("temporary write failure"); });
      expect(() => collaboration.flushProject(projectId)).toThrow("temporary write failure");
      writes.mockImplementation(original);
      collaboration.flushProject(projectId);
      expect(fs.readFileSync(workingFile({ projectId } as AgentTask), "utf8")).toContain("Retry me");
      const persisted = fs.readFileSync(statePath);
      collaboration.flushProject(projectId);
      expect(fs.readFileSync(statePath)).toEqual(persisted);
    } finally { writes.mockRestore(); }
  });

  it("keeps a live room and Agent in sync through a case-only rename", async () => {
    const task = await create();
    const room = await liveRoom();
    await service.start(task.id, owner);
    const original = fs.readFileSync(workingFile(task), "utf8");
    const target = workingFile(task, "Main.tex");
    await coordinator.runWrite(projectId, () => {
      fs.renameSync(workingFile(task), target);
      collaboration.movePath(projectId, "main.tex", "Main.tex", editor.id);
    });
    expect(room.doc.getText("source:main.tex").toString()).toBe("");
    expect(room.doc.getText("source:Main.tex").toString()).toBe(original);
    recordHistory.mockClear();
    fs.appendFileSync(target, "agent edit");
    await service.stop(task.id, owner);
    expect(recordHistory).toHaveBeenCalledWith(projectId, owner.id, "file", ["Main.tex"], { hasAgent: true });
    expect(room.doc.getText("source:Main.tex").toString()).toBe(original + "agent edit");
    expect(fs.readdirSync(sourceRoot(config, projectId))).not.toContain("main.tex");
  });

  it("does not attribute a binary case-only rename to the Agent", async () => {
    const task = await create();
    const file = workingFile(task, "figure.png");
    fs.writeFileSync(file, Buffer.from([0, 1, 2]));
    await service.start(task.id, owner);
    fs.renameSync(file, workingFile(task, "Figure.png"));
    collaboration.movePath(projectId, "figure.png", "Figure.png", editor.id);
    recordHistory.mockClear();
    await service.stop(task.id, owner);
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it("does not attribute ordinary directory moves to the agent", async () => {
    const task = await create();
    fs.mkdirSync(workingFile(task, "folder"));
    fs.writeFileSync(workingFile(task, "folder/chapter.tex"), "Chapter");
    await service.start(task.id, owner);
    fs.renameSync(workingFile(task, "folder"), workingFile(task, "renamed"));
    collaboration.movePath(projectId, "folder", "renamed", editor.id);
    recordHistory.mockClear();
    await service.stop(task.id, owner);
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it("names the figure guide only when the add-on is enabled and ships one", async () => {
    const task = await create();
    const library = path.join(path.dirname(config.dataDir), "tikz-addon-guide-test");
    fs.mkdirSync(library, { recursive: true });
    const guide = () => {
      const file = path.join(agentTaskRoot(config, task.id), "state", "project-context.json");
      return (JSON.parse(fs.readFileSync(file, "utf8")) as { tikzGuide: string | null }).tikzGuide;
    };
    const original = { enabled: config.tikzGalleryEnabled, directory: config.tikzGalleryDir };
    try {
      config.tikzGalleryDir = library;
      fs.writeFileSync(path.join(library, "TIKZ.md"), "guide");
      config.tikzGalleryEnabled = false;
      await service.start(task.id, owner);
      expect(guide()).toBeNull();
      config.tikzGalleryEnabled = true;
      await service.refreshProjectContext(projectId);
      expect(guide()).toBe(path.join(library, "TIKZ.md"));
      fs.rmSync(path.join(library, "TIKZ.md"));
      await service.refreshProjectContext(projectId);
      expect(guide()).toBeNull();
    } finally {
      config.tikzGalleryEnabled = original.enabled;
      config.tikzGalleryDir = original.directory;
      fs.rmSync(library, { recursive: true, force: true });
    }
  });

  it("provides project/main-file/log context outside the source tree", async () => {
    const task = await create();
    db.prepare("INSERT INTO compile_runs (id, project_id, main_file, status, log, created_at) VALUES (?, ?, 'main.tex', 'failed', 'Missing package', ?)").run(randomUUID(), projectId, new Date().toISOString());
    await service.start(task.id, owner);
    const state = path.join(agentTaskRoot(config, task.id), "state");
    expect(JSON.parse(fs.readFileSync(path.join(state, "project-context.json"), "utf8"))).toMatchObject({
      sourceDirectory: sourceRoot(config, projectId), mainFile: "main.tex", latestCompile: { status: "failed" }
    });
    expect(fs.readFileSync(path.join(state, "compile.log"), "utf8")).toBe("Missing package");
    db.prepare("UPDATE compile_runs SET status = 'succeeded', log = 'Fixed' WHERE project_id = ?").run(projectId);
    await service.refreshProjectContext(projectId);
    expect(fs.readFileSync(path.join(state, "compile.log"), "utf8")).toBe("Fixed");
  });

  it("rejects agent-created symlinks without reading outside the project", async () => {
    const task = await create(); await service.start(task.id, owner);
    const link = workingFile(task, "link.txt");
    fs.symlinkSync(path.join(root, "config.json"), link);
    try {
      await vi.waitFor(() => expect(service.task(task.id, owner)).toMatchObject({
        state: "stopping", errorCode: "AGENT_FINAL_SYNC_FAILED"
      }), { timeout: 3000 });
      const replace = vi.fn();
      await expect(coordinator.runExclusive(projectId, "test replacement", replace)).rejects.toMatchObject({ code: "AGENT_FINAL_SYNC_FAILED" });
      expect(replace).not.toHaveBeenCalled();
      await expect(service.remove(task.id, admin, true)).rejects.toMatchObject({ code: "AGENT_FINAL_SYNC_FAILED" });
      expect(service.task(task.id, admin, true)).toMatchObject({ cleanupState: "failed", errorCode: "AGENT_FINAL_SYNC_FAILED" });
    } finally { fs.rmSync(link); }
    await service.remove(task.id, admin, true);
    expect(fs.existsSync(agentTaskRoot(config, task.id))).toBe(false);
    expect(() => agentTaskRoot(config, "..")).toThrow();
  });

});

describe("conservative agent text merging", () => {
  it.each([
    ["alpha beta gamma", "ALPHA beta gamma", "alpha beta GAMMA", "ALPHA beta GAMMA"],
    ["abcd", "Abcd", "aBcd", "ABcd"],
    ["abc", "abc!", "abc!", "abc!"],
    ["abc", "aXbc", "aYbc", null],
    ["abc", "aBc", "aXc", null],
    ["abc", "aXYc", "aXc", null],
    ["你好 😀 世界", "您好 😀 世界", "你好 😀 世界！", "您好 😀 世界！"]
  ])("merges only unambiguous edits: %j / %j / %j", (base, human, agent, expected) => {
    expect(mergeAgentText(base, human, agent)).toBe(expected);
  });
});

describe("agent HTTP and WebSocket permissions", () => {
  async function httpApp() {
    await service.dispose();
    db.prepare("UPDATE users SET password_hash = ?").run(await hashPassword("agent-test-password"));
    app = await buildApp(config, db, { logger: false, agents: { registry, loadPty: async () => spawn, stopPty: async (process) => (process as FakePty).end() } });
    const login = async (actor: UserRow) => {
      const result = await app!.inject({ method: "POST", url: `${config.basePath === "/" ? "" : config.basePath}/api/auth/login`, payload: { username: actor.username, password: "agent-test-password" } });
      const header = result.headers["set-cookie"];
      return (Array.isArray(header) ? header[0] : header)!.split(";")[0];
    };
    return { ownerCookie: await login(owner), adminCookie: await login(admin), readerCookie: await login(reader), editorCookie: await login(editor) };
  }

  it("keeps an agent running and collaborators out of maintenance during a Git commit", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    execFileSync(config.git, ["init"], { cwd: sourceRoot(config, projectId), stdio: "ignore" });
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`,
      headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex" } });
    const task = created.json().task as AgentTask;
    expect((await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie } })).statusCode).toBe(200);
    const maintenance = vi.spyOn(CollaborationService.prototype, "beginMaintenance");
    try {
      const committed = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/git/commit`,
        headers: { cookie: cookies.ownerCookie }, payload: { message: "Keep the agent running" } });
      expect(committed.statusCode, committed.body).toBe(201);
      expect(db.prepare("SELECT state, error_code FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ state: "running", error_code: null });
      expect(maintenance).not.toHaveBeenCalled();
    } finally { maintenance.mockRestore(); }
  });

  it("counts only the caller's active tasks, independent of task pages and administrator visibility", async () => {
    const cookies = await httpApp();
    expect((await app!.inject({ url: "/api/agents/access" })).statusCode).toBe(401);
    const access = async (cookie: string, project?: string) => (await app!.inject({
      url: `/api/agents/access${project ? `?project=${project}` : ""}`, headers: { cookie }
    })).json();
    expect(await access(cookies.ownerCookie)).toEqual({ visible: false, activeCount: 0, enabled: false });
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const launch = async (project: string, cookie: string) => {
      const created = await app!.inject({ method: "POST", url: `/api/projects/${project}/agent-tasks`,
        headers: { cookie }, payload: { agentId: "codex" } });
      expect(created.statusCode).toBe(201);
      const task = created.json().task as AgentTask;
      expect((await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie } })).statusCode).toBe(200);
      return task;
    };
    const own = await launch(projectId, cookies.ownerCookie);
    const adminProject = anotherProject();
    db.prepare("UPDATE projects SET owner_id = ? WHERE id = ?").run(admin.id, adminProject);
    await launch(adminProject, cookies.adminCookie);

    // Fill the first page with newer, inactive tasks so it contains no active execution.
    const insert = db.prepare(`INSERT INTO agent_tasks (id, project_id, user_id, project_name, user_name,
      agent_id, title, state, created_at, updated_at) VALUES (?, ?, ?, 'Paper', 'Owner', 'codex', 'Old task', ?, ?, ?)`);
    const inactiveStates = ["ready", "stopped", "exited", "interrupted", "failed"];
    for (let index = 0; index < 50; index++) insert.run(randomUUID(), projectId, owner.id,
      inactiveStates[index % inactiveStates.length], "2099-01-01T00:00:00Z", "2099-01-01T00:00:00Z");
    const firstPage = (await app!.inject({ url: "/api/agent-tasks", headers: { cookie: cookies.ownerCookie } })).json();
    expect(firstPage.tasks).toHaveLength(50);
    expect(firstPage.tasks.some((task: AgentTask) => task.id === own.id)).toBe(false);
    expect(await access(cookies.ownerCookie)).toEqual({ visible: true, activeCount: 1, enabled: true });
    expect(await access(cookies.adminCookie)).toEqual({ visible: true, activeCount: 1, enabled: true });
    expect(await access(cookies.readerCookie, projectId)).toEqual({ visible: true, activeCount: 0, enabled: true });
    expect(await access(cookies.adminCookie, projectId)).toEqual({ visible: true, activeCount: 0, enabled: true });
    expect(await access(cookies.adminCookie, adminProject)).toEqual({ visible: true, activeCount: 1, enabled: true });
    for (const state of ["starting", "running", "stopping"]) {
      db.prepare("UPDATE agent_tasks SET state = ? WHERE id = ?").run(state, own.id);
      expect(await access(cookies.ownerCookie, projectId)).toEqual({ visible: true, activeCount: 1, enabled: true });
    }
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${own.id}/stop`, headers: { cookie: cookies.ownerCookie } });
    expect(await access(cookies.ownerCookie)).toEqual({ visible: true, activeCount: 0, enabled: true });
    expect(await access(cookies.adminCookie)).toEqual({ visible: true, activeCount: 1, enabled: true });
    db.prepare("UPDATE agent_policy SET allowed = '[]' WHERE id = 1").run();
    expect(await access(cookies.ownerCookie)).toEqual({ visible: true, activeCount: 0, enabled: false });
  });

  it("reports a coding agent's burst of changes as one snapshot under the task's user", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`,
      headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex" } });
    const task = created.json().task as AgentTask;
    expect((await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie } })).statusCode).toBe(200);
    const versions = async () => (await app!.inject({ url: `/api/projects/${projectId}/history`, headers: { cookie: cookies.ownerCookie } })).json().versions as Array<{ hasAgent: boolean; changedPaths: string[] }>;
    const before = (await versions()).length;
    // A write picked up by a running source poll, then another file synchronized
    // by the final scan at stop: two scans, one agent snapshot. Waiting on the
    // first snapshot (not a fixed delay) keeps the test independent of timing.
    fs.writeFileSync(workingFile(task), fs.readFileSync(workingFile(task), "utf8") + "\nFirst agent line.\n");
    await vi.waitFor(async () => expect((await versions())[0]).toMatchObject({ hasAgent: true, changedPaths: ["main.tex"] }),
      { timeout: 5_000, interval: 50 });
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "notes.txt"), "Agent notes.\n");
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/stop`, headers: { cookie: cookies.ownerCookie } });
    const history = { versions: await versions() };
    expect(history.versions.length - before).toBe(1);
    expect(history.versions[0]).toMatchObject({ hasAgent: true, author: { id: owner.id }, changedPaths: ["main.tex", "notes.txt"] });

    // The same changes are reviewable by the task's user only, mapped to the current sources.
    const own = (await app!.inject({ url: `/api/projects/${projectId}/agent-changes`, headers: { cookie: cookies.ownerCookie } })).json();
    expect(own.files.map((file: { path: string }) => file.path)).toEqual(["main.tex", "notes.txt"]);
    const main = own.files[0] as { changes: Array<{ after: string; pieces: Array<{ from: number; to: number }> }> };
    const mainSource = fs.readFileSync(workingFile(task), "utf8");
    expect(main.changes.flatMap((change) => change.pieces.map((piece) => mainSource.slice(piece.from, piece.to))).join("")).toContain("First agent line.");
    expect((await app!.inject({ url: `/api/projects/${projectId}/agent-changes`, headers: { cookie: cookies.editorCookie } })).json()).toEqual({ files: [] });
    expect((await app!.inject({ url: `/api/projects/${projectId}/agent-changes`, headers: { cookie: cookies.adminCookie } })).statusCode).toBe(404);
    expect((await app!.inject({ url: `/api/projects/${projectId}/agent-changes` })).statusCode).toBe(401);

    // A newly created file at the same path with identical contents has no
    // relation to the old review, even with no live collaboration room.
    const fileRoute = `/api/projects/${projectId}/file`;
    expect((await app!.inject({ method: "DELETE", url: `${fileRoute}?path=notes.txt`, headers: { cookie: cookies.editorCookie } })).statusCode).toBe(200);
    expect((await app!.inject({ method: "POST", url: fileRoute, headers: { cookie: cookies.editorCookie },
      payload: { path: "notes.txt", content: "Agent notes.\n" } })).statusCode).toBe(201);
    const after = (await app!.inject({ url: `/api/projects/${projectId}/agent-changes`, headers: { cookie: cookies.ownerCookie } })).json();
    expect(after.files).toEqual([own.files[0]]);
    expect(db.prepare("SELECT has_agent, agent_review_retired FROM project_edit_segments WHERE project_id = ? AND file_path = 'notes.txt'").get(projectId))
      .toEqual({ has_agent: 1, agent_review_retired: 1 });
    expect((await versions()).find((v) => v.hasAgent)?.changedPaths).toContain("notes.txt");
  });

  it("invalidates review in the task author's other sessions after durable writes, not in collaborators or old clients", async () => {
    const { ownerCookie, editorCookie } = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const connect = async (cookie: string, supportsReview: boolean) => {
      const ready = deferred<void>();
      const messages: number[] = [];
      const socket = await app!.injectWS(`/api/collaboration/${projectId}`, { headers: { cookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() }, { onInit: (peer) => {
        peer.on("message", (payload: Buffer) => {
          const decoder = decoding.createDecoder(payload);
          const type = decoding.readVarUint(decoder);
          messages.push(type);
          if (type === CollaborationMessageType.Protocol) {
            const ack = encoding.createEncoder();
            encoding.writeVarUint(ack, type);
            encoding.writeVarString(ack, decoding.readVarString(decoder));
            encoding.writeVarUint(ack, COLLABORATION_PROTOCOL_VERSION);
            if (supportsReview) encoding.writeVarUint(ack, 1);
            peer.send(encoding.toUint8Array(ack));
          } else if (type === CollaborationMessageType.CompileStates) ready.resolve();
        });
      } });
      await ready.promise;
      return { socket, messages };
    };
    const peers = await Promise.all([connect(ownerCookie, true), connect(ownerCookie, true), connect(ownerCookie, false), connect(editorCookie, true)]);
    const counts = () => peers.map(({ messages }) => messages.filter((message) => message === CollaborationMessageType.AgentReview).length);
    const request = (url: string, method: "GET" | "POST", payload?: object) => app!.inject({ url, method, headers: { cookie: ownerCookie }, payload });
    try {
      const created = await request(`/api/projects/${projectId}/agent-tasks`, "POST", { agentId: "codex" });
      expect(created.statusCode).toBe(201);
      const task = created.json().task as AgentTask;
      expect((await request(`/api/agent-tasks/${task.id}/start`, "POST")).statusCode).toBe(200);
      fs.appendFileSync(workingFile(task), "\nA short task edited this source.\n");
      expect((await request(`/api/agent-tasks/${task.id}/stop`, "POST")).statusCode).toBe(200);
      await vi.waitFor(() => expect(counts()).toEqual([1, 1, 0, 0]));
      const review = await request(`/api/projects/${projectId}/agent-changes`, "GET");
      expect(review.json().files).toEqual([expect.objectContaining({ path: "main.tex" })]);
      expect(counts()).toEqual([1, 1, 0, 0]);
    } finally { for (const { socket } of peers) socket.terminate(); }
  });

  it("records edit history and /agent-changes highlights when a coding agent creates a new file in a live room", async () => {
    const { ownerCookie } = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const ready = deferred<void>();
    const socket = await app!.injectWS(`/api/collaboration/${projectId}`, { headers: { cookie: ownerCookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() }, {
      onInit: (peer) => {
        peer.on("message", (payload: Buffer) => {
          const decoder = decoding.createDecoder(payload);
          const type = decoding.readVarUint(decoder);
          if (type === CollaborationMessageType.Protocol) {
            const ack = encoding.createEncoder();
            encoding.writeVarUint(ack, type);
            encoding.writeVarString(ack, decoding.readVarString(decoder));
            encoding.writeVarUint(ack, COLLABORATION_PROTOCOL_VERSION);
            encoding.writeVarUint(ack, 1);
            peer.send(encoding.toUint8Array(ack));
          } else if (type === CollaborationMessageType.CompileStates) ready.resolve();
        });
      }
    });
    await ready.promise;
    const request = (url: string, method: "GET" | "POST", payload?: object) =>
      app!.inject({ url, method, headers: { cookie: ownerCookie }, payload });
    try {
      const created = await request(`/api/projects/${projectId}/agent-tasks`, "POST", { agentId: "codex" });
      expect(created.statusCode).toBe(201);
      const task = created.json().task as AgentTask;
      expect((await request(`/api/agent-tasks/${task.id}/start`, "POST")).statusCode).toBe(200);
      const content = "\\section{Created}\nWritten by agent in a live room.\n";
      fs.writeFileSync(workingFile(task, "created.tex"), content);
      expect((await request(`/api/agent-tasks/${task.id}/stop`, "POST")).statusCode).toBe(200);

      const review = await request(`/api/projects/${projectId}/agent-changes`, "GET");
      expect(review.statusCode).toBe(200);
      const createdFile = review.json().files.find((file: { path: string }) => file.path === "created.tex") as {
        path: string;
        sourceHash: string;
        changes: Array<{ after: string; pieces: Array<{ from: number; to: number }> }>;
      } | undefined;
      expect(createdFile).toBeDefined();
      expect(createdFile!.changes).toHaveLength(1);
      expect(createdFile!.changes[0].after).toBe(content);
      expect(createdFile!.changes[0].pieces).toEqual([{ from: 0, to: content.length }]);

      const history = await request(
        `/api/projects/${projectId}/edit-history?path=created.tex&start=0&end=${content.length}&sourceHash=${createdFile!.sourceHash}`,
        "GET"
      );
      expect(history.statusCode).toBe(200);
      expect(history.json().entries).toHaveLength(1);
      expect(history.json().entries[0]).toMatchObject({
        content,
        hasAgent: true,
        authors: [expect.objectContaining({ id: owner.id })]
      });

      // A newly created CRLF file in a live room keeps its CRLF line endings on disk
      // while still reporting /agent-changes and edit history from an empty baseline.
      const created2 = await request(`/api/projects/${projectId}/agent-tasks`, "POST", { agentId: "codex" });
      expect(created2.statusCode).toBe(201);
      const task2 = created2.json().task as AgentTask;
      expect((await request(`/api/agent-tasks/${task2.id}/start`, "POST")).statusCode).toBe(200);
      const crlfContent = "\\section{Created}\r\nWritten by agent.\r\n";
      const lfContent = "\\section{Created}\nWritten by agent.\n";
      fs.writeFileSync(workingFile(task2, "created-crlf.tex"), crlfContent);
      expect((await request(`/api/agent-tasks/${task2.id}/stop`, "POST")).statusCode).toBe(200);
      expect(fs.readFileSync(workingFile(task2, "created-crlf.tex"), "utf8")).toBe(crlfContent);

      const crlfReview = await request(`/api/projects/${projectId}/agent-changes`, "GET");
      expect(crlfReview.statusCode).toBe(200);
      const crlfFile = crlfReview.json().files.find((file: { path: string }) => file.path === "created-crlf.tex") as {
        path: string;
        sourceHash: string;
        changes: Array<{ after: string; pieces: Array<{ from: number; to: number }> }>;
      } | undefined;
      expect(crlfFile).toBeDefined();
      expect(crlfFile!.changes).toHaveLength(1);
      expect(crlfFile!.changes[0].after).toBe(lfContent);
      expect(crlfFile!.changes[0].pieces).toEqual([{ from: 0, to: lfContent.length }]);

      const crlfHistory = await request(
        `/api/projects/${projectId}/edit-history?path=created-crlf.tex&start=0&end=${lfContent.length}&sourceHash=${crlfFile!.sourceHash}`,
        "GET"
      );
      expect(crlfHistory.statusCode).toBe(200);
      expect(crlfHistory.json().entries).toHaveLength(1);
      expect(crlfHistory.json().entries[0]).toMatchObject({
        content: lfContent,
        hasAgent: true,
        authors: [expect.objectContaining({ id: owner.id })]
      });
    } finally {
      socket.terminate();
    }
  });

  it("includes an agent's newest write in its reviewable changes before the next source scan", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`,
      headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex" } });
    const task = created.json().task as AgentTask;
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie } });
    const changes = async () => (await app!.inject({ url: `/api/projects/${projectId}/agent-changes`, headers: { cookie: cookies.ownerCookie } })).json()
      .files.flatMap((file: { changes: Array<{ ids: string[] }> }) => file.changes.flatMap((change) => change.ids)) as string[];
    const source = workingFile(task);
    fs.writeFileSync(source, fs.readFileSync(source, "utf8") + "\nFirst agent line.\n");
    await vi.waitFor(async () => expect(await changes()).toHaveLength(1), { timeout: 5_000, interval: 50 });
    const first = await changes();
    fs.writeFileSync(source, fs.readFileSync(source, "utf8") + "\nSecond agent line.\n");
    const second = await changes();
    expect(second).toEqual(expect.arrayContaining(first));
    expect(second.length).toBeGreaterThan(first.length);
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/stop`, headers: { cookie: cookies.ownerCookie } });
  });

  it("accepts optional task names but still validates provided values and explicit renames", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    for (const title of [undefined, "", "   "]) {
      const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex", title } });
      expect(created.statusCode).toBe(201);
      expect(created.json().task.title).toMatch(/^[A-Za-z0-9-]{6}$/);
      expect((await app!.inject({ method: "PATCH", url: `/api/agent-tasks/${created.json().task.id}`, headers: { cookie: cookies.ownerCookie }, payload: { title: "" } })).statusCode).toBe(400);
    }
    for (const title of [null, 5, "x".repeat(161)]) {
      expect((await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex", title } })).statusCode).toBe(400);
    }
  });

  it("restricts configuration/metadata administration without granting project access", async () => {
    const cookies = await httpApp();
    expect((await app!.inject({ url: "/api/admin/agents", headers: { cookie: cookies.ownerCookie } })).statusCode).toBe(403);
    expect((await app!.inject({ url: "/api/agents" })).statusCode).toBe(401);
    expect((await app!.inject({ method: "PATCH", url: "/api/admin/agents", headers: { cookie: cookies.adminCookie }, payload: { allowed: ["codex", "shell"] } })).statusCode).toBe(400);
    const policyResponse = await app!.inject({ method: "PATCH", url: "/api/admin/agents", headers: { cookie: cookies.adminCookie }, payload: { allowed: ["codex"] } });
    expect(policyResponse.statusCode).toBe(200);
    expect(policyResponse.json().policy).toEqual({ allowed: ["codex"] });
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex", title: "Real task" } });
    expect(created.statusCode).toBe(201);
    const { task } = created.json() as { task: AgentTask };
    expect((await app!.inject({ url: `/api/agent-tasks/${task.id}`, headers: { cookie: cookies.adminCookie } })).statusCode).toBe(404);
    expect((await app!.inject({ url: "/api/admin/agent-tasks", headers: { cookie: cookies.adminCookie } })).json().total).toBe(1);
    expect((await app!.inject({ url: "/api/projects", headers: { cookie: cookies.adminCookie } })).json().projects).toEqual([]);
    expect((await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.readerCookie }, payload: { agentId: "codex", title: "Forbidden" } })).statusCode).toBe(403);
    expect(task).not.toHaveProperty("archived");
    expect((await app!.inject({ method: "PATCH", url: `/api/agent-tasks/${task.id}`, headers: { cookie: cookies.ownerCookie }, payload: { archived: true } })).statusCode).toBe(400);
    const renamed = await app!.inject({ method: "PATCH", url: `/api/agent-tasks/${task.id}`, headers: { cookie: cookies.ownerCookie }, payload: { title: "Renamed task" } });
    expect(renamed.json().task.title).toBe("Renamed task");
  });

  it("drains final agent writes during application shutdown", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.ownerCookie }, payload: { agentId: "codex", title: "Shutdown task" } });
    const { task } = created.json() as { task: AgentTask };
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie }, payload: {} });
    fs.appendFileSync(workingFile(task), "\nLast edit before shutdown\n");
    await app!.close(); app = undefined;
    expect(db.prepare("SELECT state FROM agent_tasks WHERE id = ?").get(task.id)).toEqual({ state: "stopped" });
    expect(db.prepare("SELECT author_id FROM project_edit_segments WHERE project_id = ?").get(projectId)).toEqual({ author_id: owner.id });
    expect(fs.readFileSync(workingFile(task), "utf8")).toContain("Last edit before shutdown");
  });

  it("automatically resumes through the start endpoint without a browser-selected launch mode", async () => {
    const cookies = await httpApp();
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const created = await app!.inject({ method: "POST", url: `/api/projects/${projectId}/agent-tasks`, headers: { cookie: cookies.ownerCookie },
      payload: { agentId: "codex", title: "One conversation" } });
    const { task } = created.json() as { task: AgentTask };
    const first = await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie } });
    expect(first.statusCode).toBe(200);
    expect(spawn.mock.calls[0][1]).toEqual([]);
    await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/stop`, headers: { cookie: cookies.ownerCookie } });
    const continued = await app!.inject({ method: "POST", url: `/api/agent-tasks/${task.id}/start`, headers: { cookie: cookies.ownerCookie } });
    expect(continued.statusCode).toBe(200);
    expect(continued.json().task.nativeSessionId).toBe(task.id);
    expect(spawn.mock.calls[1][1]).toEqual(["resume", task.id]);
  });

  it("preserves tasks across project archive, reuses a process, and exposes an authenticated terminal", async () => {
    config.basePath = "/tools/latex";
    const cookies = await httpApp(); const base = config.basePath;
    // Login above used root routes: re-login using the deployed prefix.
    const login = await app!.inject({ method: "POST", url: `${base}/api/auth/login`, payload: { username: owner.username, password: "agent-test-password" } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    db.prepare("UPDATE agent_policy SET allowed = '[\"codex\"]' WHERE id = 1").run();
    const created = await app!.inject({ method: "POST", url: `${base}/api/projects/${projectId}/agent-tasks`, headers: { cookie }, payload: { agentId: "codex", title: "Terminal task" } });
    const { task } = created.json() as { task: AgentTask }; expect(task).toBeDefined();
    expect((await app!.inject({ method: "POST", url: `${base}/api/agent-tasks/${task.id}/start`, headers: { cookie }, payload: {} })).statusCode).toBe(200);
    const received: AgentServerMessage[] = [];
    const socket = await app!.injectWS(`${base}/api/agent-tasks/${task.id}/terminal`, { headers: { cookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() }, { onInit: (client) => client.on("message", (raw) => received.push(JSON.parse(raw.toString()))) });
    expect({ state: socket.readyState, messages: received }).toMatchObject({ state: 1 });
    socket.send(JSON.stringify({ type: "input", data: "test-input" }));
    await vi.waitFor(() => expect(processes[0].write).toHaveBeenCalledWith("test-input"));
    socket.close();
    expect((await app!.inject({ method: "PUT", url: `${base}/api/projects/${projectId}/archive`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app!.inject({ url: `${base}/api/agent-tasks/${task.id}`, headers: { cookie } })).json().task.state).toBe("running");
    const invalid = await app!.injectWS(`${base}/api/agent-tasks/${task.id}/terminal`, { headers: { cookie, host: "localhost", origin: "http://evil.test" } });
    await vi.waitFor(() => expect(invalid.readyState).toBe(3));
    expect(processes[0].write).toHaveBeenCalledTimes(1);
    // Live terminal authentication must not reuse currentUser's per-request cache.
    const fresh = await app!.injectWS(`${base}/api/agent-tasks/${task.id}/terminal`, { headers: { cookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() });
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(owner.id);
    fresh.send(JSON.stringify({ type: "input", data: "expired" }));
    await vi.waitFor(() => expect(fresh.readyState).toBe(3));
    expect(processes[0].write).toHaveBeenCalledTimes(1);
    void cookies;
  });
});

describe("agent protocol and localization", () => {
  it("preserves large Unicode pastes across bounded transport frames", () => {
    const input = "x".repeat(64 * 1024 - 1) + "📝" + "y".repeat(64 * 1024);
    const chunks = agentInputChunks(input);
    expect(chunks.join("")).toBe(input);
    expect(chunks).toHaveLength(3);
    for (const data of chunks) {
      expect(parseAgentClientMessage(JSON.stringify({ type: "input", data }))).toEqual({ type: "input", data });
      expect(data).not.toMatch(/[\ud800-\udbff]$/);
    }
  });
  it("validates terminal operations without accepting arbitrary commands or sizes", () => {
    expect(parseAgentClientMessage('{"type":"takeControl"}')).toEqual({ type: "takeControl" });
    for (const value of ["not-json", "null", '{"type":"spawn","command":"sh"}', '{"type":"input","data":3}', '{"type":"resize","cols":1,"rows":20}']) expect(parseAgentClientMessage(value)).toBeNull();
  });
  it.each(["zh", "zh-Hant"] as const)("keeps %s agent messages and variables aligned", (locale) => {
    for (const catalog of [agentUiMessages, agentMessages]) {
      expect(Object.keys(catalog[locale]).sort()).toEqual(Object.keys(catalog.en).sort());
      for (const [key, value] of Object.entries(catalog.en)) expect((catalog[locale] as Record<string, string>)[key].match(/{{\w+}}/g) ?? [])
        .toEqual(value.match(/{{\w+}}/g) ?? []);
    }
  });
});
