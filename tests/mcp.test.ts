import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSourceSync } from "../src/server/agents/workspaces.js";
import { CompileQueue, ProjectCompileCoordinator } from "../src/server/compiler.js";
import { buildApp } from "../src/server/app.js";
import * as Y from "yjs";
import { collaborationEpochPath, collaborationStatePath, CollaborationService } from "../src/server/collaboration.js";
import type { Config } from "../src/server/config.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { sourceRoot } from "../src/server/files.js";
import { ProjectMutationCoordinator } from "../src/server/projectMutations.js";
import { createSessionToken, digestToken } from "../src/server/security.js";
import type { McpTokenSettings } from "../src/shared/mcp.js";
import { createTestConfig } from "./helpers/testConfig";
import { useFakeTexTools } from "./texTools";

useFakeTexTools();

describe("MCP integration", () => {
  const basePath = "/texlite";
  const endpointPath = basePath + "/mcp";
  const settings = "/api/admin/settings/mcp";
  const personal = "/api/me/mcp-tokens";
  let root: string, config: Config, db: DatabaseConnection, app: FastifyInstance, projectId: string, endpoint: string, webOrigin: string;
  const cookies = new Map<string, string>();
  const web = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, user = "owner", payload?: object, headers = {}) =>
    app.inject({ method, url: basePath + url, headers: { cookie: cookies.get(user), ...headers }, ...(payload ? { payload } : {}) });

  const feishuFetch = vi.fn<typeof fetch>();

  async function open() {
    app = await buildApp(config, db, { logger: false, feishuFetch });
    webOrigin = await app.listen({ host: config.host, port: 0 });
    endpoint = webOrigin + endpointPath;
  }

  async function createProject(name: string, user = "owner") {
    const response = await web("POST", "/api/projects", user, { name });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ project: { id: string } }>().project.id;
  }

  async function enable() {
    const result = await web("PATCH", settings, "owner", { enabled: true });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ enabled: true, endpointPath });
  }

  async function token(user = "owner", scope: "project" | "all" = "project", expiresInDays: number | null = 30) {
    const response = await web("POST", personal, user, { name: "Test client", projectId: scope === "all" ? null : projectId, expiresInDays });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<{ token: string; info: { id: string; expiresAt: string | null }; endpointPath: string }>();
  }

  function rpc(secret: string | null, method: string, params?: object, extra: RequestInit = {}) {
    const headers = new Headers(extra.headers);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    if (secret) headers.set("authorization", "Bearer " + secret);
    return fetch(endpoint, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), ...extra, headers });
  }

  async function call(secret: string, name: string, args: object = {}) {
    const response = await rpc(secret, "tools/call", { name, arguments: args }, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(response.status).toBe(200);
    return (await response.json()).result.structuredContent;
  }

  const source = (file: string) => path.join(sourceRoot(config, projectId), file);
  const member = (permission: "edit" | "read") =>
    db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, 'member', ?, '2026-01-01') ON CONFLICT(project_id, user_id) DO UPDATE SET permission = excluded.permission").run(projectId, permission);

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-mcp-"));
    config = createTestConfig(root, { basePath });
    db = openDatabase(config);
    for (const [id, role] of [["owner", "admin"], ["member", "user"], ["outsider", "user"]]) {
      db.prepare("INSERT INTO users (id,username,display_name,password_hash,role,can_create_projects,created_at) VALUES (?,?,?,'unused',?,1,'2026-01-01')")
        .run(id, id, id, role);
      const session = createSessionToken();
      cookies.set(id, "texlite_session=" + session.token);
      db.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,'2099-01-01','2026-01-01')").run(session.digest, id);
    }
    await open();
    projectId = await createProject("MCP paper");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps unknown MCP routes out of the production SPA fallback under a base path", async () => {
    await app.close();
    fs.mkdirSync(config.clientDir, { recursive: true });
    fs.writeFileSync(path.join(config.clientDir, "index.html"), "<html><head></head><body>Fixture</body></html>");
    await open();
    await enable();
    for (const suffix of ["/", "/downloads/submission", "/downloads/unknown?runId=test"]) {
      const response = await fetch(endpoint + suffix);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).not.toContain("Fixture");
    }
    expect(await (await fetch(endpoint + "-settings")).text()).toContain("Fixture");
  });

  it.each([1, 50])("checks CRLF disk bytes before reserving an edit at %i MiB upload limit", async mb => {
    config.maxUploadBytes = mb * 1024 * 1024;
    await enable();
    const writer = (await token()).token;
    const path = "main.tex";
    const original = "X\r\n" + "b".repeat(1024 * 1024 - 4);
    fs.writeFileSync(source(path), original);
    const file = await call(writer, "read_file", { path });
    const args = { path, expectedVersion: file.version, edits: [{ oldText: "X", newText: "XYZ" }], idempotencyKey: "crlf" };
    for (let i = 0; i < 2; i++) expect(await call(writer, "edit_file", args)).toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(db.prepare("SELECT key FROM mcp_write_receipts").all()).toEqual([]);
    expect(fs.readFileSync(source(path), "utf8")).toBe(original);
    expect((await call(writer, "read_file", { path })).version).toBe(file.version);
    expect(await call(writer, "edit_file", { ...args, edits: [{ oldText: "X", newText: "XY" }] })).toMatchObject({ durable: true });
    expect(fs.statSync(source(path)).size).toBe(1024 * 1024);
  });

  it("preserves mixed separators without counting every LF as CRLF at the MCP limit", async () => {
    await enable();
    const writer = (await token()).token;
    const path = "main.tex";
    const original = "X\r\nA\n" + "b".repeat(1024 * 1024 - 6);
    fs.writeFileSync(source(path), original);
    const file = await call(writer, "read_file", { path });
    const args = { path, expectedVersion: file.version, edits: [{ oldText: "X", newText: "XY" }], idempotencyKey: "mixed" };
    expect(await call(writer, "edit_file", args)).toMatchObject({ durable: true });
    expect(fs.readFileSync(source(path), "utf8")).toBe(original.replace("X", "XY"));
  });

  it.each(["edit", "publish"])("handles cross-project key conflicts during %s hydration", async kind => {
    await enable();
    const writer = (await token("owner", "all")).token;
    const other = await createProject("Other");
    const path = "main.tex";
    fs.writeFileSync(source(path), "Example");
    const file = await call(writer, "read_file", { projectId, path });
    const idempotencyKey = "shared";
    const review = await call(writer, "draft_comments", { projectId,
      drafts: [{ path, quote: file.content, expectedVersion: file.version, content: "Review" }] });
    const method = kind === "edit" ? "prepareSourceEditRoom" : "recoverPersistedRoom";
    const original = CollaborationService.prototype[method];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const paused = vi.spyOn(CollaborationService.prototype, method).mockImplementationOnce(async function(this: CollaborationService, id) {
      await gate;
      return original.call(this, id);
    });
    const pending = kind === "edit"
      ? call(writer, "edit_file", { projectId, path, expectedVersion: file.version, edits: [{ oldText: file.content, newText: "updated" }], idempotencyKey })
      : call(writer, "publish_comments", { projectId, reviewId: review.reviewId, draftIds: [review.drafts[0].draftId], idempotencyKey });
    try {
      await vi.waitFor(() => expect(paused).toHaveBeenCalled());
      const result = await call(writer, "create_file", { projectId: other, path: "b.tex", content: "B", idempotencyKey });
      expect(result.durable).toBe(true);
    } finally { release(); }
    expect(await pending).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(fs.readFileSync(source(path), "utf8")).toBe(file.content);
    expect((await call(writer, "list_comments", { projectId })).comments).toEqual([]);
  });

  it("reconciles active Agent changes before MCP reads, drafts and publication without waiting for polling", async () => {
    await enable();
    const writer = (await token()).token;
    const path = "main.tex";
    fs.writeFileSync(source(path), "Old text");
    const reads = vi.spyOn(CollaborationService.prototype, "fileContent");
    const ops = vi.spyOn(ProjectMutationCoordinator.prototype, "runSnapshot");
    const initial = await call(writer, "read_file", { path });
    const collaboration = reads.mock.contexts[0] as CollaborationService;
    const projectMutations = ops.mock.contexts[0] as ProjectMutationCoordinator;
    await collaboration.prepareSourceEditRoom(projectId);
    const sync = new AgentSourceSync({ config, db, collaboration, projectMutations, recordEdits: vi.fn(), recordHistory: vi.fn() },
      "fixture", projectId, "owner", vi.fn());
    await sync.prepare();
    sync.activate();
    try {
      fs.writeFileSync(source(path), "External text");
      const file = await call(writer, "read_file", { path });
      expect(file.content).toBe("External text");
      expect(file.version).not.toBe(initial.version);
      const draft = { path, quote: file.content, expectedVersion: file.version, content: "Check" };
      const review = await call(writer, "draft_comments", { drafts: [draft] });
      fs.writeFileSync(source(path), "A second update");
      expect(await call(writer, "draft_comments", { drafts: [draft] })).toMatchObject({ code: "VERSION_CONFLICT" });
      expect(collaboration.fileContent(projectId, path)).toBe("A second update");
      fs.writeFileSync(source(path), "A third change to the text");
      const posted = await call(writer, "publish_comments", { reviewId: review.reviewId,
        draftIds: [review.drafts[0].draftId], idempotencyKey: "new" });
      expect(posted.code).toBe("ANCHOR_LOST");
      expect(collaboration.fileContent(projectId, path)).toBe("A third change to the text");
      expect((await call(writer, "list_comments")).comments).toEqual([]);
    } finally { sync.discard(); }
  });

  it.each(["disable", "delete", "alone"])("isolates queued MCP authorization loss from shared web compiles (%s)", async mode => {
    await enable();
    member("edit");
    const writer = await token("member");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = CompileQueue.prototype.add;
    const paused = vi.spyOn(CompileQueue.prototype, "add").mockImplementationOnce(function(this: CompileQueue, job, signal) {
      return original.call(this, async () => { await gate; return job(); }, signal);
    });
    const coordinator = vi.spyOn(ProjectCompileCoordinator.prototype, "request");
    const mcp = call(writer.token, "compile_project");
    let browser;
    try {
      await vi.waitFor(() => expect(paused).toHaveBeenCalled());
      if (mode !== "alone") {
        browser = web("POST", "/api/projects/" + projectId + "/compile", "owner", {}).then(response => response);
        await vi.waitFor(() => expect(coordinator).toHaveBeenCalledTimes(2));
        expect(coordinator.mock.results[0].value).toBe(coordinator.mock.results[1].value);
      }
      if (mode === "disable") await web("PATCH", settings, "owner", { enabled: false });
      else await web("DELETE", personal + "/" + writer.info.id, "member");
    } finally { release(); }
    expect((await mcp).code).toBe(mode === "disable" ? "REQUEST_CANCELLED" : "FORBIDDEN");
    if (browser) expect((await browser).json()).toMatchObject({ ok: true });
    const runs = db.prepare("SELECT status, requested_by FROM compile_runs WHERE project_id = ?").all(projectId);
    expect(runs).toEqual(browser ? [{ status: "succeeded", requested_by: "owner" }] : []);
  });

  it("offers only personally active projects for new bound tokens without changing existing or account-wide access", async () => {
    await enable();
    member("read");
    const retained = await token();
    const otherProject = await createProject("Other active paper");
    const appearance = { icon: "book-open", iconColor: "#4158c6" };
    expect((await web("PATCH", "/api/projects/" + projectId + "/icon", "owner", appearance)).statusCode).toBe(200);
    expect((await web("PUT", "/api/projects/" + projectId + "/archive")).statusCode).toBe(200);

    expect((await web("GET", personal)).json<McpTokenSettings>().projects).toEqual([
      { id: otherProject, name: "Other active paper", permission: "owner", icon: null, iconColor: expect.any(String) }
    ]);
    expect((await web("GET", personal, "member")).json<McpTokenSettings>().projects).toEqual([
      { id: projectId, name: "MCP paper", permission: "read", ...appearance }
    ]);
    const staleChoice = await web("POST", personal, "owner", { projectId, name: "Already archived" });
    expect(staleChoice.statusCode).toBe(409);
    expect(staleChoice.json().code).toBe("MCP_PROJECT_ARCHIVED");
    expect((await web("GET", personal)).json<McpTokenSettings>().tokens).toMatchObject([{ id: retained.info.id, state: "active" }]);
    expect(await call(retained.token, "get_project")).toMatchObject({ id: projectId });
    const account = await token("owner", "all");
    expect(await call(account.token, "list_projects")).toMatchObject({
      projects: expect.arrayContaining([expect.objectContaining({ id: projectId }), expect.objectContaining({ id: otherProject })])
    });
    expect((await web("PUT", "/api/projects/" + projectId + "/archive", "member")).statusCode).toBe(200);
    expect((await web("GET", personal, "member")).json<McpTokenSettings>().projects).toEqual([]);
    expect((await web("DELETE", "/api/projects/" + projectId + "/archive")).statusCode).toBe(200);
    await token();
  });

  it("shares the web port and can be toggled without stopping the web server", async () => {
    expect((await web("GET", settings)).json()).toEqual({ enabled: false, endpointPath });
    expect((await rpc(null, "ping")).status).toBe(404);
    expect((await web("GET", settings, "member")).statusCode).toBe(403);
    expect((await web("PATCH", settings, "member", { enabled: true })).statusCode).toBe(403);
    expect((await web("POST", personal, "owner", { projectId, name: "Disabled" })).json().code).toBe("MCP_UNAVAILABLE");
    await enable();
    const first = await token();
    const deleted = await token();
    expect(first.endpointPath).toBe(endpointPath);
    expect((await web("PATCH", settings, "owner", { enabled: false })).json()).toEqual({ enabled: false, endpointPath });
    expect((await rpc(first.token, "ping")).status).toBe(404);
    expect((await fetch(webOrigin + basePath + "/api/health")).status).toBe(200);
    expect((await web("DELETE", personal + "/" + deleted.info.id)).statusCode).toBe(200);
    await app.close();
    db.close();
    db = openDatabase(config);
    await open();
    expect((await web("GET", settings)).json()).toEqual({ enabled: false, endpointPath });
    await enable();
    expect((await rpc(first.token, "ping")).status).toBe(200);
    expect((await rpc(deleted.token, "ping")).status).toBe(401);
    await app.close();
    await open();
    expect((await web("GET", settings)).json()).toEqual({ enabled: true, endpointPath });
    expect((await rpc(first.token, "ping")).status).toBe(200);
  });

  it("keeps tokens and file reads bound to the instance's own database and data directory", async () => {
    await enable();
    const local = await token("owner", "all");
    fs.writeFileSync(source("main.tex"), "Development source\n");
    const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-mcp-second-"));
    const secondConfig = createTestConfig(secondRoot, { basePath });
    const secondDb = openDatabase(secondConfig);
    let secondApp: FastifyInstance | undefined;
    try {
      // Same account and project IDs, but a separate database and source tree.
      secondDb.prepare("INSERT INTO users (id,username,display_name,password_hash,role,created_at) VALUES ('owner','owner','Owner','unused','admin','2026-01-01')").run();
      secondDb.prepare(`INSERT INTO projects (id,owner_id,name,main_file,engine,created_at,updated_at)
        VALUES (?, 'owner', 'Independent project', 'main.tex', 'xelatex', '2026-01-01', '2026-01-01')`).run(projectId);
      fs.mkdirSync(sourceRoot(secondConfig, projectId), { recursive: true });
      fs.writeFileSync(path.join(sourceRoot(secondConfig, projectId), "main.tex"), "Independent source\n");
      secondDb.prepare("INSERT INTO mcp_settings VALUES (1,1)").run();
      const session = createSessionToken();
      secondDb.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,?,?)")
        .run(session.digest, "owner", "2099-01-01", "2026-01-01");
      secondApp = await buildApp(secondConfig, secondDb, { logger: false });
      const issue = await secondApp.inject({ method: "POST", url: basePath + personal,
        headers: { cookie: "texlite_session=" + session.token }, payload: { name: "Second client", projectId: null } });
      expect(issue.statusCode, issue.body).toBe(201);
      const other = issue.json<{ token: string }>().token;
      const remoteRead = (secret: string) => secondApp!.inject({
        method: "POST", url: endpointPath, headers: { authorization: "Bearer " + secret },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { projectId, path: "main.tex" } } }
      });

      expect((await remoteRead(local.token)).statusCode).toBe(401);
      expect((await rpc(other, "ping")).status).toBe(401);
      expect((await remoteRead(other)).json().result.structuredContent.content).toBe("Independent source\n");
      expect((await call(local.token, "read_file", { projectId, path: "main.tex" })).content).toBe("Development source\n");
    } finally {
      await secondApp?.close();
      secondDb.close();
      fs.rmSync(secondRoot, { recursive: true, force: true });
    }
  });

  it("accepts authenticated proxy and non-loopback clients, but not browser origins or web cookies", async () => {
    await enable();
    member("read");
    const read = await token("member");
    const parameters = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    const handshake = await rpc(read.token, "initialize", parameters);
    expect(handshake.headers.get("content-type")).toContain("application/json");
    expect(handshake.headers.has("mcp-session-id")).toBe(false);
    expect(await handshake.json()).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "texlite" } } });
    expect((await rpc(read.token, "notifications/initialized", {}, { body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status).toBe(202);
    const list = (await (await rpc(read.token, "tools/list")).json()).result.tools;
    expect(list.map((tool: { name: string }) => tool.name)).toEqual([
      "get_project", "get_compile_status", "download_pdf", "list_files", "read_file",
      "list_comments", "get_comment_thread", "draft_comments"
    ]);
    expect((await rpc(null, "ping")).status).toBe(401);
    expect((await rpc(null, "ping", {}, { headers: { cookie: cookies.get("owner")! } })).status).toBe(401);
    expect((await rpc("tlmcp_" + "z".repeat(43), "ping")).status).toBe(401);
    expect((await rpc(read.token, "ping", {}, { headers: { origin: "https://other.invalid" } })).status).toBe(403);
    const proxyHeaders = { "x-forwarded-host": "texlite.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.5" };
    expect((await rpc(read.token, "ping", {}, { headers: proxyHeaders })).status).toBe(200);
    expect((await rpc(null, "ping", {}, { headers: proxyHeaders })).status).toBe(401);
    const remote = await app.inject({ url: endpointPath, method: "POST", remoteAddress: "203.0.113.5",
      headers: { host: "texlite.example.test", authorization: "Bearer " + read.token },
      payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(remote.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await rpc(read.token, "ping", {}, { headers: { origin: "https://texlite.example.test", ...proxyHeaders } })).status).toBe(403);
    expect((await rpc(read.token, "ping", {}, { headers: { "mcp-protocol-version": "nonsense" } })).status).toBe(400);
    expect((await fetch(endpoint, { headers: { authorization: "Bearer " + read.token } })).status).toBe(405);
    expect((await fetch(webOrigin + "/mcp")).status).toBe(404);
  });

  it("does not expose default document changes or submission downloads even to owners", async () => {
    await enable();
    const owner = (await token()).token;
    const account = (await token("owner", "all")).token;
    for (const bearer of [owner, account]) {
      const tools = (await (await rpc(bearer, "tools/list")).json()).result.tools;
      const names = tools.map((tool: { name: string }) => tool.name);
      for (const name of ["set_main_document", "download_submission_package"]) {
        expect(names).not.toContain(name);
        const args = name === "set_main_document" ? { mainFile: "another.tex" } : {};
        const response = await rpc(bearer, "tools/call", { name, arguments: bearer === account ? { ...args, projectId } : args });
        expect(await response.json()).toMatchObject({ error: { code: -32602 } });
      }
    }
    const compiled = await call(owner, "compile_project");
    expect(compiled).toMatchObject({ ok: true, mainFile: "main.tex" });
    const query = new URLSearchParams({ projectId, mainFile: "main.tex", runId: compiled.runId });
    expect((await fetch(endpoint + "/downloads/submission?" + query, { headers: { authorization: "Bearer " + owner } })).status).toBe(404);
  });

  it("shares web compile results without confusing a failed run with the published PDF", async () => {
    await enable();
    member("read");
    const reader = (await token("member")).token;
    expect(await call(reader, "get_compile_status")).toEqual({ mainFile: "main.tex", latestRun: null, publishedPdfRunId: null });
    expect(await call(reader, "compile_project")).toMatchObject({ code: "FORBIDDEN" });
    member("edit");
    fs.writeFileSync(source("another.tex"), "\\documentclass{article}\n\\begin{document}Current text\\end{document}");
    const compiled = await call(reader, "compile_project", { mainFile: "another.tex" });
    expect(compiled).toMatchObject({ mainFile: "another.tex", ok: true, pdfAvailable: true });
    expect((await call(reader, "get_project")).mainFile).toBe("main.tex");
    expect((await call(reader, "get_compile_status", { mainFile: "another.tex" })).publishedPdfRunId).toBe(compiled.runId);
    expect((await web("GET", `/api/projects/${projectId}/compile/latest?mainFile=another.tex`)).json().latestRun.id).toBe(compiled.runId);
    const link = await call(reader, "download_pdf", { mainFile: "another.tex", runId: compiled.runId });
    expect(link.downloadPath).toContain(endpointPath + "/downloads/pdf?");
    expect(link.downloadPath).not.toContain(reader);
    const url = webOrigin + link.downloadPath;
    const headers = { authorization: "Bearer " + reader };
    expect((await fetch(url, { headers: { cookie: cookies.get("owner")! } })).status).toBe(401);
    expect((await fetch(url, { headers: { ...headers, origin: webOrigin } })).status).toBe(403);
    member("read");
    const pdf = await fetch(url, { headers });
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(await pdf.text()).toContain("Current text");

    member("edit");
    fs.appendFileSync(source("another.tex"), "\n% fake-latexmk-failure");
    const failure = await call(reader, "compile_project", { mainFile: "another.tex" });
    expect(failure).toMatchObject({ ok: false, pdfAvailable: false });
    expect(failure.log).toContain("Test compile failure");
    expect(await call(reader, "get_compile_status", { mainFile: "another.tex", runId: failure.runId }))
      .toMatchObject({ latestRun: { runId: failure.runId, status: "failed" }, publishedPdfRunId: compiled.runId });
    const retainedLog = "a".repeat(16_383) + "📄" + "b".repeat(8_000);
    db.prepare("UPDATE compile_runs SET log = ? WHERE id = ?").run(retainedLog, failure.runId);
    const target = { mainFile: "another.tex", runId: failure.runId };
    const firstPage = (await call(reader, "get_compile_status", { ...target, logOffset: 1 })).latestRun;
    const lastPage = (await call(reader, "get_compile_status", { ...target, logOffset: firstPage.nextLogOffset })).latestRun;
    expect(firstPage.log.length).toBe(16_383);
    expect(lastPage.nextLogOffset).toBeNull();
    expect(firstPage.log + lastPage.log).toBe(retainedLog);
    expect(await call(reader, "download_pdf", { mainFile: "another.tex", runId: failure.runId })).toMatchObject({ code: "PDF_NOT_FOUND" });
    const otherProject = await createProject("Other");
    const foreignUrl = new URL(url);
    foreignUrl.searchParams.set("projectId", otherProject);
    expect((await fetch(foreignUrl, { headers })).status).toBe(403);
    const mismatchedUrl = new URL(url);
    mismatchedUrl.searchParams.set("mainFile", "main.tex");
    expect((await fetch(mismatchedUrl, { headers })).status).toBe(404);
    db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = 'member'").run(projectId);
    expect((await fetch(url, { headers })).status).toBe(403);
  });

  it("keeps secrets and project scopes private and rechecks account, membership and expiry", async () => {
    await enable();
    const otherProject = await createProject("Private project", "outsider");
    member("read");
    expect((await web("POST", personal, "member", { projectId, name: "Write", writable: true })).json().code).toBe("REQUEST_INVALID");
    expect((await web("POST", personal, "owner", { projectId: otherProject, name: "Out of scope" })).statusCode).toBe(404);
    expect((await web("POST", personal, "owner", { projectId, name: "Forged" }, { origin: "https://other.invalid" })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: basePath + personal })).statusCode).toBe(401);
    const writer = await token("member");
    expect(await call(writer.token, "get_project")).toMatchObject({ permission: "read", scopes: ["files:read", "comments:read"] });
    member("edit");
    const memberSettings = (await web("GET", personal, "member")).json<McpTokenSettings>();
    expect(memberSettings.projects.map(project => project.id)).toEqual([projectId]);
    expect(memberSettings.tokens[0]).toMatchObject({ scope: "project", permission: "edit" });
    expect(JSON.stringify(memberSettings)).not.toContain(writer.token);
    expect(JSON.stringify(db.prepare("SELECT * FROM mcp_tokens").all())).not.toContain(writer.token);
    const ownerSettings = (await web("GET", personal)).json<McpTokenSettings>();
    expect(ownerSettings.tokens).toEqual([]);
    expect((await web("DELETE", personal + "/" + writer.info.id, "outsider")).statusCode).toBe(404);
    expect((await web("DELETE", "/api/admin/mcp-tokens/" + writer.info.id, "outsider")).statusCode).toBe(404);
    expect(await call(writer.token, "get_project")).toMatchObject({ id: projectId, name: "MCP paper",
      scopes: ["files:read", "files:write", "comments:read", "comments:write"] });
    expect(await call(writer.token, "get_project", { projectId: otherProject })).toMatchObject({ code: "INVALID_ARGUMENT" });
    member("read");
    expect(await call(writer.token, "create_file", { path: "denied.tex", content: "", idempotencyKey: "downgrade" })).toMatchObject({ code: "FORBIDDEN" });
    expect(await call(writer.token, "get_project")).toMatchObject({ scopes: ["files:read", "comments:read"] });
    db.prepare("DELETE FROM project_members WHERE user_id = 'member'").run();
    expect(await call(writer.token, "get_project")).toMatchObject({ code: "FORBIDDEN" });
    member("edit");
    db.prepare("UPDATE users SET disabled = 1 WHERE id = 'member'").run();
    expect((await rpc(writer.token, "ping")).status).toBe(401);
    db.prepare("UPDATE users SET disabled = 0 WHERE id = 'member'").run();
    expect((await web("GET", "/api/admin/mcp-tokens")).statusCode).toBe(404);
    expect((await web("DELETE", "/api/admin/mcp-tokens/" + writer.info.id)).statusCode).toBe(404);
    expect((await web("DELETE", personal + "/" + writer.info.id)).statusCode).toBe(404);
    expect((await rpc(writer.token, "ping")).status).toBe(200);
    expect((await web("DELETE", personal + "/" + writer.info.id, "member")).json()).toEqual({ deleted: true });
    expect((await rpc(writer.token, "ping")).status).toBe(401);
    const expired = await token();
    db.prepare("UPDATE mcp_tokens SET expires_at = '2000-01-01' WHERE id = ?").run(expired.info.id);
    expect((await rpc(expired.token, "ping")).status).toBe(401);
  });

  it("lists only accessible projects and inherits each project's changing permissions with one account token", async () => {
    await enable();
    member("read");
    const owned = await createProject("Member's paper", "member");
    const privateId = await createProject("Private to another user", "outsider");
    const { token: account } = await token("member", "all", null);
    const { token: bound } = await token("member");
    expect((await (await rpc(account, "tools/list")).json()).result.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "list_projects" }),
      expect.objectContaining({ name: "create_file", inputSchema: expect.objectContaining({ required: expect.arrayContaining(["projectId"]) }) })
    ]));
    const first = await call(account, "list_projects", { limit: 1 });
    const second = await call(account, "list_projects", { limit: 1, cursor: first.nextCursor });
    expect(second.nextCursor).toBeNull();
    expect([...first.projects, ...second.projects]).toEqual(expect.arrayContaining([
      { id: projectId, name: "MCP paper", permission: "read" }, { id: owned, name: "Member's paper", permission: "owner" }
    ]));
    expect(await call(bound, "list_projects")).toMatchObject({ code: "FORBIDDEN" });
    expect(await call(account, "get_project")).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await call(account, "get_project", { projectId: privateId })).toMatchObject({ code: "FORBIDDEN" });
    expect(await call(account, "read_file", { projectId, path: "main.tex" })).toMatchObject({ content: expect.any(String) });
    const write = { path: "chapter.tex", content: "New", idempotencyKey: "shared-key" };
    expect(await call(account, "create_file", { projectId, ...write })).toMatchObject({ code: "FORBIDDEN" });
    expect(await call(account, "create_file", { projectId: owned, ...write })).toMatchObject({ durable: true });
    member("edit");
    expect(await call(account, "create_file", { projectId, ...write })).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await call(account, "create_file", { projectId, ...write, idempotencyKey: "different-project" })).toMatchObject({ durable: true });
    db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = 'member'").run(projectId);
    expect(await call(account, "get_project", { projectId })).toMatchObject({ code: "FORBIDDEN" });
    expect(await call(account, "list_projects")).toMatchObject({ projects: [{ id: owned }] });
    const newlyCreated = await createProject("Another paper", "member");
    expect(await call(account, "get_project", { projectId: newlyCreated })).toMatchObject({ permission: "owner" });
  });

  it("supports 30, 90, 180 days and permanent tokens, and requires an explicit project scope", async () => {
    await enable();
    for (const days of [30, 90, 180]) {
      const { info } = await token("owner", "project", days);
      expect(Math.abs(Date.parse(info.expiresAt!) - Date.now() - days * 86_400_000)).toBeLessThan(2_000);
    }
    expect((await web("POST", personal, "owner", { name: "Omitted project" })).statusCode).toBe(400);
    expect((await web("POST", personal, "owner", { name: "Unsupported lifetime", projectId, expiresInDays: 7 })).statusCode).toBe(400);
    const permanent = await token("owner", "project", null);
    expect(permanent.info.expiresAt).toBeNull();
    await app.close();
    await open();
    expect((await rpc(permanent.token, "ping")).status).toBe(200);
    expect((await web("DELETE", personal + "/" + permanent.info.id)).statusCode).toBe(200);
    expect((await rpc(permanent.token, "ping")).status).toBe(401);
  });

  it("deletes active tokens directly, enforces ownership, and cleans up older tokens even with MCP off", async () => {
    await enable();
    const permanent = await token("owner", "all", null);
    const expired = await token();
    const paused = await token();
    const legacy = await token();
    const activePath = personal + "/" + permanent.info.id;
    const expiredPath = personal + "/" + expired.info.id;
    expect((await rpc(permanent.token, "ping")).status).toBe(200);
    expect((await web("DELETE", activePath, "outsider")).statusCode).toBe(404);
    expect((await web("DELETE", activePath, "owner", undefined, { origin: "https://other.invalid" })).statusCode).toBe(403);
    expect((await rpc(permanent.token, "ping")).status).toBe(200);
    db.prepare("INSERT INTO mcp_write_receipts (token_id, key, request_digest) VALUES (?, 'write', 'digest')").run(permanent.info.id);
    expect((await web("DELETE", activePath)).json()).toEqual({ deleted: true });
    expect((await rpc(permanent.token, "ping")).status).toBe(401);
    expect(db.prepare("SELECT 1 FROM mcp_tokens WHERE id = ?").get(permanent.info.id)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM mcp_write_receipts WHERE token_id = ?").get(permanent.info.id)).toBeUndefined();

    await web("PATCH", settings, "owner", { enabled: false });
    const recentPast = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE id = ?").run(recentPast, legacy.info.id);
    db.prepare("UPDATE mcp_tokens SET expires_at = ? WHERE id = ?").run(recentPast, expired.info.id);
    expect((await web("GET", personal)).json().tokens).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: legacy.info.id, state: "revoked" }),
      expect.objectContaining({ id: paused.info.id, state: "disabled" }),
      expect.objectContaining({ id: expired.info.id, state: "expired" })
    ]));
    expect((await web("DELETE", expiredPath)).json()).toEqual({ deleted: true });
    expect((await web("DELETE", personal + "/" + legacy.info.id)).json()).toEqual({ deleted: true });
    expect((await web("DELETE", personal + "/" + paused.info.id)).json()).toEqual({ deleted: true });
    expect((await web("GET", personal)).json().tokens).toEqual([]);
    await enable();
    expect((await rpc(paused.token, "ping")).status).toBe(401);
  });

  it("does not serve an HTML guide on the protocol endpoint", async () => {
    await enable();
    expect((await fetch(endpoint, { headers: { cookie: cookies.get("owner")!, accept: "text/html" }, redirect: "manual" })).status).toBe(401);
  });

  it("lists binary metadata safely and reads bounded text without splitting Unicode", async () => {
    fs.mkdirSync(source("sections"));
    fs.writeFileSync(source(".env"), "SECRET");
    fs.writeFileSync(source("settings.pem"), "PRIVATE");
    fs.writeFileSync(source("image.png"), Buffer.from([0, 25]));
    fs.writeFileSync(source("binary.tex"), Buffer.from([0, 25]));
    fs.writeFileSync(source("sections/unicode.tex"), "a" + "😀".repeat(17_000) + "\r\n最後");
    await enable();
    const { token: read } = await token();
    const files: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(read, "list_files", { cursor, limit: 2 });
      files.push(...page.items.map((item: { path: string }) => item.path));
      cursor = page.nextCursor;
    } while (cursor && files.length < 30);
    expect(files).toEqual(["binary.tex", "image.png", "main.tex", "sections"]);
    expect(await call(read, "read_file", { path: "binary.tex" })).toMatchObject({ code: "UNSUPPORTED_FILE" });
    for (const blocked of ["../main.tex", "sections/../main.tex", ".git/config", ".env", "settings.pem", "C:\\Windows\\anything"]) {
      expect(await call(read, "read_file", { path: blocked })).toMatchObject({ code: "INVALID_PATH" });
    }
    const excerpt = await call(read, "read_file", { path: "sections/unicode.tex" });
    expect(excerpt).toMatchObject({ startLine: 1, encoding: "utf-8", truncated: true, continuation: { startLine: 1, startColumn: 16385 } });
    const rest = await call(read, "read_file", { path: "sections/unicode.tex", ...excerpt.continuation });
    expect(excerpt.content + rest.content).toBe("a" + "😀".repeat(17_000) + "\n最後");
    expect(rest).toMatchObject({ version: excerpt.version, truncated: false });
    expect(await call(read, "read_file", { path: "sections/unicode.tex", startLine: 2, endLine: 2 })).toMatchObject({ content: "最後" });
  });

  it.skipIf(process.platform === "win32")("does not follow symlinks to files or directories", async () => {
    fs.writeFileSync(path.join(root, "private.tex"), "never disclose");
    fs.symlinkSync(path.join(root, "private.tex"), source("alias.tex"));
    fs.symlinkSync(root, source("alias-dir"), "dir");
    await enable();
    const { token: write } = await token();
    expect(await call(write, "list_files")).toMatchObject({ items: [{ path: "main.tex" }] });
    expect(await call(write, "read_file", { path: "alias.tex" })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(write, "list_files", { directory: "alias-dir" })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(write, "create_file", { path: "alias-dir/new.tex", content: "", idempotencyKey: "symlink" })).toMatchObject({ code: "INVALID_PATH" });
    expect(fs.existsSync(path.join(root, "new.tex"))).toBe(false);
  });

  it("creates without overwriting and atomically validates exact edits, concurrent versions and idempotency", async () => {
    await enable();
    const { token: write } = await token();
    member("read");
    const { token: read } = await token("member");
    const create = { path: "chapter.tex", content: "alpha beta gamma\ncat cat\n", idempotencyKey: "new" };
    expect(await call(read, "create_file", create)).toMatchObject({ code: "FORBIDDEN" });
    const created = await call(write, "create_file", create);
    expect(created).toMatchObject({ durable: true, path: create.path });
    expect(await call(write, "create_file", create)).toEqual({ ...created, replayed: true });
    expect(await call(write, "create_file", { ...create, content: "no" })).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await call(write, "create_file", { ...create, idempotencyKey: "exists" })).toMatchObject({ code: "FILE_EXISTS" });
    expect(await call(write, "create_file", { ...create, path: "absent/chapter.tex", idempotencyKey: "missing" })).toMatchObject({ code: "NOT_FOUND" });
    const initial = await call(read, "read_file", { path: create.path });
    expect(initial.version).toBe(created.version);
    const edit = { path: create.path, expectedVersion: initial.version };
    const replace = (oldText: string, newText: string) => ({ oldText, newText });
    expect(await call(write, "edit_file", { ...edit, idempotencyKey: "multiple", edits: [replace("cat", "dog"), replace("alpha", "A")] })).toMatchObject({ code: "AMBIGUOUS_MATCH" });
    expect(await call(write, "edit_file", { ...edit, idempotencyKey: "overlap", edits: [replace("alpha beta", "AB"), replace("beta gamma", "BG")] })).toMatchObject({ code: "OVERLAPPING_EDITS" });
    expect(fs.readFileSync(source(create.path), "utf8")).toBe(create.content);
    const alternatives = [
      { ...edit, idempotencyKey: "agent-1", edits: [replace("alpha", "A"), replace("gamma", "G")] },
      { ...edit, idempotencyKey: "agent-2", edits: [replace("beta", "B")] }
    ];
    const results = await Promise.all(alternatives.map(args => call(write, "edit_file", args)));
    expect(results.filter(result => result.code)).toEqual([{ code: "VERSION_CONFLICT", message: expect.any(String) }]);
    const winner = results.findIndex(result => result.durable);
    expect(winner).not.toBe(-1);
    expect(fs.readFileSync(source(create.path), "utf8")).toBe(winner === 0 ? "A beta G\ncat cat\n" : "alpha B gamma\ncat cat\n");
    expect(await call(write, "edit_file", alternatives[winner])).toEqual({ ...results[winner], replayed: true });
  });

  function persistCrashDraft(text: string) {
    const doc = new Y.Doc();
    doc.getText("source:main.tex").insert(0, text);
    const file = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Y.encodeStateAsUpdate(doc));
    fs.writeFileSync(collaborationEpochPath(config, projectId), crypto.randomUUID());
    doc.destroy();
  }

  it("recovers a cold collaboration draft before reading and anchoring a comment", async () => {
    await enable();
    const writer = (await token()).token;
    fs.writeFileSync(source("main.tex"), "Old source");
    persistCrashDraft("Recovered source");
    const file = await call(writer, "read_file", { path: "main.tex" });
    expect(file.content).toBe("Recovered source");
    const review = await call(writer, "draft_comments", {
      drafts: [{ path: file.path, expectedVersion: file.version, quote: "Recovered", content: "Check this." }]
    });
    const result = await call(writer, "publish_comments", {
      reviewId: review.reviewId, draftIds: [review.drafts[0].draftId], idempotencyKey: "after-recovery"
    });
    const thread = await call(writer, "get_comment_thread", { commentId: result.published[0].commentId });
    expect(thread.comment.anchor).toMatchObject({ exactText: "Recovered", status: "attached" });
  });

  it.each(["draft", "publish"])("checks cold recovery again before %s", async stage => {
    await enable();
    const writer = (await token()).token;
    fs.writeFileSync(source("main.tex"), "Old source");
    const file = await call(writer, "read_file", { path: "main.tex" });
    if (stage === "draft") persistCrashDraft("New source");
    const review = await call(writer, "draft_comments", {
      drafts: [{ path: file.path, expectedVersion: file.version, quote: "Old", content: "Check this." }]
    });
    if (stage === "draft") {
      expect(review.code).toBe("VERSION_CONFLICT");
    } else {
      persistCrashDraft("New source");
      expect(await call(writer, "publish_comments", {
        reviewId: review.reviewId, draftIds: [review.drafts[0].draftId], idempotencyKey: "before-recovery"
      })).toMatchObject({ code: "ANCHOR_LOST" });
    }
    expect((await call(writer, "list_comments")).comments).toEqual([]);
  });

  it("delivers notifications for all 100 published drafts without resending on replay", async () => {
    await enable();
    member("read");
    feishuFetch.mockReset().mockImplementation(async () => Response.json({ code: 0 }));
    const settings = await web("PUT", "/api/me/feishu-notifications", "member", {
      webhook: "https://open.feishu.cn/open-apis/bot/v2/hook/fixture-webhook-12345678",
      defaultLevel: "comments", projectLevels: {}, includeReplies: false, shareDetails: true
    });
    expect(settings.statusCode).toBe(200);
    const writer = (await token()).token;
    fs.writeFileSync(source("main.tex"), "Example");
    const file = await call(writer, "read_file", { path: "main.tex" });
    const drafts = Array.from({ length: 100 }, (_, i) => ({
      path: file.path, expectedVersion: file.version, quote: "Example", content: "Question " + i
    }));
    const review = await call(writer, "draft_comments", { drafts, limit: 100 });
    const publish = { reviewId: review.reviewId, draftIds: review.drafts.map((d: { draftId: string }) => d.draftId),
      idempotencyKey: "all-comments" };
    expect((await call(writer, "publish_comments", publish)).published).toHaveLength(100);
    expect((await call(writer, "publish_comments", publish)).replayed).toBe(true);
    await vi.waitFor(() => expect(feishuFetch).toHaveBeenCalledTimes(100));
    expect(new Set(feishuFetch.mock.calls.map(([, options]) => options?.body)).size).toBe(100);
  });

  it("requires a prior draft_comments review even for an owner", async () => {
    await enable();
    const { token: owner } = await token();
    const signals = vi.spyOn(CollaborationService.prototype, "signalComments");
    const direct = { drafts: [{ path: "main.tex", quote: "Example", content: "Explain?" }], idempotencyKey: "direct" };
    expect(await call(owner, "publish_comments", direct)).toMatchObject({ code: "INVALID_ARGUMENT" });
    const unknown = { reviewId: crypto.randomUUID(), draftIds: [crypto.randomUUID()], idempotencyKey: "unknown" };
    expect(await call(owner, "publish_comments", unknown)).toMatchObject({ code: "REVIEW_NOT_FOUND" });
    expect(signals).not.toHaveBeenCalled();
    expect((await call(owner, "list_comments")).comments).toEqual([]);
  });

  it("previews top-level comments privately and publishes only the selected drafts once", async () => {
    await enable();
    member("edit");
    const { token: writer } = await token("member");
    const { token: other } = await token("member");
    const path = "main.tex";
    fs.writeFileSync(source(path), "First claim\r\n🌍 claim\r\n");
    const expectedVersion = (await call(writer, "read_file", { path })).version;
    const proposal = { path, expectedVersion, quote: "claim", content: "@owner Add evidence?" };
    const drafts = [{ ...proposal, line: 1 }, { ...proposal, line: 2 }];
    const signals = vi.spyOn(CollaborationService.prototype, "signalComments");
    const url = "/api/projects/" + projectId;
    expect(await call(writer, "draft_comments", { drafts: [proposal] })).toMatchObject({ code: "AMBIGUOUS_MATCH" });
    expect(await call(writer, "draft_comments", { drafts: [{ ...drafts[0], parentId: "x" }] })).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await call(writer, "draft_comments", { drafts: [{ ...proposal, line: 4 }] })).toMatchObject({
      code: "NO_MATCH", message: expect.stringMatching(/beyond the end/)
    });
    const preview = await call(writer, "draft_comments", { drafts });
    expect(preview).toMatchObject({ limit: 20, drafts: [{ line: 1, column: 7 }, { line: 2, column: 3 }] });
    expect(signals).not.toHaveBeenCalled();
    expect((await call(writer, "list_comments")).comments).toEqual([]);
    expect((await web("GET", url + "/mentions")).json().mentions).toEqual([]);
    const publish = { reviewId: preview.reviewId, draftIds: [preview.drafts[1].draftId], idempotencyKey: "approved" };
    expect(await call(other, "publish_comments", publish)).toMatchObject({ code: "REVIEW_NOT_FOUND" });
    expect(await call(writer, "publish_comments", { ...publish, commentId: "x" })).toMatchObject({ code: "INVALID_ARGUMENT" });
    member("read");
    expect(await call(writer, "publish_comments", publish)).toMatchObject({ code: "FORBIDDEN" });
    member("edit");
    const result = await call(writer, "publish_comments", publish);
    expect(result.published).toEqual([{ draftId: publish.draftIds[0], commentId: expect.any(String) }]);
    expect(await call(writer, "publish_comments", publish)).toEqual({ ...result, replayed: true });
    expect(await call(writer, "publish_comments", { ...publish, idempotencyKey: "again" })).toMatchObject({ code: "ALREADY_PUBLISHED" });
    expect(signals).toHaveBeenCalledTimes(1);
    const commentId = result.published[0].commentId;
    expect((await web("GET", url + "/comments?path=main.tex")).json().comments).toMatchObject([
      { id: commentId, authorId: "member", startLine: 2, selectedText: "claim", content: proposal.content }
    ]);
    expect((await web("GET", url + "/mentions")).json().mentions).toMatchObject([{ commentId }]);
    expect(fs.readFileSync(source(path), "utf8")).toBe("First claim\r\n🌍 claim\r\n");
  });

  it("allows read-only previews with a user-selected limit and rejects stale batches atomically", async () => {
    await enable();
    member("read");
    const { token: reader } = await token("member");
    const { token: owner } = await token("owner", "all");
    const proposal = async (path: string) => {
      fs.writeFileSync(source(path), "Example");
      return { path, expectedVersion: (await call(reader, "read_file", { path })).version, quote: "Example", content: "Why?" };
    };
    const first = await proposal("main.tex");
    const second = await proposal("other.tex");
    const drafts = Array.from({ length: 21 }, (_, i) => ({ ...first, content: "Review " + i }));
    for (const limit of [undefined, 0, 101]) {
      expect(await call(reader, "draft_comments", { drafts, limit })).toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect((await call(reader, "draft_comments", { drafts, limit: 21 })).drafts).toHaveLength(21);
    const preview = await call(owner, "draft_comments", { projectId, drafts: [first, second] });
    const publish = { projectId, reviewId: preview.reviewId, draftIds: preview.drafts.map((d: { draftId: string }) => d.draftId),
      idempotencyKey: "batch" };
    const signals = vi.spyOn(CollaborationService.prototype, "signalComments");
    fs.appendFileSync(source(second.path), " changed");
    expect(await call(owner, "publish_comments", publish)).toMatchObject({ code: "VERSION_CONFLICT",
      message: expect.stringContaining("other.tex") });
    // Never silently move an approved anchor to another occurrence of the quote.
    fs.writeFileSync(source(second.path), "Moved Example");
    for (const remove of [false, true]) {
      if (remove) fs.unlinkSync(source(second.path));
      const error = await call(owner, "publish_comments", publish);
      expect(error).toMatchObject({ code: "ANCHOR_LOST",
        message: expect.stringMatching(/other\.tex.*original line 1.*No comments were published.*draft_comments/) });
    }
    expect(signals).not.toHaveBeenCalled();
    expect((await call(reader, "list_comments")).comments).toEqual([]);
    expect((await call(owner, "publish_comments", { ...publish, draftIds: publish.draftIds.slice(0, 1) })).published).toHaveLength(1);
  });

  it("rolls back comments, mentions and the receipt together if a later insert fails", async () => {
    await enable();
    member("edit");
    const { token: writer } = await token("member");
    const path = "main.tex";
    fs.writeFileSync(source(path), "First Second");
    const expectedVersion = (await call(writer, "read_file", { path })).version;
    const drafts = ["First", "Second"].map(quote => ({ path, expectedVersion, quote, content: "@owner " + quote }));
    const preview = await call(writer, "draft_comments", { drafts });
    const publish = { reviewId: preview.reviewId, draftIds: preview.drafts.map((d: { draftId: string }) => d.draftId),
      idempotencyKey: "retry" };
    const signals = vi.spyOn(CollaborationService.prototype, "signalComments");
    db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON comments WHEN NEW.selected_text = 'Second' BEGIN SELECT RAISE(ABORT, 'failed'); END");
    expect((await call(writer, "publish_comments", publish)).code).toBeTruthy();
    expect(signals).not.toHaveBeenCalled();
    expect((await call(writer, "list_comments")).comments).toEqual([]);
    expect((await web("GET", "/api/projects/" + projectId + "/mentions")).json().mentions).toEqual([]);
    db.exec("DROP TRIGGER fail_second");
    expect((await call(writer, "publish_comments", publish)).published).toHaveLength(2);
    expect(signals).toHaveBeenCalledTimes(1);
  });

  it("rejects direct comment creation without an MCP preview, even as a project owner", async () => {
    await enable();
    member("read");
    const { token: reader } = await token("member");
    const { token: owner } = await token();
    fs.writeFileSync(source("main.tex"), "First claim\r\nBoundary\r\nSecond claim\r\n");
    const signals = vi.spyOn(CollaborationService.prototype, "signalComments");
    const url = "/api/projects/" + projectId;
    const message = "@owner Could we cite evidence here?";
    const sourceText = "First claim\nBoundary\nSecond claim\n";
    const startOffset = sourceText.lastIndexOf("claim");
    const payload = { path: "main.tex", startOffset, endOffset: startOffset + "claim".length, content: message };
    for (const bearer of [reader, owner]) {
      const tools = (await (await rpc(bearer, "tools/list")).json()).result.tools;
      expect(tools.map((tool: { name: string }) => tool.name)).not.toContain("create_comment");
      for (const name of ["list_comments", "get_comment_thread"]) {
        expect(tools.find((tool: { name: string }) => tool.name === name)?.annotations).toMatchObject({ readOnlyHint: true });
      }
      const source = await call(bearer, "read_file", { path: "main.tex" });
      const publish = await rpc(bearer, "tools/call", { name: "create_comment", arguments: {
        file: "main.tex", anchor: { exactText: "claim", startLine: 3, sourceVersion: source.version },
        message, idempotencyKey: "claim-feedback"
      } });
      expect(await publish.json()).toMatchObject({ error: { code: -32602 } });
      expect((await web("POST", url + "/comments", "owner", payload, { authorization: "Bearer " + bearer, cookie: "" })).statusCode).toBe(401);
    }
    expect(signals).not.toHaveBeenCalled();
    expect(await call(reader, "list_comments")).toEqual({ comments: [], nextCursor: null });
    expect((await web("GET", url + "/mentions")).json().mentions).toEqual([]);

    // A signed-in collaborator can still post through the native web route.
    const posted = await web("POST", url + "/comments", "member", payload);
    expect(posted.statusCode).toBe(201);
    expect(signals).toHaveBeenCalledTimes(1);
    const threadId = posted.json().comment.id;
    const listed = (await web("GET", url + "/comments?path=main.tex")).json().comments;
    expect(listed).toMatchObject([{ id: threadId, selectedText: "claim", startLine: 3, content: message, authorId: "member" }]);
    expect((await web("GET", url + "/mentions")).json().mentions).toMatchObject([{ commentId: threadId, readAt: null }]);
    expect(fs.readFileSync(source("main.tex"), "utf8")).toBe("First claim\r\nBoundary\r\nSecond claim\r\n");

    for (const [index, content] of ["I can add an example.", "I added the citation."].entries()) {
      const response = await web("POST", url + "/comments/" + threadId + "/replies", "owner", { content });
      expect(response.statusCode).toBe(201);
      db.prepare("UPDATE comment_replies SET created_at = ? WHERE id = ?").run(`2026-03-0${index + 4}`, response.json().reply.id);
    }
    const page = await call(reader, "get_comment_thread", { commentId: threadId, limit: 1 });
    expect(page.comment).toMatchObject({ status: "open", file: "main.tex", replyCount: 2, author: { username: "member" },
      message, anchor: { exactText: "claim", status: "attached", startLine: 3, endLine: 3 } });
    const next = await call(reader, "get_comment_thread", { commentId: threadId, cursor: page.nextCursor, limit: 1 });
    expect([...page.replies, ...next.replies].map(reply => reply.message)).toEqual(["I can add an example.", "I added the citation."]);
    expect(next.nextCursor).toBeNull();
    expect(await call(reader, "list_comments", { file: "main.tex" })).toMatchObject({
      comments: [{ id: threadId, status: "open", replyCount: 2 }], nextCursor: null
    });
    expect((await web("PATCH", url + "/comments/" + threadId, "owner", { resolved: true })).statusCode).toBe(200);
    expect(await call(reader, "list_comments")).toEqual({ comments: [], nextCursor: null });
    expect(await call(reader, "list_comments", { status: "resolved" })).toMatchObject({ comments: [{ id: threadId, status: "resolved" }] });
  });

  it("reads moved native comment anchors from the collaborative document", async () => {
    await enable();
    const writer = (await token()).token;
    fs.writeFileSync(source("main.tex"), "First line\nActual claim\n");
    const reads = vi.spyOn(CollaborationService.prototype, "fileContent");
    const original = await call(writer, "read_file", { path: "main.tex" });
    const collaboration = reads.mock.contexts[0] as CollaborationService;
    const startOffset = original.content.indexOf("Actual claim");
    const first = await web("POST", "/api/projects/" + projectId + "/comments", "owner", {
      path: "main.tex", startOffset, endOffset: startOffset + "Actual claim".length, content: "Please add a citation."
    });
    expect(first.statusCode).toBe(201);
    await collaboration.prepareSourceEditRoom(projectId);
    expect(collaboration.importExternalText(projectId, "main.tex", "New line\n" + original.content, "member")).toBe(true);
    const detail = await call(writer, "get_comment_thread", { commentId: first.json().comment.id });
    expect(detail.comment.anchor).toMatchObject({ exactText: "Actual claim", status: "attached", startLine: 3 });
    expect((await call(writer, "list_comments")).comments).toHaveLength(1);
  });

  it("scopes comment IDs and cursors, and paginates past comments on restricted paths", async () => {
    await enable();
    const other = await createProject("Other user's notes", "outsider");
    const otherSource = "Confidential discussion";
    fs.writeFileSync(path.join(sourceRoot(config, other), "main.tex"), otherSource);
    const foreign = await web("POST", "/api/projects/" + other + "/comments", "outsider",
      { path: "main.tex", startOffset: 0, endOffset: otherSource.length, content: otherSource });
    expect(foreign.statusCode).toBe(201);
    const foreignId = foreign.json().comment.id;
    const all = (await token("owner", "all")).token;
    expect(await call(all, "get_comment_thread", { projectId, commentId: foreignId })).toMatchObject({ code: "COMMENT_NOT_FOUND" });
    expect(await call(all, "get_comment_thread", { projectId: other, commentId: foreignId })).toMatchObject({ code: "FORBIDDEN" });
    const insert = db.prepare("INSERT INTO comments (id, project_id, file_path, author_id, content, created_at, updated_at) VALUES (?, ?, ?, 'owner', ?, ?, ?)");
    insert.run("restricted", projectId, ".private.tex", "Hidden source discussion", "2026-03-04", "2026-03-04");
    insert.run("visible", projectId, "main.tex", "Visible discussion", "2026-03-03", "2026-03-03");
    expect(await call(all, "get_comment_thread", { projectId, commentId: "restricted" })).toMatchObject({ code: "COMMENT_NOT_FOUND" });
    const page = await call(all, "list_comments", { projectId, limit: 1 });
    expect(page).toMatchObject({ comments: [], nextCursor: expect.any(String) });
    expect(await call(all, "list_comments", { projectId, cursor: page.nextCursor, status: "resolved" })).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await call(all, "list_comments", { projectId, cursor: page.nextCursor, limit: 1 })).toMatchObject({
      comments: [{ id: "visible" }], nextCursor: null
    });
  });

  it("protects a newly configured project rc across MCP files, comments and existing reviews", async () => {
    await enable();
    member("edit");
    const editor = (await token("member")).token;
    const account = (await token("owner", "all")).token;
    const url = "/api/projects/" + projectId;
    const path = "settings/custom.cfg";
    fs.mkdirSync(source("settings"));
    fs.writeFileSync(source(path), "fixture");
    fs.writeFileSync(source("custom.cfg"), "ordinary");
    fs.writeFileSync(source("settings/other.txt"), "other");
    const before = await call(editor, "read_file", { path });
    const proposal = { path, expectedVersion: before.version, quote: "fixture", content: "Check" };
    const review = await call(editor, "draft_comments", { drafts: [proposal] });
    const posted = await web("POST", url + "/comments", "owner", { path, startOffset: 0, endOffset: 7, content: "Check" });
    expect(posted.statusCode).toBe(201);
    const commentId = posted.json().comment.id;
    expect((await web("PATCH", url, "owner", { latexmkrc: path })).statusCode).toBe(200);
    expect(await call(editor, "list_files", { directory: "settings", limit: 1 }))
      .toMatchObject({ items: [{ path: "settings/other.txt" }], nextCursor: null });
    expect(await call(editor, "read_file", { path: "custom.cfg" })).toMatchObject({ content: "ordinary" });
    expect(await call(account, "read_file", { projectId, path })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(editor, "create_file", { path, content: "", idempotencyKey: "rc" })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(editor, "list_comments")).toMatchObject({ comments: [] });
    expect(await call(editor, "list_comments", { file: path })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(editor, "get_comment_thread", { commentId })).toMatchObject({ code: "COMMENT_NOT_FOUND" });
    expect(await call(editor, "draft_comments", { drafts: [proposal] })).toMatchObject({ code: "INVALID_PATH" });
    expect(await call(editor, "publish_comments", { reviewId: review.reviewId,
      draftIds: [review.drafts[0].draftId], idempotencyKey: "rc-review" })).toMatchObject({ code: "INVALID_PATH" });
    expect((await web("PATCH", url, "owner", { latexmkrc: null })).statusCode).toBe(200);
    expect(await call(editor, "read_file", { path })).toMatchObject({ content: "fixture" });
    expect((await call(editor, "list_comments")).comments).toHaveLength(1);
  });

  it.each(["delete", "toggle", "downgrade", "configure"] as const)("rechecks queued writes when access changes (%s)", async (change) => {
    await enable();
    if (change === "downgrade") member("edit");
    const { token: write, info } = change === "downgrade" ? await token("member", "all") : await token();
    const target = change === "downgrade" ? { projectId } : {};
    const prepare = vi.spyOn(CollaborationService.prototype, "prepareSourceEditRoom");
    const queued = vi.spyOn(ProjectMutationCoordinator.prototype, "runSnapshot");
    const before = await call(write, "read_file", { ...target, path: "main.tex" });
    const coordinator = queued.mock.contexts[0] as ProjectMutationCoordinator;
    let entered!: () => void, release!: () => void;
    const enteredQueue = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holding = coordinator.runSnapshot(projectId, async () => { entered(); await gate; });
    await enteredQueue;
    const pending = call(write, "edit_file", { ...target, path: "main.tex", expectedVersion: before.version, idempotencyKey: "queued",
      edits: [{ oldText: before.content, newText: "must not be saved" }] });
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(3));
      if (change === "delete") expect((await web("DELETE", personal + "/" + info.id)).statusCode).toBe(200);
      else if (change === "downgrade") member("read");
      else if (change === "configure") db.prepare("UPDATE projects SET latexmkrc = main_file WHERE id = ?").run(projectId);
      else {
        expect((await web("PATCH", settings, "owner", { enabled: false })).statusCode).toBe(200);
        await enable();
      }
    } finally {
      release();
      await holding;
    }
    expect(await pending).toMatchObject({ code: change === "toggle" ? "REQUEST_CANCELLED" : change === "configure" ? "INVALID_PATH" : "FORBIDDEN" });
    expect(prepare).not.toHaveBeenCalled();
    expect(fs.readFileSync(source("main.tex"), "utf8")).toBe(before.content);
  });

  it("does not retry an unconfirmed write", async () => {
    await enable();
    const { token: write } = await token();
    const read = await call(write, "read_file", { path: "main.tex" });
    const apply = vi.spyOn(CollaborationService.prototype, "applySourceEdits").mockImplementationOnce(() => { throw new Error("injected write failure"); });
    const edit = { path: "main.tex", expectedVersion: read.version, idempotencyKey: "unknown",
      edits: [{ oldText: read.content, newText: "Replacement" }] };
    expect(await call(write, "edit_file", edit)).toMatchObject({ code: "WRITE_OUTCOME_UNCERTAIN" });
    expect(await call(write, "edit_file", edit)).toMatchObject({ code: "WRITE_OUTCOME_UNCERTAIN" });
    expect(apply).toHaveBeenCalledOnce();
  });

  it("issues credentials for a Web host configured on a non-loopback interface", async () => {
    await app.close();
    app = await buildApp({ ...config, host: "192.0.2.1" }, db, { logger: false });
    await app.ready();
    expect((await web("PATCH", settings, "owner", { enabled: true })).json()).toEqual({ enabled: true, endpointPath });
    expect((await web("GET", "/api/health")).statusCode).toBe(200);
    expect((await token()).endpointPath).toBe(endpointPath);
  });

  it("migrates a version 40 database without losing projects", async () => {
    await app.close();
    db.exec("DROP TABLE mcp_write_receipts; DROP TABLE mcp_tokens; DROP TABLE mcp_settings; DELETE FROM texlite_schema_migrations WHERE version >= 41");
    db.close();
    db = openDatabase(config);
    expect(db.prepare("SELECT enabled FROM mcp_settings").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId)).toEqual({ id: projectId });
    expect(db.prepare("SELECT name FROM texlite_schema_migrations WHERE version = 42").get()).toEqual({ name: "mcp_account_scope_and_expiry" });
    await open();
  });

  it("migrates pre-release tokens without widening the scope or elevating old read-only credentials", async () => {
    const legacyWritable = "tlmcp_" + "A".repeat(43);
    const legacyReadOnly = "tlmcp_" + "B".repeat(43);
    await app.close();
    db.exec(`
      ALTER TABLE mcp_tokens ADD COLUMN writable INTEGER NOT NULL DEFAULT 0;
      DELETE FROM texlite_schema_migrations WHERE version >= 42;
      INSERT INTO mcp_settings (id, enabled) VALUES (1, 1);
    `);
    const insert = db.prepare(`
      INSERT INTO mcp_tokens (id, digest, user_id, project_id, name, writable, created_at, expires_at)
      VALUES (?, ?, 'owner', ?, ?, ?, '2026-01-01', '2099-01-01')
    `);
    insert.run("legacy-write", digestToken(legacyWritable), projectId, "Write", 1);
    insert.run("legacy-read", digestToken(legacyReadOnly), projectId, "Read", 0);
    db.prepare("INSERT INTO mcp_write_receipts VALUES (?, ?, ?, ?)").run("legacy-write", "old-request",
      digestToken(JSON.stringify(["create_file", "old.tex", "Old text", null, []])), JSON.stringify({ durable: true }));
    db.close();
    db = openDatabase(config);
    await open();
    expect((await rpc(legacyReadOnly, "ping")).status).toBe(401);
    expect(await call(legacyWritable, "create_file", { path: "old.tex", content: "Old text", idempotencyKey: "old-request" }))
      .toEqual({ durable: true, replayed: true });
    expect((await web("GET", personal)).json().tokens).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "legacy-write", scope: "project", state: "active" }),
      expect.objectContaining({ id: "legacy-read", scope: "project", state: "revoked" })
    ]));
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    expect((await rpc(legacyWritable, "ping")).status).toBe(401);
    expect(db.prepare("SELECT count(*) AS count FROM mcp_write_receipts").get()).toEqual({ count: 0 });
  });
});
