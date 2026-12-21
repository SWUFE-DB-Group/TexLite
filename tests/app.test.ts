import { createTestConfig } from "./helpers/testConfig";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import type { OutgoingHttpHeaders } from "node:http";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, escapeGlobPattern } from "../src/server/app.js";
import { TexcountService } from "../src/server/texcount.js";
import * as processTree from "../src/server/processTree.js";
import { CollaborationService } from "../src/server/collaboration.js";
import type { Config } from "../src/server/config.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { MAX_CITATION_BIBTEX_BYTES } from "../src/server/limits.js";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../src/server/security.js";
import { createProjectFiles, outputRoot, sourceRoot } from "../src/server/files.js";
import { ProjectHistoryService } from "../src/server/history.js";
import { ProjectMutationCoordinator } from "../src/server/projectMutations.js";
import { DrawioLocks } from "../src/server/drawioLocks.js";
import { captureCompileSnapshot, publishCompileArtifacts } from "../src/server/compiler.js";
import * as metricSummaries from "../src/server/metrics.js";
import { projectIconColors } from "../src/shared/projectIcons.js";
import * as snapshotDiff from "../src/server/snapshotDiff.js";
import { useFakeTexTools } from "./texTools";
import { ZipReader, Uint8ArrayReader, TextWriter } from "@zip.js/zip.js/lib/zip-core-custom.js";

useFakeTexTools();

const hostHarperAvailable = spawnSync("harper-cli", ["--version"], { stdio: "ignore" }).status === 0;
const hostHarperIt = hostHarperAvailable ? it : it.skip;
const hostChktexAvailable = spawnSync("chktex", ["--version"], { stdio: "ignore" }).status === 0;
const hostChktexIt = hostChktexAvailable ? it : it.skip;

function citationPayload(citationKey: string, title: string, bibtex: string, extras: Record<string, unknown> = {}): Record<string, unknown> {
  return { bibtex, citationKey, entryType: "article", title, authors: null, year: "2026", ...extras };
}

function sessionCookie(headers: OutgoingHttpHeaders): string {
  const value = headers["set-cookie"];
  const cookie = Array.isArray(value) ? value[0] : value;
  if (typeof cookie !== "string" || !cookie) throw new Error("Expected a Set-Cookie response header");
  return cookie.split(";")[0];
}

describe("texLite application", () => {
  const execFileAsync = promisify(execFile);
  let root: string;
  let config: Config;
  let db: DatabaseConnection;
  let app: FastifyInstance;
  let cookie: string;
  let githubFailure: { pathSuffix: string; status: number; message: string; headers?: Record<string, string> } | null = null;
  const githubRepositories = new Map<string, { name: string; clone_url: string; html_url: string; default_branch: string;
    description: string; owner: { login: string }; private: boolean }>();
  const githubCreates: string[] = [];
  let githubRequestCount = 0;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-test-"));
    config = createTestConfig(root, { siteName: "Test texLite", adminEmail: "admin@example.test", defaultEngine: "pdflatex", allowedEngines: ["pdflatex", "xelatex", "lualatex"], maxUploadBytes: 50 * 1024 * 1024, updatesEnabled: true });
    fs.mkdirSync(path.join(config.clientDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(config.clientDir, "index.html"), "<!doctype html><div id=\"root\"></div>");
    fs.writeFileSync(path.join(config.clientDir, "assets", "app-deadbeef.js"), "export {};\n");
    db = openDatabase(config);
    db.prepare(`INSERT INTO users
      (id, username, display_name, password_hash, role, disabled, must_change_password, can_create_projects, created_at)
      VALUES (?, 'admin', 'Administrator', ?, 'admin', 0, 0, 1, ?)`)
      .run(randomUUID(), await hashPassword("administrator password"), new Date().toISOString());
    const githubFetch: typeof fetch = async (input, init) => {
      githubRequestCount++;
      const url = String(input);
      if (githubFailure && url.endsWith(githubFailure.pathSuffix)) {
        return Response.json({ message: githubFailure.message }, { status: githubFailure.status, headers: githubFailure.headers });
      }
      if (url.endsWith("/user") && init?.method === "GET") {
        return Response.json({ login: "texlite-owner" });
      }
      if (url.endsWith("/user/repos") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { name: string; description: string; private: boolean };
        githubCreates.push(body.name);
        if (githubRepositories.has(body.name)) return Response.json({ message: "Already exists" }, { status: 422 });
        const repository = {
          name: body.name,
          clone_url: `https://github.com/texlite-owner/${body.name}.git`,
          html_url: `https://github.com/texlite-owner/${body.name}`,
          default_branch: ["git-backup-paper", "retry-backup"].includes(body.name) ? "trunk" : "main",
          description: body.description,
          owner: { login: "texlite-owner" },
          private: body.private
        };
        githubRepositories.set(body.name, repository);
        return Response.json(repository, { status: 201 });
      }
      const repository = init?.method === "GET" && /\/repos\/texlite-owner\/([^/]+)$/.exec(url);
      if (repository && githubRepositories.has(repository[1])) {
        return Response.json(githubRepositories.get(repository[1]));
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    };
    app = await buildApp(config, db, { logger: false, githubFetch, updateFetch: async () => Response.json({ version: "99.0.0" }) });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "administrator password" } });
    expect(login.statusCode).toBe(200);
    cookie = sessionCookie(login.headers);
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("lets the only active administrator delete a disabled administrator", async () => {
    const id = randomUUID();
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, disabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
      .run(id, "inactive-admin", "Disabled", "unused", "admin", new Date().toISOString());
    const removed = await app.inject({ method: "DELETE", url: "/api/admin/users/" + id, headers: { cookie } });
    expect(removed.statusCode).toBe(200);
  });

  it("rolls back project deletion before touching files and skips flushing on retry", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Deletion" } });
    const id = created.json().project.id;
    const remove = () => app.inject({ method: "DELETE", url: "/api/projects/" + id, headers: { cookie } });
    db.exec("CREATE TEMP TRIGGER prevent_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    try { expect((await remove()).statusCode).toBe(500); }
    finally { db.exec("DROP TRIGGER prevent_delete"); }
    expect(fs.existsSync(path.join(sourceRoot(config, id), "main.tex"))).toBe(true);
    expect(db.prepare("SELECT 1 FROM pending_project_deletions WHERE project_id = ?").get(id)).toBeUndefined();
    const flush = vi.spyOn(CollaborationService.prototype, "flushProject").mockImplementation(() => { throw new Error("cannot save"); });
    try {
      expect((await remove()).statusCode).toBe(200);
      expect(flush).not.toHaveBeenCalled();
    } finally { flush.mockRestore(); }
    expect(fs.existsSync(sourceRoot(config, id))).toBe(false);
  });

  it.each(["user", "admin"])("requires new %s accounts to rotate their temporary password before using APIs", async (role) => {
    const username = `first-login-${role}`;
    const created = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, password: "temporary-password", role } });
    expect(created.statusCode).toBe(201);
    expect(created.json().user.mustChangePassword).toBe(true);
    const signIn = () => app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "temporary-password" } });
    const first = await signIn(), second = await signIn();
    const firstCookie = sessionCookie(first.headers), secondCookie = sessionCookie(second.headers);
    expect(first.json().user.mustChangePassword).toBe(true);
    expect((await app.inject({ method: "GET", url: "/api/me?reload=1", headers: { cookie: firstCookie } })).json().user.mustChangePassword).toBe(true);
    for (const url of ["/api/projects", "/api/admin/users", "/api/agents/access", "/api/collaboration/example"]) {
      const denied = await app.inject({ method: "GET", url, headers: { cookie: firstCookie } });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().code).toBe("PASSWORD_CHANGE_REQUIRED");
    }
    for (const [currentPassword, newPassword, code] of [
      ["wrong", "replacement-password", "CURRENT_PASSWORD_INVALID"],
      ["temporary-password", "temporary-password", "PASSWORD_UNCHANGED"],
      ["temporary-password", "short", "PASSWORD_TOO_SHORT"]
    ]) {
      const failure = await app.inject({ method: "PUT", url: "/api/me/password", headers: { cookie: firstCookie }, payload: { currentPassword, newPassword } });
      expect(failure.statusCode).toBe(400); expect(failure.json().code).toBe(code);
    }
    const changed = await app.inject({ method: "PUT", url: "/api/me/password", headers: { cookie: firstCookie },
      payload: { currentPassword: "temporary-password", newPassword: "replacement-password" } });
    expect(changed.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: firstCookie } })).json().user.mustChangePassword).toBe(false);
    expect((await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: firstCookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: secondCookie } })).statusCode).toBe(401);
    expect((await signIn()).statusCode).toBe(401);
    const again = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "replacement-password" } });
    expect(again.json().user.mustChangePassword).toBe(false);
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: firstCookie } });
  });

  it("persists the project count preference across logins for the authenticated account only", async () => {
    const username = "project-count-preference";
    const created = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, password: "preference-password" } });
    expect(created.statusCode).toBe(201);
    const signIn = () => loginEstablishedUser(app, { method: "POST", url: "/api/auth/login",
      payload: { username, password: "preference-password" } });
    const first = await signIn();
    expect(first.json().user.showProjectCounts).toBe(true);
    const firstCookie = sessionCookie(first.headers);
    const getMe = (session: string) => app.inject({ method: "GET", url: "/api/me", headers: { cookie: session } });
    const admin = (await getMe(cookie)).json().user;
    const patch = (session: string, payload: object) => app.inject({ method: "PATCH", url: "/api/me/preferences",
      headers: { cookie: session }, payload });
    const unauthenticated = await patch("", { showProjectCounts: false });
    expect(unauthenticated.statusCode).toBe(401);
    const invalid = await patch(firstCookie, { showProjectCounts: "false" });
    expect(invalid.statusCode).toBe(400);
    expect((await getMe(firstCookie)).json().user.showProjectCounts).toBe(true);
    const updated = await patch(firstCookie, { showProjectCounts: false, userId: admin.id });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ showProjectCounts: false });
    expect((await getMe(firstCookie)).json().user.showProjectCounts).toBe(false);
    expect((await getMe(cookie)).json().user.showProjectCounts).toBe(true);
    const second = await signIn();
    expect(second.json().user.showProjectCounts).toBe(false);
    const restored = await patch(sessionCookie(second.headers), { showProjectCounts: true });
    expect(restored.statusCode).toBe(200);
    expect((await getMe(firstCookie)).json().user.showProjectCounts).toBe(true);
  });

  it("requires authentication and exposes only public site config", async () => {
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true, pid: process.pid, latexmk: "latexmk", version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
    const unauthenticated = await app.inject({ method: "GET", url: "/api/projects" });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toMatchObject({ code: "AUTH_REQUIRED" });
    const publicConfig = await app.inject({ method: "GET", url: "/api/config" });
    expect(publicConfig.json()).toMatchObject({
      siteName: "Test texLite", adminEmail: "admin@example.test", minPasswordLength: MIN_PASSWORD_LENGTH,
      maxCitationBibtexBytes: MAX_CITATION_BIBTEX_BYTES
    });
  });

  it("provides opt-in title/abstract previews for all grid entries and refreshes them after source changes", async () => {
    const prefix = `preview-${randomUUID().slice(0, 6)}`;
    const ids: string[] = [];
    let tagId: string | undefined;
    try {
      for (const suffix of ["summary", "empty", "tagged"]) {
        const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: `${prefix} ${suffix}` } });
        expect(created.statusCode, created.body).toBe(201); ids.push(created.json().project.id);
      }
      const write = (id: string, content: string) => app.inject({ method: "PUT", url: `/api/projects/${id}/file`, headers: { cookie }, payload: { path: "main.tex", content } });
      expect((await write(ids[0], String.raw`\title{Paper title}\begin{abstract}A research summary. More detail.\end{abstract}`)).statusCode).toBe(200);
      expect((await write(ids[1], String.raw`\begin{document}\end{document}`)).statusCode).toBe(200);
      const tag = await app.inject({ method: "POST", url: "/api/tags", headers: { cookie }, payload: { name: prefix, color: "blue" } });
      expect(tag.statusCode).toBe(201); tagId = tag.json().tag.id;
      expect((await app.inject({ method: "POST", url: `/api/projects/${ids[2]}/tags`, headers: { cookie }, payload: { tagId } })).statusCode).toBe(201);
      expect((await write(ids[2], "\\title{Tagged paper}")).statusCode).toBe(200);
      const ordinary = await app.inject({ method: "GET", url: `/api/projects?search=${prefix}`, headers: { cookie } });
      expect(ordinary.json().projects.every((project: object) => !("preview" in project))).toBe(true);
      const read = async () => {
        const response = await app.inject({ method: "GET", url: `/api/projects?search=${prefix}&previews=1`, headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().projects as Array<{ id: string; preview?: { title: string; abstract: string } | null }>;
      };
      const previews = await read();
      expect(previews.find((project) => project.id === ids[0])?.preview).toEqual({ title: "Paper title", abstract: "A research summary. More detail." });
      expect(previews.find((project) => project.id === ids[1])?.preview).toEqual({ title: "", abstract: "" });
      expect(previews.find((project) => project.id === ids[2])?.preview).toEqual({ title: "Tagged paper", abstract: "" });
      expect((await write(ids[0], String.raw`\title{Updated title}`)).statusCode).toBe(200);
      expect((await read()).find((project) => project.id === ids[0])?.preview).toEqual({ title: "Updated title", abstract: "" });
    } finally {
      for (const id of ids) await app.inject({ method: "DELETE", url: `/api/projects/${id}`, headers: { cookie } });
      if (tagId) await app.inject({ method: "DELETE", url: `/api/tags/${tagId}`, headers: { cookie } });
    }
  });

  it("restricts update notices and dismissal to administrators", async () => {
    for (const method of ["GET", "POST"] as const) {
      const url = `/api/admin/updates${method === "POST" ? "/dismiss" : ""}`;
      const payload = method === "POST" ? { version: "99.0.0" } : undefined;
      expect((await app.inject({ method, url, payload })).statusCode).toBe(401);
    }
    const userId = randomUUID();
    db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, created_at)
      VALUES (?, ?, 'Reader', 'hash', 'user', ?)`)
      .run(userId, `reader-${userId}`, new Date().toISOString());
    db.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(createHash("sha256").update(userId).digest("hex"), userId, "2099-01-01T00:00:00.000Z", new Date().toISOString());
    const headers = { cookie: `texlite_session=${userId}` };
    try {
      expect((await app.inject({ method: "GET", url: "/api/admin/updates", headers })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/admin/updates/dismiss", headers, payload: { version: "99.0.0" } })).statusCode).toBe(403);
      const result = await app.inject({ method: "GET", url: "/api/admin/updates", headers: { cookie } });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toMatchObject({ update: { latestVersion: "99.0.0" } });
      expect((await app.inject({ method: "POST", url: "/api/admin/updates/dismiss", headers: { cookie }, payload: { version: "1.0.0" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/admin/updates/dismiss", headers: { cookie }, payload: { version: "99.0.0" } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/admin/updates", headers: { cookie } })).json()).toEqual({ update: null });
    } finally {
      db.prepare("DELETE FROM users WHERE id = ?").run(userId);
    }
  });

  it("searches all users and returns stable twenty-user pages with corrected bounds", async () => {
    const prefix = `user-page-${randomUUID()}`;
    const records = Array.from({ length: 21 }, (_, index) => ({
      id: randomUUID(), username: `${prefix}-${String(index).padStart(2, "0")}`,
      displayName: index === 20 ? `${prefix}%_\\实验室研究者` : `Researcher ${index}`
    }));
    const administrator = db.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get() as { password_hash: string };
    const insert = db.prepare(`INSERT INTO users
      (id, username, display_name, password_hash, role, disabled, must_change_password, can_create_projects, created_at)
      VALUES (?, ?, ?, ?, 'user', ?, 0, 0, '2026-01-01T00:00:00.000Z')`);
    db.transaction(() => {
      for (const [index, record] of records.entries()) insert.run(record.id, record.username, record.displayName, administrator.password_hash, index === 19 ? 1 : 0);
    })();
    const url = (query: string, page = "1") => `/api/admin/users?${new URLSearchParams({ q: query, page })}`;
    try {
      const unfiltered = await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie } });
      expect(unfiltered.statusCode).toBe(200);
      expect(unfiltered.json().users).toHaveLength(20);
      expect(unfiltered.json().pagination).toMatchObject({ page: 1, pageSize: 20, total: (db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count });

      const first = await app.inject({ method: "GET", url: url(prefix.toUpperCase()), headers: { cookie } });
      expect(first.statusCode).toBe(200);
      expect(first.json().pagination).toEqual({ page: 1, pageSize: 20, total: 21, totalPages: 2 });
      expect(first.json().users.map((user: { username: string }) => user.username)).toEqual(records.slice(0, 20).map((record) => record.username));
      expect(first.json().users[19]).toMatchObject({ disabled: true, ownedProjects: 0 });
      expect(first.json().users[0]).not.toHaveProperty("password_hash");

      const second = await app.inject({ method: "GET", url: url(prefix, "2"), headers: { cookie } });
      expect(second.json().pagination).toEqual({ page: 2, pageSize: 20, total: 21, totalPages: 2 });
      expect(second.json().users.map((user: { id: string }) => user.id)).toEqual([records[20].id]);

      for (const query of ["实验室研究者", `${prefix}%_\\`]) {
        const filtered = await app.inject({ method: "GET", url: url(query, "999"), headers: { cookie } });
        expect(filtered.json().users.map((user: { id: string }) => user.id)).toEqual([records[20].id]);
        expect(filtered.json().pagination).toEqual({ page: 1, pageSize: 20, total: 1, totalPages: 1 });
      }
      for (const page of ["0", "-1", "not-a-page", "1.5", "Infinity"]) {
        const invalidPage = await app.inject({ method: "GET", url: url(prefix, page), headers: { cookie } });
        expect(invalidPage.json().pagination.page).toBe(1);
        expect(invalidPage.json().users).toHaveLength(20);
      }
      const missing = await app.inject({ method: "GET", url: url(`${prefix}-missing`, "10"), headers: { cookie } });
      expect(missing.json()).toEqual({ users: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 }, summary: unfiltered.json().summary });

      const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: records[0].username, password: "administrator password" } });
      expect(login.statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: url(prefix), headers: { cookie: sessionCookie(login.headers) } })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: url(prefix) })).statusCode).toBe(401);

      const removed = await app.inject({ method: "DELETE", url: `/api/admin/users/${records[20].id}`, headers: { cookie }, payload: { deleteProjects: false } });
      expect(removed.statusCode).toBe(200);
      const afterDelete = await app.inject({ method: "GET", url: url(prefix, "2"), headers: { cookie } });
      expect(afterDelete.json().pagination).toEqual({ page: 1, pageSize: 20, total: 20, totalPages: 1 });
      expect(afterDelete.json().users).toHaveLength(20);
      expect(afterDelete.json().summary.totalUsers).toBe(unfiltered.json().summary.totalUsers - 1);
    } finally {
      const remove = db.prepare("DELETE FROM users WHERE id = ?");
      db.transaction(() => { for (const record of records) remove.run(record.id); })();
    }
  });

  it("reports global management counts independently of search and pagination, including administrators as project creators", async () => {
    const suffix = randomUUID();
    const baseline = (await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie } })).json().summary;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const projectIds = [randomUUID(), randomUUID()];
    const timestamp = new Date().toISOString();
    const insert = db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, can_create_projects, created_at) VALUES (?, ?, ?, 'hash', ?, ?, ?)");
    try {
      insert.run(ids[0], `stats-admin-${suffix}`, "Stats administrator", "admin", 0, timestamp);
      insert.run(ids[1], `stats-writer-${suffix}`, "Stats writer", "user", 1, timestamp);
      insert.run(ids[2], `stats-reader-${suffix}`, "Stats reader", "user", 0, timestamp);
      // Count projects outside the requesting administrator's accessible catalog too.
      for (const id of projectIds) db.prepare("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?, ?, 'Stats project', ?, ?)").run(id, ids[2], timestamp, timestamp);
      const expected = { totalUsers: baseline.totalUsers + 3, administrators: baseline.administrators + 1,
        projectCreators: baseline.projectCreators + 2, totalProjects: baseline.totalProjects + 2, projectOwners: baseline.projectOwners + 1 };
      for (const query of ["", `?q=stats-writer-${suffix}`, "?q=nonexistent-statistics-user&page=99"]) {
        const result = await app.inject({ method: "GET", url: `/api/admin/users${query}`, headers: { cookie } });
        expect(result.statusCode).toBe(200);
        expect(result.json().summary).toEqual(expected);
      }
      db.prepare("UPDATE users SET can_create_projects = 0 WHERE id = ?").run(ids[1]);
      const refreshed = await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie } });
      expect(refreshed.json().summary.projectCreators).toBe(expected.projectCreators - 1);
      db.prepare("DELETE FROM projects WHERE id = ?").run(projectIds[0]);
      const afterDelete = (await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie } })).json().summary;
      expect(afterDelete.totalProjects).toBe(expected.totalProjects - 1);
      expect(afterDelete.projectOwners).toBe(expected.projectOwners);
      db.prepare("DELETE FROM projects WHERE id = ?").run(projectIds[1]);
      expect((await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie } })).json().summary.projectOwners).toBe(baseline.projectOwners);
    } finally {
      for (const id of projectIds) db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      for (const id of ids) db.prepare("DELETE FROM users WHERE id = ?").run(id);
    }
  });

  it("keeps the app shell fresh and caches fingerprinted browser runtimes", async () => {
    const shell = await app.inject({ method: "GET", url: "/" });
    expect(shell.statusCode).toBe(200);
    expect(shell.headers["cache-control"]).toBe("no-store");

    const asset = await app.inject({ method: "GET", url: "/assets/app-deadbeef.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("protects the signed-in administrator even when another administrator exists", async () => {
    const admin = db.prepare("SELECT id, password_hash FROM users WHERE username = 'admin'").get() as { id: string; password_hash: string };
    const otherId = randomUUID();
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'admin', ?)")
      .run(otherId, "other-protected-admin", "Other admin", admin.password_hash, new Date().toISOString());
    try {
      for (const payload of [{ disabled: true }, { role: "user" }]) {
        const result = await app.inject({ method: "PATCH", url: `/api/admin/users/${admin.id}`, headers: { cookie }, payload });
        expect(result.statusCode).toBe(400);
        expect(result.json()).toMatchObject({ code: "SELF_RESTRICT_FORBIDDEN" });
      }
      expect((await app.inject({ method: "DELETE", url: `/api/admin/users/${admin.id}`, headers: { cookie } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PATCH", url: `/api/admin/users/${otherId}`, headers: { cookie }, payload: { role: "user" } })).statusCode).toBe(200);
      expect(db.prepare("SELECT role, disabled FROM users WHERE id = ?").get(admin.id)).toEqual({ role: "admin", disabled: 0 });
    } finally {
      db.prepare("DELETE FROM users WHERE id = ?").run(otherId);
    }
  });

  it("revokes cookies when an account is disabled, including after re-enabling it", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "disable-cookie-user", displayName: "Disable Cookie User", password: "reader-password" }
    });
    expect(created.statusCode).toBe(201);
    const login = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login",
      payload: { username: "disable-cookie-user", password: "reader-password" }
    });
    expect(login.statusCode).toBe(200);
    const oldCookie = sessionCookie(login.headers);
    const userId = created.json().user.id as string;
    expect((await app.inject({
      method: "PATCH", url: `/api/admin/users/${userId}`, headers: { cookie }, payload: { disabled: true }
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "PATCH", url: `/api/admin/users/${userId}`, headers: { cookie }, payload: { disabled: false }
    })).statusCode).toBe(200);
    const stale = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: oldCookie } });
    expect(stale.statusCode).toBe(401);
    expect(stale.json()).toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("exposes the optional Harper CLI status only to project members, including readers", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Harper status" } });
    const projectId = created.json().project.id as string;
    const url = `/api/projects/${projectId}/spellcheck/status`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const status = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ available: hostHarperAvailable });
    expect(status.headers["cache-control"]).toBe("no-store");

    const reader = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "harper-status-reader", displayName: "Reader", password: "reader-password" }
    });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "harper-status-reader", password: "reader-password" } });
    const readerCookie = sessionCookie(login.headers);
    expect((await app.inject({ method: "GET", url, headers: { cookie: readerCookie } })).statusCode).toBe(404);
    const shared = await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${reader.json().user.id}`, headers: { cookie }, payload: { permission: "read" }
    });
    expect(shared.statusCode).toBe(200);
    const readerStatus = await app.inject({ method: "GET", url, headers: { cookie: readerCookie } });
    expect(readerStatus.statusCode).toBe(200);
    expect(readerStatus.json()).toEqual(status.json());
  });

  hostHarperIt("runs authenticated spellcheck through the optional host service", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Server spellcheck" } });
    const response = await app.inject({
      method: "POST", url: `/api/projects/${created.json().project.id}/spellcheck`, headers: { cookie },
      payload: { path: "main.tex", source: "This wrng source is checked by Harper.", clientId: randomUUID(), sequence: 1 }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().lints).toEqual(expect.arrayContaining([expect.objectContaining({ problem: "wrng" })]));
  });

  hostChktexIt("runs ChkTeX only after the project setting is enabled", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Server ChkTeX" } });
    const projectId = created.json().project.id as string;
    const disabled = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/chktex`, headers: { cookie },
      payload: { path: "main.tex", source: "\\documentclass{article}\n", clientId: randomUUID(), sequence: 1 }
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toEqual({ issues: [], disabled: true });
    const enabled = await app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { chktexEnabled: true } });
    expect(enabled.statusCode).toBe(200);
    const checked = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/chktex`, headers: { cookie },
      payload: { path: "main.tex", source: "\\documentclass{article}\n\\begin{document}\nSome text -- with two hyphens.\n\\begin{itemize}\n\\item First item $x^10$\n\\end{itemize}\n\\end{document}\n", clientId: randomUUID(), sequence: 1 }
    });
    expect(checked.statusCode).toBe(200);
    expect(checked.json().issues).toEqual(expect.arrayContaining([expect.objectContaining({ number: 8, line: 3 })]));
    expect(checked.json().issues).toEqual(expect.arrayContaining([expect.objectContaining({ number: 25, line: 5 })]));
  });

  it("always skips writing checks for BibTeX files", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Bibliography writing checks" } });
    const response = await app.inject({
      method: "POST", url: `/api/projects/${created.json().project.id}/spellcheck`, headers: { cookie },
      payload: { path: "references.BIB", source: "author = {Mispeled}", clientId: randomUUID(), sequence: 1 }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ lints: [] });
  });

  it.each(["spellcheck", "chktex"] as const)("requires current client identifiers for %s and tells old pages to reload", async (endpoint) => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Writing check request identifiers" } });
    const url = `/api/projects/${created.json().project.id}/${endpoint}`;
    // Unsupported bibliography content never starts a host checker. The
    // request contract is still enforced, even when ChkTeX is disabled.
    const source = { path: "references.bib", source: "author = {Mispeled}" };
    for (const identifiers of [{}, { clientId: randomUUID() }, { sequence: 1 }]) {
      const response = await app.inject({ method: "POST", url, headers: { cookie }, payload: { ...source, ...identifiers } });
      expect(response.statusCode, JSON.stringify(identifiers)).toBe(409);
      expect(response.json()).toMatchObject({ code: "CLIENT_UPDATE_REQUIRED", error: expect.stringMatching(/reload/i) });
    }
    const current = await app.inject({
      method: "POST", url, headers: { cookie }, payload: { ...source, clientId: randomUUID(), sequence: 1 }
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toEqual(endpoint === "spellcheck" ? { lints: [] } : { issues: [], disabled: true });
  });

  it.each(["spellcheck", "chktex"] as const)("rejects malformed %s identifiers rather than creating a fallback session lane", async (endpoint) => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Invalid writing check identifiers" } });
    const url = `/api/projects/${created.json().project.id}/${endpoint}`;
    const valid = { path: "references.bib", source: "author = {Mispeled}", clientId: randomUUID(), sequence: 1 };
    for (const invalid of [
      { clientId: null }, { clientId: "invalid" }, { clientId: 12 },
      { sequence: null }, { sequence: "1" }, { sequence: 0 }, { sequence: -1 }, { sequence: 1.5 }, { sequence: Number.MAX_SAFE_INTEGER + 1 }
    ]) {
      const response = await app.inject({ method: "POST", url, headers: { cookie }, payload: { ...valid, ...invalid } });
      expect(response.statusCode, JSON.stringify(invalid)).toBe(400);
      expect(response.json()).toMatchObject({ code: endpoint === "spellcheck" ? "SPELLCHECK_SOURCE_INVALID" : "CHK_TEX_SOURCE_INVALID" });
    }
  });

  it("uses one collaboration size limit for the API and editable text files", async () => {
    const publicConfig = await app.inject({ method: "GET", url: "/api/config" });
    expect(publicConfig.json()).toMatchObject({ maxUploadSizeMB: 50, maxCollaborativeFileSizeMB: 5 });
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Large source" } });
    const tooLarge = "x".repeat(5 * 1024 * 1024 + 1);
    const response = await app.inject({
      method: "PUT", url: `/api/projects/${created.json().project.id}/file`, headers: { cookie },
      payload: { path: "large.tex", content: tooLarge }
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: "FILE_TOO_LARGE" });
  });

  it("opens generic UTF-8 text but keeps binary and oversized files out of the editor API", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Generic text sources" } });
    const id = created.json().project.id as string;
    const source = sourceRoot(config, id);
    const content = "# 配置\ntitle: 文本编辑\n";
    for (const file of ["config.yaml", "settings.json", "script.sh", "LICENSE", "custom.unusual"]) fs.writeFileSync(path.join(source, file), content);
    fs.writeFileSync(path.join(source, "binary.unknown"), Buffer.from([0, 1, 255, 254]));
    fs.writeFileSync(path.join(source, "pretend.txt"), Buffer.concat([Buffer.from("x".repeat(9000)), Buffer.from([0])]));
    fs.writeFileSync(path.join(source, "large.txt"), "x".repeat(5 * 1024 * 1024 + 1));
    for (const [file, status] of [["large.txt", 413], ["pretend.txt", 400], ["binary.unknown", 400]] as const) {
      const response = await app.inject({ method: "POST", url: `/api/projects/${id}/comments`, headers: { cookie },
        payload: { path: file, startOffset: 0, endOffset: 1, content: "test" } });
      expect(response.statusCode).toBe(status);
    }
    const listed = await app.inject({ method: "GET", url: `/api/projects/${id}/files`, headers: { cookie } });
    expect(listed.json().files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "config.yaml", size: Buffer.byteLength(content) }),
      expect.objectContaining({ path: "LICENSE", size: Buffer.byteLength(content) }),
      expect.objectContaining({ path: "binary.unknown", size: 4 }),
      expect.objectContaining({ path: "pretend.txt", size: 9001 })
    ]));
    expect(listed.json().files.every((file: Record<string, unknown>) => !Object.hasOwn(file, "textContent"))).toBe(true);
    const validated = await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=config.yaml&validate=1`, headers: { cookie } });
    expect(validated.statusCode).toBe(200);
    expect(validated.json()).toEqual({ path: "config.yaml" });
    const fetched = await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=config.yaml`, headers: { cookie } });
    expect(fetched.json().content).toBe(content);
    const changed = await app.inject({ method: "PUT", url: `/api/projects/${id}/file`, headers: { cookie }, payload: { path: "config.yaml", content: "title: changed\n" } });
    expect(changed.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(source, "config.yaml"), "utf8")).toBe("title: changed\n");
    for (const file of ["binary.unknown", "pretend.txt", "custom.unusual"]) {
      expect((await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=${file}`, headers: { cookie } })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=${file}&validate=1`, headers: { cookie } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: `/api/projects/${id}/file`, headers: { cookie }, payload: { path: file, content: "do not overwrite" } })).statusCode).toBe(400);
    }
    expect(fs.readFileSync(path.join(source, "binary.unknown"))).toEqual(Buffer.from([0, 1, 255, 254]));
    const download = await app.inject({ method: "GET", url: `/api/projects/${id}/file/raw?path=binary.unknown&download=1`, headers: { cookie } });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toContain("attachment");
    expect(download.rawPayload).toEqual(Buffer.from([0, 1, 255, 254]));
    expect((await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=large.txt`, headers: { cookie } })).statusCode).toBe(413);
    expect((await app.inject({ method: "GET", url: `/api/projects/${id}/file?path=large.txt&validate=1`, headers: { cookie } })).statusCode).toBe(413);
  });

  it("saves only changed project settings and rejects stale values from another session", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Settings draft" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().project.id as string;
    const url = `/api/projects/${id}`;
    const renamed = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { name: "Settings final", expectedSettings: { name: "Settings draft" } }
    });
    expect(renamed.statusCode).toBe(200);
    const unrelated = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { chktexEnabled: true, expectedSettings: { chktexEnabled: false } }
    });
    expect(unrelated.json().project).toMatchObject({ name: "Settings final", chktexEnabled: true, texFmtConfig: "wrap = false" });
    const formatted = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { texFmtConfig: "wrap = true\nwraplen = 88", expectedSettings: { texFmtConfig: "wrap = false" } }
    });
    expect(formatted.statusCode).toBe(200);
    expect(formatted.json().project).toMatchObject({ texFmtConfig: "wrap = true\nwraplen = 88" });
    const staleFmt = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { texFmtConfig: "", expectedSettings: { texFmtConfig: "wrap = false" } }
    });
    expect(staleFmt.statusCode).toBe(409);
    const oversizedFmt = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { texFmtConfig: "a".repeat(16 * 1024 + 1) }
    });
    expect(oversizedFmt.statusCode).toBe(400);
    const duplicated = await app.inject({ method: "POST", url: `${url}/duplicate`, headers: { cookie }, payload: { name: "Settings copy" } });
    expect(duplicated.statusCode).toBe(201);
    expect(duplicated.json().project).toMatchObject({ chktexEnabled: true, texFmtConfig: "wrap = true\nwraplen = 88" });
    const stale = await app.inject({
      method: "PATCH", url, headers: { cookie },
      payload: { name: "Outdated title", expectedSettings: { name: "Settings draft" } }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "PROJECT_SETTINGS_CONFLICT" });
    const current = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(current.json().project).toMatchObject({ name: "Settings final", chktexEnabled: true, texFmtConfig: "wrap = true\nwraplen = 88" });
  });

  it("resolves label and named-link clicks against their distinct definitions", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Reference targets" } });
    expect(created.statusCode).toBe(201);
    const base = `/api/projects/${created.json().project.id}`;
    for (const [path, content] of [
      ["main.tex", String.raw`\hypertarget{a,b}{Anchor}
\input{figure.tikz}\ref{a,b}\hyperlink{a,b}{Jump}`],
      ["figure.tikz", String.raw`\label{a,b}`]
    ]) {
      const saved = await app.inject({ method: "PUT", url: `${base}/file`, headers: { cookie }, payload: { path, content } });
      expect(saved.statusCode).toBe(200);
    }
    const locate = (kind: string) => app.inject({ method: "GET", url: `${base}/references/resolve?kind=${kind}&key=a%2Cb&path=main.tex`, headers: { cookie } });
    const label = await locate("label");
    expect(label.statusCode).toBe(200);
    expect(label.json().target).toMatchObject({ path: "figure.tikz", source: "label", line: 1 });
    const barrier = vi.spyOn(CollaborationService.prototype, "beginSnapshotBarrier");
    const anchor = await locate("hypertarget");
    expect(barrier).not.toHaveBeenCalled();
    barrier.mockRestore();
    expect(anchor.statusCode).toBe(200);
    expect(anchor.json().target).toMatchObject({ path: "main.tex", source: "hypertarget", line: 1 });
  });

  it("creates, edits, compiles and comments on a project", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Paper" } });
    expect(created.statusCode).toBe(201);
    const project = created.json().project;
    expect(project).toMatchObject({ ownerUsername: "admin", ownerDisplayName: "Administrator", lastModifiedUsername: "admin", chktexEnabled: false });
    expect(new Date(project.createdAt).toISOString()).toBe(project.createdAt);

    const source = String.raw`\documentclass{article}
\begin{document}
\section{Hello}
It works.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
`;
    const saved = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: source } });
    expect(saved.statusCode).toBe(200);
    const savedRc = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: ".latexmkrc", content: "$silent = 1;\n" } });
    expect(savedRc.statusCode).toBe(200);
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "paper.sty", content: String.raw`\ProvidesPackage{paper}
\newcommand{\reviewnote}[1]{\textbf{#1}}
\NewDocumentCommand{\reviewpair}{m o}{#1 #2}
\def\macroPair#1#2{#1#2}
\newenvironment{reviewblock}{\begin{quote}}{\end{quote}}
\DeclareMathOperator{\argmax}{arg\,max}
` }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "refs.bib", content: "@article{smith2025, author={Smith}, title={A Test}, year={2025}, journal={Testing}}\n" }
    });
    const citationTarget = await app.inject({
      method: "GET",
      url: `/api/projects/${project.id}/references/resolve?kind=citation&key=smith2025&path=main.tex`,
      headers: { cookie }
    });
    expect(citationTarget.statusCode).toBe(200);
    expect(citationTarget.json()).toMatchObject({
      target: { path: "refs.bib", line: 1, column: 1, kind: "citation", source: "bibtex", revision: expect.any(String) }
    });
    const completionIndex = await app.inject({ method: "GET", url: `/api/projects/${project.id}/completions`, headers: { cookie } });
    expect(completionIndex.statusCode).toBe(200);
    expect(completionIndex.json().index.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "\\noindent", source: "LaTeX" }),
      expect.objectContaining({ label: "\\reviewnote", source: "paper.sty", apply: "\\reviewnote{${1}}" }),
      expect.objectContaining({ label: "\\reviewpair", source: "paper.sty", apply: "\\reviewpair{${1}}[${2}]" }),
      expect.objectContaining({ label: "\\macroPair", source: "paper.sty", apply: "\\macroPair{${1}}{${2}}" }),
      expect.objectContaining({ label: "\\argmax", source: "paper.sty" })
    ]));
    expect(completionIndex.json().index.environments).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "reviewblock", source: "paper.sty" }),
      expect.objectContaining({ label: "itemize", source: "LaTeX" })
    ]));
    expect(completionIndex.json().index.citations).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "smith2025", source: "refs.bib" })
    ]));
    expect(completionIndex.json().index.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "paper.sty", source: "Project" }),
      expect.objectContaining({ label: "refs.bib", source: "Project" })
    ]));
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "appendix.tex", content: String.raw`\documentclass{article}
\bibliography{appendix-refs}` }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "appendix-refs.bib", content: "@article{appendix2026, title={Appendix only}}\n" }
    });
    const alternateCompletions = await app.inject({ method: "GET", url: `/api/projects/${project.id}/completions?mainFile=appendix.tex`, headers: { cookie } });
    expect(alternateCompletions.statusCode).toBe(200);
    expect(alternateCompletions.json().index.citations).toEqual([
      expect.objectContaining({ label: "appendix2026", source: "appendix-refs.bib" })
    ]);
    const configured = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie }, payload: { engine: "pdflatex", latexmkrc: ".latexmkrc" } });
    expect(configured.statusCode).toBe(200);
    expect(configured.json().project.latexmkrc).toBe(".latexmkrc");
    const emptyDictionary = await app.inject({ method: "GET", url: `/api/projects/${project.id}/dictionary`, headers: { cookie } });
    expect(emptyDictionary.statusCode).toBe(200);
    expect(emptyDictionary.json()).toEqual({ words: [] });
    const addedDictionaryWord = await app.inject({ method: "POST", url: `/api/projects/${project.id}/dictionary`, headers: { cookie }, payload: { word: "LaTeX" } });
    expect(addedDictionaryWord.statusCode).toBe(201);
    expect(addedDictionaryWord.json().words).toEqual(["LaTeX"]);
    const duplicateDictionaryWord = await app.inject({ method: "POST", url: `/api/projects/${project.id}/dictionary`, headers: { cookie }, payload: { word: "latex" } });
    expect(duplicateDictionaryWord.statusCode).toBe(201);
    expect(duplicateDictionaryWord.json().words).toEqual(["LaTeX"]);
    const removedDictionaryWord = await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/dictionary/${encodeURIComponent("LaTeX")}`, headers: { cookie } });
    expect(removedDictionaryWord.statusCode).toBe(200);
    expect(removedDictionaryWord.json()).toEqual({ words: [] });

    const helloOffset = source.indexOf("Hello");
    const comment = await app.inject({ method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie }, payload: {
      path: "main.tex", startOffset: helloOffset, endOffset: helloOffset + 5, content: "Check this heading",
      sourceHash: createHash("sha256").update(source, "utf8").digest("hex")
    } });
    expect(comment.statusCode).toBe(201);
    const commentId = comment.json().comment.id;
    expect(comment.json().comment).toMatchObject({ authorUsername: "admin", authorDisplayName: "Administrator", replies: [] });
    const reply = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${commentId}/replies`, headers: { cookie },
      payload: { content: "Reply in this thread" }
    });
    expect(reply.statusCode).toBe(201);
    expect(reply.json().reply).toMatchObject({
      authorUsername: "admin", authorDisplayName: "Administrator", content: "Reply in this thread"
    });
    const replyId = reply.json().reply.id;
    expect(new Date(reply.json().reply.createdAt).toISOString()).toBe(reply.json().reply.createdAt);
    const editedComment = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie },
      payload: { content: "Updated heading comment", expectedContent: "Check this heading" }
    });
    expect(editedComment.statusCode).toBe(200);
    const editedReply = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}/replies/${replyId}`, headers: { cookie },
      payload: { content: "Updated thread reply", expectedContent: "Reply in this thread" }
    });
    expect(editedReply.statusCode).toBe(200);
    expect(editedReply.json().reply).toMatchObject({ content: "Updated thread reply" });
    expect(new Date(editedReply.json().reply.editedAt).toISOString()).toBe(editedReply.json().reply.editedAt);
    for (const [suffix, original, saved, confirmed] of [
      ["", "Check this heading", "Updated heading comment", editedComment.json().change.comment],
      [`/replies/${replyId}`, "Reply in this thread", "Updated thread reply", editedReply.json().reply]
    ] as const) {
      const save = (payload: object) => app.inject({
        method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}${suffix}`, headers: { cookie }, payload
      });
      expect((await save({ content: "Another change" })).statusCode).toBe(400);
      const conflict = await save({ content: "Old tab's draft", expectedContent: original });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().code).toBe("COMMENT_CONTENT_CHANGED");
      const retry = await save({ content: saved, expectedContent: original });
      expect(retry.statusCode).toBe(200);
      expect(suffix ? retry.json().reply : retry.json().change.comment).toEqual(confirmed);
    }
    const shiftedSource = `% preface\n${source}`;
    const shifted = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: shiftedSource } });
    expect(shifted.statusCode).toBe(200);
    expect(shifted.json().comments[0]).toMatchObject({
      startOffset: helloOffset + 10, selectedText: "Hello", startLine: 4, orphaned: false,
      content: "Updated heading comment", replies: [{ content: "Updated thread reply", authorUsername: "admin" }]
    });
    expect(new Date(shifted.json().comments[0].editedAt).toISOString()).toBe(shifted.json().comments[0].editedAt);
    const resolved = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie }, payload: { resolved: true } });
    expect(resolved.statusCode).toBe(200);
    const withoutAnchor = shiftedSource.replace("Hello", "");
    const orphaned = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: withoutAnchor } });
    expect(orphaned.json().comments[0]).toMatchObject({ orphaned: true, selectedText: "Hello" });
    const restoredAnchor = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: shiftedSource } });
    expect(restoredAnchor.json().comments[0]).toMatchObject({ orphaned: false, selectedText: "Hello", startOffset: helloOffset + 10 });
    const partialEdit = shiftedSource.replace("Hello", "Hello new");
    const updatedAnchor = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: partialEdit } });
    // Insertion immediately after the range does not pull adjacent source
    // into the selected quote.
    expect(updatedAnchor.json().comments[0]).toMatchObject({ orphaned: false, selectedText: "Hello" });
    const insideEdit = partialEdit.replace("Hello", "HeXllo");
    const insideAnchor = await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: insideEdit } });
    expect(insideAnchor.json().comments[0]).toMatchObject({ orphaned: false, selectedText: "HeXllo", startOffset: helloOffset + 10, endOffset: helloOffset + 16 });

    const deletedReply = await app.inject({
      method: "DELETE", url: `/api/projects/${project.id}/comments/${commentId}/replies/${replyId}`, headers: { cookie }
    });
    expect(deletedReply.statusCode).toBe(200);
    const deletedComment = await app.inject({
      method: "DELETE", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie }
    });
    expect(deletedComment.statusCode).toBe(200);
    const commentsAfterDelete = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?path=main.tex`, headers: { cookie }
    });
    expect(commentsAfterDelete.json().comments).toEqual([]);

    const [compiled, duplicateCompile] = await Promise.all([
      app.inject({ method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie } }),
      app.inject({ method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie } })
    ]);
    expect(compiled.statusCode).toBe(200);
    expect(compiled.json().ok, compiled.json().log).toBe(true);
    expect(compiled.json().diagnostics).toMatchObject({ warnings: expect.any(Array), errors: [] });
    expect(compiled.headers["server-timing"]).toContain("latexmk;dur=");
    expect(compiled.json().timings).toMatchObject({
      snapshotMs: expect.any(Number), cacheSyncMs: expect.any(Number),
      latexmkMs: expect.any(Number), artifactCopyMs: expect.any(Number), requestMs: expect.any(Number)
    });
    expect(new Date(compiled.json().pdfCompiledAt).toISOString()).toBe(compiled.json().pdfCompiledAt);
    expect(duplicateCompile.json()).toMatchObject({ ok: true, runId: compiled.json().runId });
    expect((db.prepare("SELECT COUNT(*) AS count FROM compile_runs WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(1);
    const upToDateCompile = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie }
    });
    expect(upToDateCompile.statusCode).toBe(200);
    expect(upToDateCompile.json()).toMatchObject({ ok: true, skipped: true, runId: compiled.json().runId });
    expect((db.prepare("SELECT COUNT(*) AS count FROM compile_runs WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(1);

    // Modifying project tags touches updated_at, but does not invalidate the fast compile skip
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/tags`, headers: { cookie },
      payload: { name: "NewTag", color: "blue" }
    });
    const metadataChangedCompile = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie }
    });
    expect(metadataChangedCompile.statusCode).toBe(200);
    expect(metadataChangedCompile.json()).toMatchObject({ ok: true, skipped: true, runId: compiled.json().runId });
    expect((db.prepare("SELECT COUNT(*) AS count FROM compile_runs WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(1);

    const incrementalSource = `${withoutAnchor}\n% incremental compile\n`;
    const incrementalSave = await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "main.tex", content: incrementalSource }
    });
    expect(incrementalSave.statusCode).toBe(200);
    const incrementalCompile = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie }
    });
    expect(incrementalCompile.statusCode).toBe(200);
    expect(incrementalCompile.json().ok, incrementalCompile.json().log).toBe(true);
    expect(incrementalCompile.json().runId).not.toBe(compiled.json().runId);
    expect(incrementalCompile.headers["server-timing"]).toContain("cache;dur=");
    const cacheRoot = path.join(config.projectsDir, project.id, "output", ".texlite", "cache");
    expect(fs.readdirSync(cacheRoot)).toHaveLength(1);
    const targetRoot = path.join(config.projectsDir, project.id, "output", ".texlite", "targets");
    const manifestPath = path.join(targetRoot, fs.readdirSync(targetRoot)[0], "latest.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(manifest).toMatchObject({ runId: incrementalCompile.json().runId, version: 2, mainFile: "main.tex" });
    const latestCompile = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/compile/latest`, headers: { cookie }
    });
    expect(latestCompile.json()).toMatchObject({
      pdfUrl: expect.stringContaining(`/api/projects/${project.id}/pdf`),
      pdfCompiledAt: incrementalCompile.json().pdfCompiledAt,
      pdfSizeBytes: expect.any(Number),
      pdfLoadingMode: "full",
      latestRun: { diagnostics: { warnings: expect.any(Array), errors: expect.any(Array) } }
    });
    const artifactDirectory = path.join(config.projectsDir, project.id, "output", ".texlite", "runs", manifest.runId, "output");
    expect(fs.existsSync(path.join(artifactDirectory, manifest.pdf))).toBe(true);
    expect(fs.existsSync(path.join(artifactDirectory, manifest.synctex))).toBe(true);
    fs.writeFileSync(path.join(artifactDirectory, "main.bbl"), "\\begin{thebibliography}{1}\n\\end{thebibliography}\n");
    const artifacts = await app.inject({ method: "GET", url: `/api/projects/${project.id}/compile/artifacts`, headers: { cookie } });
    expect(artifacts.statusCode).toBe(200);
    expect(artifacts.json().artifacts).toContainEqual(expect.objectContaining({ path: "main.bbl", viewable: true }));
    const viewedArtifact = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/compile/artifacts?path=main.bbl`, headers: { cookie }
    });
    expect(viewedArtifact.json()).toMatchObject({ path: "main.bbl", content: expect.stringContaining("thebibliography") });
    const downloadedArtifact = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/compile/artifacts?path=main.bbl&download=1`, headers: { cookie }
    });
    expect(downloadedArtifact.statusCode).toBe(200);
    expect(downloadedArtifact.headers["content-disposition"]).toContain("attachment");
    const pdfLocation = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/sync/pdf?run=${manifest.runId}&path=main.tex&line=4&column=1`, headers: { cookie }
    });
    expect(pdfLocation.statusCode, pdfLocation.body).toBe(200);
    expect(pdfLocation.json()).toMatchObject({ page: 1 });
    const sourceLocation = await app.inject({
      method: "GET",
      url: `/api/projects/${project.id}/sync/source?run=${manifest.runId}&page=${pdfLocation.json().page}&x=${pdfLocation.json().x}&y=${pdfLocation.json().y}`,
      headers: { cookie }
    });
    expect(sourceLocation.statusCode, sourceLocation.body).toBe(200);
    expect(sourceLocation.json()).toMatchObject({ path: "main.tex", line: 4 });
    const pdf = await app.inject({ method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect(pdf.headers["content-disposition"]).toContain("Paper.pdf");
    expect(pdf.headers["cache-control"]).toBe("private, max-age=60, must-revalidate");
    expect(pdf.headers["accept-ranges"]).toBe("bytes");
    expect(pdf.headers.etag).toBeTruthy();

    // A retained PDF must remain available while a collaboration room is
    // still warming up. Any project queue would call waitForReady and fail
    // this request, making a cold restart unnecessarily slow.
    const originalWaitForReady = CollaborationService.prototype.waitForReady;
    CollaborationService.prototype.waitForReady = async () => {
      throw new Error("PDF serving must not wait for collaboration readiness");
    };
    try {
      const coldStartPdf = await app.inject({ method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie } });
      expect(coldStartPdf.statusCode).toBe(200);
    } finally {
      CollaborationService.prototype.waitForReady = originalWaitForReady;
    }
    const versionedPdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf?mainFile=main.tex&run=${manifest.runId}`, headers: { cookie }
    });
    expect(versionedPdf.statusCode).toBe(200);
    expect(versionedPdf.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    const open = fs.createReadStream;
    for (const range of [undefined, "bytes=0-7"]) {
      const race = vi.spyOn(fs, "createReadStream").mockImplementationOnce(() => open(path.join(root, "retired.pdf")));
      try {
        const missing = await app.inject({ method: "GET",
          url: "/api/projects/" + project.id + "/pdf?mainFile=main.tex&run=" + manifest.runId, headers: range ? { cookie, range } : { cookie } });
        expect(missing.statusCode).toBe(404);
        expect(missing.json().code).toBe("PDF_NOT_FOUND");
        expect(missing.headers["cache-control"]).toBe("no-store");
        expect(missing.headers["content-type"]).toContain("application/json");
        expect(missing.headers["content-range"]).toBeUndefined();
        expect(missing.headers.etag).toBeUndefined();
      } finally { race.mockRestore(); }
    }
    const rawSource = await app.inject({ method: "GET", url: `/api/projects/${project.id}/file/raw?path=main.tex`, headers: { cookie } });
    expect(rawSource.statusCode).toBe(200);
    expect(rawSource.headers["content-disposition"]).toContain("inline");
    expect(rawSource.headers["x-content-type-options"]).toBe("nosniff");
    expect(rawSource.headers["content-security-policy"]).toContain("sandbox");
    expect(rawSource.rawPayload.toString()).toContain("\\documentclass");

    // Inline SVG must be sandboxed to prevent same-origin XSS; raw PDF stays unsandboxed for iframe preview.
    fs.writeFileSync(path.join(sourceRoot(config, project.id), "evil.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>");
    fs.writeFileSync(path.join(sourceRoot(config, project.id), "figure.pdf"), "%PDF-1.4\n");
    const rawSvg = await app.inject({ method: "GET", url: `/api/projects/${project.id}/file/raw?path=evil.svg`, headers: { cookie } });
    expect(rawSvg.statusCode).toBe(200);
    expect(rawSvg.headers["content-type"]).toBe("image/svg+xml");
    expect(rawSvg.headers["x-content-type-options"]).toBe("nosniff");
    expect(rawSvg.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'");
    const rawPdf = await app.inject({ method: "GET", url: `/api/projects/${project.id}/file/raw?path=figure.pdf`, headers: { cookie } });
    expect(rawPdf.statusCode).toBe(200);
    expect(rawPdf.headers["content-type"]).toBe("application/pdf");
    expect(rawPdf.headers["x-content-type-options"]).toBe("nosniff");
    expect(rawPdf.headers["content-security-policy"]).toBeUndefined();
    const cachedPdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie, "if-none-match": pdf.headers.etag! }
    });
    expect(cachedPdf.statusCode).toBe(304);
    const partialPdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie, range: "bytes=0-7" }
    });
    expect(partialPdf.statusCode).toBe(206);
    expect(partialPdf.headers["content-range"]).toBe(`bytes 0-7/${pdf.rawPayload.length}`);
    expect(partialPdf.rawPayload).toEqual(pdf.rawPayload.subarray(0, 8));
    const upperUnitPdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie, range: "Bytes=0-7" }
    });
    expect(upperUnitPdf.statusCode).toBe(206);
    expect(upperUnitPdf.rawPayload).toEqual(pdf.rawPayload.subarray(0, 8));
    const unknownUnitPdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie, range: "items=0-1" }
    });
    expect(unknownUnitPdf.statusCode).toBe(200);
    expect(unknownUnitPdf.headers["content-range"]).toBeUndefined();
    expect(unknownUnitPdf.rawPayload).toEqual(pdf.rawPayload);
    const matchingIfRangePdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie, range: "bytes=0-7", "if-range": pdf.headers.etag! }
    });
    expect(matchingIfRangePdf.statusCode).toBe(206);
    expect(matchingIfRangePdf.rawPayload).toEqual(pdf.rawPayload.subarray(0, 8));
    const versionedDateIfRangePdf = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf?mainFile=main.tex&run=${manifest.runId}`,
      headers: { cookie, range: "bytes=0-7", "if-range": String(versionedPdf.headers["last-modified"]) }
    });
    expect(versionedDateIfRangePdf.statusCode).toBe(206);
    expect(versionedDateIfRangePdf.rawPayload).toEqual(pdf.rawPayload.subarray(0, 8));
    for (const badIfRange of ['"stale-etag"', `W/${pdf.headers.etag!}`, "Wed, 21 Oct 2015 07:28:00 GMT"]) {
      const fullFallback = await app.inject({
        method: "GET", url: `/api/projects/${project.id}/pdf`,
        headers: { cookie, range: "bytes=0-7", "if-range": badIfRange }
      });
      expect(fullFallback.statusCode).toBe(200);
      expect(fullFallback.headers["content-range"]).toBeUndefined();
      expect(fullFallback.rawPayload).toEqual(pdf.rawPayload);
    }
    const mismatchedUnsatisfiable = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/pdf`,
      headers: { cookie, range: "bytes=900000-900010", "if-range": '"stale-etag"' }
    });
    expect(mismatchedUnsatisfiable.statusCode).toBe(200);
    expect(mismatchedUnsatisfiable.rawPayload).toEqual(pdf.rawPayload);
    const downloadedPdf = await app.inject({ method: "GET", url: `/api/projects/${project.id}/pdf?download=1`, headers: { cookie } });
    expect(downloadedPdf.statusCode).toBe(200);
    expect(downloadedPdf.headers["cache-control"]).toBe("private, no-store");
    expect(downloadedPdf.headers["content-disposition"]).toMatch(/^attachment;.*Paper-\d{4}-\d{2}-\d{2}-\d{6}\.pdf/);
    const cleanCache = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/compile/clean`, headers: { cookie },
      payload: { mainFile: "main.tex", mode: "cache" }
    });
    expect(cleanCache.statusCode).toBe(200);
    expect(cleanCache.json()).toMatchObject({ ok: true, mode: "cache", retainedPdf: true });
    const afterCacheClean = await app.inject({ method: "GET", url: `/api/projects/${project.id}/compile/latest?mainFile=main.tex`, headers: { cookie } });
    expect(afterCacheClean.json()).toMatchObject({ hasPdf: true, latestRun: { status: "succeeded" } });
    const cleanArtifacts = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/compile/clean`, headers: { cookie },
      payload: { mainFile: "main.tex", mode: "artifacts" }
    });
    expect(cleanArtifacts.statusCode).toBe(200);
    expect(cleanArtifacts.json()).toMatchObject({ ok: true, mode: "artifacts", retainedPdf: false });
    const afterArtifactClean = await app.inject({ method: "GET", url: `/api/projects/${project.id}/compile/latest?mainFile=main.tex`, headers: { cookie } });
    expect(afterArtifactClean.json()).toMatchObject({ hasPdf: false, latestRun: null });
    expect((await app.inject({ method: "GET", url: `/api/projects/${project.id}/pdf`, headers: { cookie } })).statusCode).toBe(404);
  }, 40_000);

  it("uses the displayed PDF run for both SyncTeX directions after a newer PDF is published", async () => {
    const headers = { cookie };
    const { project } = (await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "SyncTeX versions" } })).json();
    const url = `/api/projects/${project.id}`;
    const compile = async (location: number) => {
      const content = `\\documentclass{article}\n\\begin{document}\n% synctex-test-location: ${location}\nText.\n\\end{document}\n`;
      expect((await app.inject({ method: "PUT", url: url + "/file", headers, payload: { path: "main.tex", content } })).statusCode).toBe(200);
      const response = await app.inject({ method: "POST", url: url + "/compile", headers });
      expect(response.json()).toMatchObject({ ok: true, stale: false });
      return response.json().runId as string;
    };
    const first = await compile(2);
    const second = await compile(6);
    expect(second).not.toBe(first);
    const forward = (run: string) => app.inject({ method: "GET", headers, url: `${url}/sync/pdf?run=${run}&path=main.tex&line=4&column=1` });
    const reverse = (run: string) => app.inject({ method: "GET", headers, url: `${url}/sync/source?run=${run}&page=1&x=42&y=84` });
    for (const [run, location] of [[first, 2], [second, 6]] as const) {
      const view = await forward(run);
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json().page).toBe(location);
      const edit = await reverse(run);
      expect(edit.statusCode, edit.body).toBe(200);
      expect(edit.json()).toMatchObject({ path: "main.tex", line: location });
    }
    const firstOutput = path.join(outputRoot(config, project.id), ".texlite", "runs", first, "output");
    fs.unlinkSync(path.join(firstOutput, "../source/main.tex"));
    expect((await reverse(first)).json().code).toBe("SOURCE_FILE_NOT_FOUND");
    expect((await reverse(second)).json().line).toBe(6);
    fs.unlinkSync(path.join(firstOutput, "main.synctex.gz"));
    for (const response of [await forward(first), await reverse(first)]) {
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe("SYNCTEX_NOT_AVAILABLE");
    }
    expect((await forward(second)).json().page).toBe(6);
    expect((await app.inject({ method: "GET", headers, url: `${url}/sync/source?page=1&x=42&y=84` })).statusCode).toBe(400);
    // Simulate retirement of the bundle, then ensure the next compile request
    // drops its authorization row rather than accumulating run history.
    fs.unlinkSync(path.join(firstOutput, "main.pdf"));
    expect((await app.inject({ method: "POST", url: url + "/compile", headers })).json()).toMatchObject({ skipped: true, runId: second });
    expect(db.prepare("SELECT id FROM compile_runs WHERE project_id = ?").all(project.id)).toEqual([{ id: second }]);
  });

  it("reports a stale successful compile to the requesting client and its collaborators", async () => {
    const headers = { cookie };
    const { project } = (await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "Stale compile" } })).json();
    const originalSignal = CollaborationService.prototype.signalCompileState;
    const originalPending = CollaborationService.prototype.hasPendingChanges;
    let editedDuringRun = false;
    const signal = vi.spyOn(CollaborationService.prototype, "signalCompileState").mockImplementation(function (this: CollaborationService, id, state) {
      if (id === project.id && state.status === "running") editedDuringRun = true;
      originalSignal.call(this, id, state);
    });
    const pending = vi.spyOn(CollaborationService.prototype, "hasPendingChanges").mockImplementation(function (this: CollaborationService, id) {
      return (id === project.id && editedDuringRun) || originalPending.call(this, id);
    });
    try {
      const response = await app.inject({ method: "POST", url: `/api/projects/${project.id}/compile`, headers });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, stale: true });
      expect(signal).toHaveBeenCalledWith(project.id, expect.objectContaining({
        status: "succeeded", runId: response.json().runId, stale: true
      }));
    } finally { pending.mockRestore(); signal.mockRestore(); }
  });

  it("keeps a saved unavailable engine but rejects using or selecting it", async () => {
    const headers = { cookie };
    const created = await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "Unavailable engine fixture" } });
    expect(created.statusCode).toBe(201);
    const url = "/api/projects/" + created.json().project.id;
    const patch = (payload: Record<string, string>) => app.inject({ method: "PATCH", url, headers, payload });
    expect((await patch({ engine: "lualatex" })).json().project.engine).toBe("lualatex");
    const original = config.allowedEngines;
    config.allowedEngines = ["pdflatex"];
    try {
      const site = await app.inject({ method: "GET", url: "/api/config" });
      expect(site.json().allowedEngines).toEqual(["pdflatex"]);
      const compile = await app.inject({ method: "POST", url: url + "/compile", headers });
      expect(compile.statusCode).toBe(422);
      expect(compile.json()).toMatchObject({ code: "LATEX_ENGINE_UNAVAILABLE", engine: "lualatex" });
      const override = await app.inject({ method: "POST", url: url + "/compile", headers, payload: { engine: "xelatex" } });
      expect(override.statusCode).toBe(422);
      expect(override.json()).toMatchObject({ code: "LATEX_ENGINE_UNAVAILABLE", engine: "xelatex" });
      const rejected = await patch({ engine: "xelatex" });
      expect(rejected.statusCode).toBe(422);
      expect(rejected.json()).toMatchObject({ code: "LATEX_ENGINE_UNAVAILABLE", engine: "xelatex" });
      expect((await patch({ name: "Rename without changing engine" })).json().project.engine).toBe("lualatex");
      expect((await patch({ engine: "pdflatex" })).json().project.engine).toBe("pdflatex");
    } finally {
      config.allowedEngines = original;
    }
  });

  it("compiles only the currently selected LaTeX root document", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Multiple roots" }
    });
    const projectId = created.json().project.id as string;
    const standalone = String.raw`\documentclass{article}
\begin{document}
Standalone document.
\input{chapter}
\end{document}
`;
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "standalone.tex", content: standalone }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "chapter.tex", content: "\\section{A chapter}\n" }
    });

    const compiled = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie },
      payload: { mainFile: "standalone.tex" }
    });
    expect(compiled.statusCode).toBe(200);
    expect(compiled.json()).toMatchObject({ ok: true, mainFile: "standalone.tex" });
    expect(compiled.json().pdfUrl).toContain("mainFile=standalone.tex");
    expect(db.prepare("SELECT main_file FROM compile_runs WHERE project_id = ?").all(projectId))
      .toEqual([{ main_file: "standalone.tex" }]);

    const includedLocation = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/sync/pdf?mainFile=standalone.tex&run=${compiled.json().runId}&path=chapter.tex&line=1&column=1`,
      headers: { cookie }
    });
    expect(includedLocation.statusCode, includedLocation.body).toBe(200);
    expect(includedLocation.json()).toMatchObject({ page: 1 });

    const [defaultLatest, standaloneLatest, project] = await Promise.all([
      app.inject({ method: "GET", url: `/api/projects/${projectId}/compile/latest?mainFile=main.tex`, headers: { cookie } }),
      app.inject({ method: "GET", url: `/api/projects/${projectId}/compile/latest?mainFile=standalone.tex`, headers: { cookie } }),
      app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } })
    ]);
    expect(defaultLatest.json()).toMatchObject({ mainFile: "main.tex", latestRun: null, hasPdf: false });
    expect(standaloneLatest.json()).toMatchObject({ mainFile: "standalone.tex", hasPdf: true, latestRun: { status: "succeeded" } });
    expect(project.json().project.mainFile).toBe("main.tex");

    const invalid = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie },
      payload: { mainFile: "chapter.tex" }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: "MAIN_DOCUMENT_INVALID" });
  }, 30_000);

  it("does not capture or compile when the combined reservation cannot flush collaborative source", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Failed snapshot flush" }
    });
    const projectId = created.json().project.id as string;
    const flush = vi.spyOn(CollaborationService.prototype, "flushProject").mockReturnValueOnce({
      revision: 1, persistedAt: new Date().toISOString(), ok: false, failedPaths: ["main.tex"]
    });
    const barrier = vi.spyOn(CollaborationService.prototype, "beginSnapshotBarrier");
    try {
      const response = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: false, pdfUrl: null });
      expect(flush).toHaveBeenCalledWith(projectId);
      expect(barrier).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(config.projectsDir, projectId, "output", ".texlite", "runs"))).toBe(false);
    } finally {
      barrier.mockRestore();
      flush.mockRestore();
    }
  });

  it("returns a retryable response when a stable compile snapshot cannot be obtained", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Busy snapshot" }
    });
    const projectId = created.json().project.id as string;
    const stable = vi.spyOn(CollaborationService.prototype, "isStable").mockReturnValue(false);
    const serialized = vi.spyOn(ProjectMutationCoordinator.prototype, "runSerialized");
    try {
      const response = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie }
      });
      expect(response.statusCode).toBe(409);
      expect(response.headers["retry-after"]).toBe("1");
      expect(response.json()).toMatchObject({ code: "COMPILE_SNAPSHOT_BUSY", retryable: true });
      expect((db.prepare("SELECT COUNT(*) AS count FROM compile_runs WHERE project_id = ?").get(projectId) as { count: number }).count).toBe(0);
      // One reservation covers validation/flush and every capture attempt;
      // the only other reservation performs final orphan cleanup.
      expect(serialized.mock.calls.filter(([id]) => id === projectId)).toHaveLength(2);
      expect(serialized.mock.calls[0][2]?.flush).not.toBe(false);
    } finally {
      serialized.mockRestore();
      stable.mockRestore();
    }
  });

  it("rejects a source comment whose selected revision is no longer current", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Comment revision" } });
    const projectId = created.json().project.id as string;
    const original = "First sentence.\nSecond sentence.\n";
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: original }
    })).statusCode).toBe(200);
    const staleHash = createHash("sha256").update(original, "utf8").digest("hex");
    const changed = `Preface.\n${original}`;
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: changed }
    })).statusCode).toBe(200);

    const response = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: {
        path: "main.tex", startOffset: 0, endOffset: 5, content: "This must not attach to the new preface.", sourceHash: staleHash
      }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "COMMENT_SOURCE_CHANGED" });
    const comments = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie } });
    expect(comments.json()).toEqual({ comments: [], summary: { totalCount: 0, unresolvedCount: 0, filePaths: [] } });
  });

  it("uses the immutable final TeX log for completed, reopened, and skipped compiles", async () => {
    const originalLatexmk = config.latexmk;
    const compiler = path.join(root, "multi-pass-latexmk.mjs");
    const transcript = [
      "Run number 1 of rule 'pdflatex'", "Running 'pdflatex main.tex'",
      "LaTeX Warning: Citation 'resolved' undefined on input line 6.",
      "Run number 1 of rule 'bibtex output/main'", "Running 'bibtex main.aux'",
      "Latexmk: All targets (main.pdf) are up-to-date"
    ].join("\n");
    fs.writeFileSync(compiler, [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      'import path from "node:path";',
      'if (fs.readFileSync("main.tex", "utf8").includes("% fail this compile")) {',
      '  fs.writeSync(2, "main.tex:7: LaTeX Error: Failed fixture.\\n");',
      '  process.exit(1);',
      '}',
      'const output = process.argv.find(arg => arg.startsWith("-outdir=")).slice(8);',
      'fs.writeFileSync(path.join(output, "main.pdf"), "%PDF-fixture");',
      'fs.writeFileSync(path.join(output, "main.log"), "This is pdfTeX, Version 3.141592653\\nPackage test Warning: Persistent warning.\\n");',
      // Write the fixture's bytes directly to the inherited pipe. Node's
      // console can swallow socket-write failures in restricted runners.
      "fs.writeSync(1, " + JSON.stringify(transcript + "\n") + ");"
    ].join("\n"), { mode: 0o700 });
    config.latexmk = compiler;
    try {
      const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Final compiler warnings" } });
      const url = "/api/projects/" + created.json().project.id + "/compile";
      const compiled = await app.inject({ method: "POST", url, headers: { cookie } });
      expect(compiled.json()).toMatchObject({ ok: true, pdfEngine: "pdflatex", log: expect.stringContaining("Citation 'resolved'"),
        diagnostics: { warnings: [{ message: "Persistent warning." }], errors: [] } });
      const latest = await app.inject({ method: "GET", url: url + "/latest", headers: { cookie } });
      expect(latest.json().latestRun).toMatchObject({ id: compiled.json().runId, log: compiled.json().log, diagnostics: compiled.json().diagnostics });
      const skipped = await app.inject({ method: "POST", url, headers: { cookie } });
      expect(skipped.json()).toMatchObject({ ok: true, skipped: true, pdfEngine: "pdflatex", log: compiled.json().log, diagnostics: compiled.json().diagnostics });

      const updated = await app.inject({ method: "PUT", url: url.replace(/compile$/, "file"), headers: { cookie },
        payload: { path: "main.tex", content: "\\documentclass{article}\n% fail this compile\n\\begin{document}\nHi\n\\end{document}" } });
      expect(updated.statusCode).toBe(200);
      const failed = await app.inject({ method: "POST", url, headers: { cookie } });
      expect(failed.json()).toMatchObject({ ok: false, pdfUrl: null, pdfEngine: null,
        diagnostics: { warnings: [], errors: [{ message: "Failed fixture." }] } });
      const reopened = await app.inject({ method: "GET", url: url + "/latest", headers: { cookie } });
      expect(reopened.json()).toMatchObject({ pdfUrl: compiled.json().pdfUrl, pdfEngine: "pdflatex",
        latestRun: { id: failed.json().runId, diagnostics: failed.json().diagnostics } });
    } finally {
      config.latexmk = originalLatexmk;
    }
  });

  it("allows an editor to cancel an active compilation without publishing output", async () => {
    const originalLatexmk = config.latexmk;
    const fakeLatexmk = path.join(root, "cancel-latexmk.mjs");
    fs.writeFileSync(fakeLatexmk, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", { mode: 0o700 });
    fs.chmodSync(fakeLatexmk, 0o700);
    config.latexmk = fakeLatexmk;
    try {
      const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Cancelable compile" } });
      const project = created.json().project as { id: string };
      const compiling = app.inject({ method: "POST", url: `/api/projects/${project.id}/compile`, headers: { cookie } });
      let active = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const run = db.prepare("SELECT status FROM compile_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1")
          .get(project.id) as { status: string } | undefined;
        if (run?.status === "running") { active = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(active).toBe(true);

      const cancelled = await app.inject({
        method: "POST", url: `/api/projects/${project.id}/compile/cancel`, headers: { cookie }, payload: { mainFile: "main.tex" }
      });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toMatchObject({ cancelled: true, mainFile: "main.tex", status: "running" });
      const result = await compiling;
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ ok: false, cancelled: true });
      expect(db.prepare("SELECT status FROM compile_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1").get(project.id))
        .toMatchObject({ status: "failed" });
    } finally {
      config.latexmk = originalLatexmk;
    }
  }, 10_000);

  it("compiles a TikZ figure with a chosen engine and saves its PDF beside the source", async () => {
    const originalLatexmk = config.latexmk;
    const engineLog = path.join(root, "figure-engines.log");
    const fakeLatexmk = path.join(root, "figure-latexmk.mjs");
    fs.writeFileSync(fakeLatexmk, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(engineLog)}, args.find((arg) => /^-(pdf|xelatex|lualatex)$/.test(arg)) + "\\n");
fs.writeFileSync(args.find((arg) => arg.startsWith("-outdir=")).slice(8) + "/arch.pdf", "%PDF-" + args.find((arg) => /^-(pdf|xelatex|lualatex)$/.test(arg)));
`, { mode: 0o700 });
    fs.chmodSync(fakeLatexmk, 0o700);
    config.latexmk = fakeLatexmk;
    try {
      const project = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Figures" } })).json().project;
      await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: "arch.tex", content: "\\documentclass[tikz]{standalone}\n\\begin{document}\\end{document}\n" } });
      const url = `/api/projects/${project.id}/compile`;
      const compile = (payload: object) => app.inject({ method: "POST", url, headers: { cookie }, payload });
      const exportPdf = (mainFile: string, headers: Record<string, string> = { cookie }) => app.inject({ method: "POST", url: `${url}/export-pdf`, headers, payload: { mainFile } });
      const saved = path.join(config.projectsDir, project.id, "source", "arch.pdf");

      expect((await exportPdf("arch.tex")).json()).toMatchObject({ code: "PDF_NOT_FOUND" });
      expect((await compile({ mainFile: "arch.tex", engine: "tectonic" })).statusCode).toBe(400);

      expect((await compile({ mainFile: "arch.tex", engine: "lualatex" })).json()).toMatchObject({ ok: true, stale: false });
      expect((await exportPdf("arch.tex")).json()).toEqual({ path: "arch.pdf" });
      expect(fs.readFileSync(saved, "utf8")).toBe("%PDF--lualatex");

      // Another engine is a real rebuild, the PDF is overwritten, and the project's engine stays.
      expect((await compile({ mainFile: "arch.tex", engine: "pdflatex" })).json()).toMatchObject({ ok: true, skipped: false });
      fs.writeFileSync(saved, "edited by hand");
      await exportPdf("arch.tex");
      expect(fs.readFileSync(saved, "utf8")).toBe("%PDF--pdf");
      expect(fs.readFileSync(engineLog, "utf8").trim().split("\n")).toEqual(["-lualatex", "-pdf"]);
      const after = (await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } })).json().project;
      expect(after.engine).toBe(project.engine);

      // Only standalone figures are written back, and only by those who may edit.
      await compile({ mainFile: "main.tex" });
      expect((await exportPdf("main.tex")).statusCode).toBe(400);
      expect(fs.existsSync(path.join(config.projectsDir, project.id, "source", "main.pdf"))).toBe(false);
      expect((await exportPdf("arch.tex", {})).statusCode).toBe(401);
      const reader = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { username: "figure-reader", displayName: "Reader", password: "reader-password" } });
      const readerLogin = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "figure-reader", password: "reader-password" } });
      await app.inject({ method: "PUT", url: `/api/projects/${project.id}/members/${reader.json().user.id}`, headers: { cookie }, payload: { permission: "read" } });
      expect((await exportPdf("arch.tex", { cookie: sessionCookie(readerLogin.headers) })).json()).toMatchObject({ code: "COMPILE_FORBIDDEN" });
      fs.rmSync(saved);
      fs.mkdirSync(saved);
      expect((await exportPdf("arch.tex")).json()).toMatchObject({ code: "PATH_EXISTS" });
    } finally {
      config.latexmk = originalLatexmk;
    }
  }, 10_000);

  it("copies a file beside itself under a free (copy) name and refuses folders and readers", async () => {
    const project = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Copies" } })).json().project;
    const copy = (filePath: string, actor = cookie) => app.inject({ method: "POST", url: `/api/projects/${project.id}/file/copy`,
      headers: { cookie: actor }, payload: { path: filePath } });
    const source = (relative: string) => path.join(sourceRoot(config, project.id), relative);
    await app.inject({ method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "chapters/intro.tex", content: "Introduction\n" } });
    await app.inject({ method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "chapters/intro.tex", startOffset: 0, endOffset: 12, content: "Stays on the original" } });
    const first = await copy("chapters/intro.tex");
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toEqual({ ok: true, path: "chapters/intro (copy).tex" });
    expect((await copy("chapters/intro.tex")).json().path).toBe("chapters/intro (copy 2).tex");
    expect(fs.readFileSync(source("chapters/intro (copy 2).tex"), "utf8")).toBe("Introduction\n");
    const copiedComments = await app.inject({ method: "GET",
      url: `/api/projects/${project.id}/comments?path=${encodeURIComponent("chapters/intro (copy).tex")}`, headers: { cookie } });
    expect(copiedComments.json().comments).toEqual([]);

    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    fs.writeFileSync(source("figure.png"), image);
    expect((await copy("figure.png")).json().path).toBe("figure (copy).png");
    expect(fs.readFileSync(source("figure (copy).png"))).toEqual(image);
    // Copying the main document leaves the configured main document alone.
    expect((await copy("main.tex")).json().path).toBe("main (copy).tex");
    expect((await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } })).json().project.mainFile).toBe("main.tex");
    const listed = (await app.inject({ method: "GET", url: `/api/projects/${project.id}/files`, headers: { cookie } })).json().files
      .map((entry: { path: string }) => entry.path);
    expect(listed).toEqual(expect.arrayContaining(["chapters/intro (copy).tex", "chapters/intro (copy 2).tex", "figure (copy).png", "main (copy).tex"]));

    expect((await copy("chapters")).json()).toMatchObject({ code: "FILE_NOT_FOUND" });
    expect((await copy("missing.tex")).statusCode).toBe(404);
    expect((await copy("../outside.tex")).statusCode).toBe(400);
    const reader = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "copy-reader", displayName: "Copy Reader", password: "reader-password" } });
    await app.inject({ method: "PUT", url: `/api/projects/${project.id}/members/${reader.json().user.id}`, headers: { cookie }, payload: { permission: "read" } });
    const readerLogin = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "copy-reader", password: "reader-password" } });
    const refused = await copy("main.tex", sessionCookie(readerLogin.headers));
    expect(refused.json()).toMatchObject({ code: "PROJECT_EDIT_FORBIDDEN" });
    expect(fs.existsSync(source("main (copy 2).tex"))).toBe(false);
  });

  it("creates folders and moves files and directories while preserving linked paths", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Organized" } });
    const project = created.json().project;
    const chapters = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/folders`, headers: { cookie }, payload: { path: "chapters" }
    });
    expect(chapters.statusCode).toBe(201);
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "chapters/intro.tex", content: "Introduction\n" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "chapters/intro.tex", startOffset: 0, endOffset: 12, content: "Keep this anchor" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/folders`, headers: { cookie }, payload: { path: "archive" }
    });
    const movedFolder = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/path`, headers: { cookie },
      payload: { source: "chapters/", destinationDirectory: "archive" }
    });
    expect(movedFolder.json()).toMatchObject({ path: "archive/chapters" });
    const comments = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?path=archive%2Fchapters%2Fintro.tex`, headers: { cookie }
    });
    expect(comments.json().comments[0]).toMatchObject({ selectedText: "Introduction" });
    const movedMain = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/path`, headers: { cookie },
      payload: { source: "main.tex", destinationDirectory: "archive/chapters" }
    });
    expect(movedMain.json()).toMatchObject({ path: "archive/chapters/main.tex" });
    const blocked = await app.inject({
      method: "DELETE", url: "/api/projects/" + project.id + "/file?path=archive%2Fchapters%2F", headers: { cookie }
    });
    expect(blocked.json()).toMatchObject({ code: "MAIN_FILE_DELETE_FORBIDDEN" });
    const renamedMain = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/path`, headers: { cookie },
      payload: { source: "archive/chapters/main.tex", destinationDirectory: "archive/chapters", destinationName: "paper.tex" }
    });
    expect(renamedMain.json()).toMatchObject({ path: "archive/chapters/paper.tex" });
    const invalidMainRename = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/path`, headers: { cookie },
      payload: { source: "archive/chapters/paper.tex", destinationDirectory: "archive/chapters", destinationName: "paper.tex.bak" }
    });
    expect(invalidMainRename.statusCode).toBe(400);
    expect(invalidMainRename.json()).toMatchObject({ code: "MAIN_DOCUMENT_INVALID" });
    expect(fs.existsSync(path.join(config.projectsDir, project.id, "source", "archive", "chapters", "paper.tex"))).toBe(true);
    const renamedFolder = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/path`, headers: { cookie },
      payload: { source: "archive/chapters", destinationDirectory: "archive", destinationName: "sections" }
    });
    expect(renamedFolder.json()).toMatchObject({ path: "archive/sections" });
    const details = await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } });
    expect(details.json().project.mainFile).toBe("archive/sections/paper.tex");
    const files = await app.inject({ method: "GET", url: `/api/projects/${project.id}/files`, headers: { cookie } });
    expect(files.json().files.map((entry: { path: string }) => entry.path)).toEqual(expect.arrayContaining([
      "archive", "archive/sections", "archive/sections/intro.tex", "archive/sections/paper.tex"
    ]));
  });

  it("releases the project barrier during word counts and bounds concurrent passes", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Counting" } });
    const id = created.json().project.id;
    const base = "/api/projects/" + id;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const count = vi.spyOn(TexcountService.prototype, "countSource").mockImplementation(async () => {
      await gate;
      return {} as never;
    });
    const request = () => app.inject({ method: "POST", url: base + "/word-count", headers: { cookie }, payload: { mode: "full" } });
    const waiting = Promise.all(Array.from({ length: 4 }, () => request()));
    try {
      await vi.waitFor(() => expect(count).toHaveBeenCalledTimes(4));
      expect((await request()).statusCode).toBe(429);
      const edit = await app.inject({ method: "PUT", url: base + "/file", headers: { cookie }, payload: { path: "notes.tex", content: "ok" } });
      expect(edit.statusCode).toBe(200);
    } finally {
      release();
      await waiting;
      count.mockRestore();
    }
  });

  it("counts project includes in place without passing paths to TeXcount", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Count" } });
    const id = created.json().project.id;
    const dir = sourceRoot(config, id);
    const mainFile = "-opt=opts.tex";
    fs.writeFileSync(path.join(dir, mainFile), "\\documentclass{article}\n\\begin{document}\n\\input{inner}\n\\input{../outside}\n\\end{document}");
    fs.writeFileSync(path.join(dir, "inner.tex"), "Chapter text\\include{nested}");
    fs.writeFileSync(path.join(dir, "nested.tex"), "Nested text\\input{inner}");
    fs.writeFileSync(path.join(dir, "..", "outside.tex"), "Outside text");
    const count = vi.spyOn(TexcountService.prototype, "countSource").mockResolvedValue({} as never);
    try {
      const result = await app.inject({ method: "POST", url: "/api/projects/" + id + "/word-count", headers: { cookie },
        payload: { mode: "full", mainFile } });
      expect(result.json()).toMatchObject({ path: mainFile, files: 3 });
      const input = count.mock.calls[0][1];
      expect(input).toMatch(/Chapter text\s+Nested text[\s\S]*\\end\{document\}/);
      expect(input).not.toContain("Outside text");
    } finally { count.mockRestore(); }
  });

  it("rejects a truncated multipart overwrite and accepts the exact byte limit", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-upload-limit-"));
    const isolated = createTestConfig(directory, { maxUploadBytes: 4096 });
    const database = openDatabase(isolated);
    let instance: FastifyInstance | undefined;
    try {
      database.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), "upload-admin", "Admin", await hashPassword("administrator password"), "admin", new Date().toISOString());
      instance = await buildApp(isolated, database, { logger: false });
      const login = await loginEstablishedUser(instance, { method: "POST", url: "/api/auth/login",
        payload: { username: "upload-admin", password: "administrator password" } });
      const headers = { cookie: sessionCookie(login.headers) };
      const created = await instance.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "Limit" } });
      const id = created.json().project.id;
      const upload = (data: Buffer) => {
        const part = multipartBody("chapter.tex", data);
        return instance!.inject({ method: "POST", url: "/api/projects/" + id + "/upload?overwrite=1",
          headers: { ...headers, "content-type": "multipart/form-data; boundary=" + part.boundary }, payload: part.body });
      };
      const original = Buffer.alloc(4096, 65);
      expect((await upload(original)).statusCode).toBe(201);
      const rejected = await upload(Buffer.alloc(4097, 66));
      expect(rejected.statusCode).toBe(413);
      expect(rejected.json().code).toBe("FILE_TOO_LARGE");
      expect(fs.readFileSync(path.join(sourceRoot(isolated, id), "chapter.tex"))).toEqual(original);
      expect(fs.readdirSync(path.join(isolated.dataDir, "tmp")).filter(name => name.startsWith("upload-"))).toEqual([]);
    } finally {
      await instance?.close();
      database.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not overwrite same-named files during creation or upload", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "No Overwrite" } });
    const project = created.json().project;
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "notes.txt", content: "original" }
    });

    const duplicate = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "notes.txt", content: "replacement" }
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({ code: "FILE_EXISTS", path: "notes.txt" });
    const unchanged = await app.inject({ method: "GET", url: `/api/projects/${project.id}/file?path=notes.txt`, headers: { cookie } });
    expect(unchanged.json().content).toBe("original");

    const firstUpload = multipartBody("upload.txt", Buffer.from("first"));
    const uploaded = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/upload`, headers: {
        cookie, "content-type": `multipart/form-data; boundary=${firstUpload.boundary}`
      }, payload: firstUpload.body
    });
    expect(uploaded.statusCode).toBe(201);
    const secondUpload = multipartBody("upload.txt", Buffer.from("second"));
    const collision = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/upload`, headers: {
        cookie, "content-type": `multipart/form-data; boundary=${secondUpload.boundary}`
      }, payload: secondUpload.body
    });
    expect(collision.statusCode).toBe(409);
    expect(collision.json()).toMatchObject({ code: "FILE_EXISTS", path: "upload.txt" });
    const overwritten = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/upload?overwrite=1`, headers: {
        cookie, "content-type": `multipart/form-data; boundary=${secondUpload.boundary}`
      }, payload: secondUpload.body
    });
    expect(overwritten.statusCode).toBe(201);
    const uploadedContent = await app.inject({ method: "GET", url: `/api/projects/${project.id}/file?path=upload.txt`, headers: { cookie } });
    expect(uploadedContent.json().content).toBe("second");
  });

  it.each(["EBUSY", "EXDEV"])("preserves a complete upload destination after %s", async (code) => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: `Upload ${code}` } });
    const projectId = created.json().project.id as string;
    const destination = path.join(sourceRoot(config, projectId), "figure.png");
    fs.writeFileSync(destination, "original bytes");
    const rename = fs.renameSync;
    const move = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === destination && path.basename(String(from)).startsWith("upload-")) {
        throw Object.assign(new Error("fixture rename failure"), { code });
      }
      rename(from, to);
    });
    const uploaded = multipartBody("figure.png", Buffer.from("new bytes"));
    try {
      const result = await app.inject({ method: "POST", url: `/api/projects/${projectId}/upload?overwrite=1`,
        headers: { cookie, "content-type": `multipart/form-data; boundary=${uploaded.boundary}` }, payload: uploaded.body });
      expect(result.statusCode).toBe(code === "EXDEV" ? 201 : process.platform === "win32" ? 409 : 500);
      expect(fs.readFileSync(destination, "utf8")).toBe(code === "EXDEV" ? "new bytes" : "original bytes");
      expect(fs.readdirSync(path.dirname(destination)).some((name) => name.startsWith(".texlite-upload-"))).toBe(false);
    } finally { move.mockRestore(); }
  });

  it.each(["replace", "commit"])("keeps source and anchors unchanged when a text save fails at %s", async (stage) => {
    const projectId = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: `Text save ${stage}` }
    })).json().project.id as string;
    const filePath = "notes.tex";
    const filename = path.join(sourceRoot(config, projectId), filePath);
    const original = "Keep this sentence.\n";
    const prefix = "New first line.\n";
    const save = (content: string) => app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`,
      headers: { cookie }, payload: { path: filePath, content } });
    expect((await save(original)).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: filePath, startOffset: 0, endOffset: 18, content: "Keep this anchor" }
    })).statusCode).toBe(201);
    const anchors = () => db.prepare("SELECT * FROM comments WHERE project_id = ?").all(projectId);
    const modified = () => db.prepare("SELECT updated_at, last_modified_by FROM projects WHERE id = ?").get(projectId);
    const history = () => db.prepare("SELECT id FROM project_history_versions WHERE project_id = ?").all(projectId);
    const priorAnchors = anchors();
    const priorModified = modified();
    const priorHistory = history();
    if (stage === "commit") {
      // Deferred FK violation surfaces only at COMMIT, after file replacement.
      db.exec(`CREATE TABLE fixture_invalid_project (id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fixture_fail_commit AFTER UPDATE ON comments BEGIN
          INSERT INTO fixture_invalid_project VALUES ('fixture-missing-project');
        END;`);
    }
    const rename = fs.renameSync;
    let attemptedReplace = false;
    const move = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === filename && path.basename(String(from)) === "replacement") {
        attemptedReplace = true;
        if (stage === "replace") throw Object.assign(new Error("fixture sharing violation"), { code: "EBUSY" });
      }
      rename(from, to);
    });
    const updateFile = vi.spyOn(CollaborationService.prototype, "updateFile");
    try {
      const failed = await save(prefix + original);
      expect(failed.statusCode, failed.body).toBe(stage === "replace" && process.platform === "win32" ? 409 : 500);
      expect(attemptedReplace).toBe(true);
      expect(fs.readFileSync(filename, "utf8")).toBe(original);
      expect(anchors()).toEqual(priorAnchors);
      expect(modified()).toEqual(priorModified);
      expect(history()).toEqual(priorHistory);
      expect(updateFile).not.toHaveBeenCalled();
    } finally {
      if (stage === "commit") db.exec("DROP TRIGGER fixture_fail_commit; DROP TABLE fixture_invalid_project");
      move.mockRestore();
      updateFile.mockRestore();
    }
    expect((await save(prefix + original)).statusCode).toBe(200);
    expect(fs.readFileSync(filename, "utf8")).toBe(prefix + original);
    expect(anchors()).toMatchObject([{ start_offset: prefix.length, selected_text: "Keep this sentence" }]);
  });

  it("reanchors source comments when an uploaded text file replaces the source", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Upload comment anchors" } });
    const projectId = created.json().project.id as string;
    const original = "first line\nkeep this sentence\nlast line\n";
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: original }
    })).statusCode).toBe(200);
    const selected = "keep this sentence";
    const startOffset = original.indexOf(selected);
    const comment = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset, endOffset: startOffset + selected.length, content: "Review this sentence" }
    });
    expect(comment.statusCode).toBe(201);

    const replacement = "inserted line\nfirst line\nkeep this sentence\nlast line\n";
    const multipart = multipartBody("main.tex", Buffer.from(replacement));
    const uploaded = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/upload?overwrite=1`, headers: {
        cookie, "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(uploaded.statusCode).toBe(201);
    const comments = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie } });
    expect(comments.json().comments[0]).toMatchObject({ selectedText: selected, startOffset: replacement.indexOf(selected), orphaned: false });
  });

  it("keeps favorites private across sessions and checks current membership", async () => {
    const username = `favorite-reader-${randomUUID().slice(0, 8)}`;
    const credentials = { username, password: "reader-password" };
    const reader = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { ...credentials, displayName: "Reader" }
    });
    const readerId = reader.json().user.id;
    const login = async () => sessionCookie((await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: credentials
    })).headers);
    const first = await login();
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: username } });
    const { id } = created.json().project;
    const url = `/api/projects/${id}/favorite`;
    const member = `/api/projects/${id}/members/${readerId}`;
    const change = (session: string, method: "PUT" | "DELETE") => app.inject({ method, url, headers: { cookie: session } });
    const list = async (session: string) => (await app.inject({
      method: "GET", url: `/api/projects?favorites=1&search=${username}`, headers: { cookie: session }
    })).json().projects;
    expect((await app.inject({ method: "PUT", url })).statusCode).toBe(401);
    expect((await change(first, "PUT")).statusCode).toBe(404);
    await app.inject({ method: "PUT", url: member, headers: { cookie }, payload: { permission: "read" } });
    // Sharing modifies the project. Personal favorites must not change its sort position.
    const before = await app.inject({ method: "GET", url: `/api/projects?search=${username}`, headers: { cookie: first } });
    const { updatedAt } = before.json().projects[0];
    expect(before.json().projects[0]).toMatchObject({ id, favorite: false });
    expect((await change(first, "PUT")).json()).toMatchObject({ favorite: true });
    expect((await change(first, "PUT")).json()).toMatchObject({ favorite: true });
    const second = await login();
    expect(await list(second)).toEqual([expect.objectContaining({ id, updatedAt, favorite: true, permission: "read" })]);
    expect(await list(cookie)).toEqual([]);
    await change(cookie, "PUT");
    expect((await change(second, "DELETE")).json()).toMatchObject({ favorite: false });
    expect(await list(first)).toEqual([]);
    expect(await list(cookie)).toEqual([expect.objectContaining({ id, favorite: true })]);
    await change(first, "PUT");
    await app.inject({ method: "DELETE", url: member, headers: { cookie } });
    expect(await list(first)).toEqual([]);
    expect((await change(first, "DELETE")).statusCode).toBe(404);
  });

  it("keeps project archives private to each user", async () => {
    const username = `archive-reader-${randomUUID().slice(0, 8)}`;
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, displayName: "Archive Reader", password: "reader-password" }
    });
    expect(createdUser.statusCode).toBe(201);
    const readerId = createdUser.json().user.id as string;
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "reader-password" } });
    expect(login.statusCode).toBe(200);
    const readerCookie = sessionCookie(login.headers);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Private archive" } });
    const projectId = created.json().project.id as string;
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${readerId}`, headers: { cookie }, payload: { permission: "read" } });

    const archivedByAdmin = await app.inject({ method: "PUT", url: `/api/projects/${projectId}/archive`, headers: { cookie } });
    expect(archivedByAdmin.statusCode).toBe(200);
    expect(archivedByAdmin.json()).toMatchObject({ ok: true, archived: true });
    const adminActive = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(adminActive.json().projects.some((project: { id: string }) => project.id === projectId)).toBe(false);
    const adminArchived = await app.inject({ method: "GET", url: "/api/projects?archived=1", headers: { cookie } });
    expect(adminArchived.json().projects).toContainEqual(expect.objectContaining({ id: projectId, archived: true }));

    const readerActive = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: readerCookie } });
    expect(readerActive.json().projects).toContainEqual(expect.objectContaining({ id: projectId, archived: false, permission: "read" }));
    const archivedByReader = await app.inject({ method: "PUT", url: `/api/projects/${projectId}/archive`, headers: { cookie: readerCookie } });
    expect(archivedByReader.statusCode).toBe(200);
    const readerAfterArchive = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: readerCookie } });
    expect(readerAfterArchive.json().projects.some((project: { id: string }) => project.id === projectId)).toBe(false);
    const readerArchived = await app.inject({ method: "GET", url: "/api/projects?archived=true", headers: { cookie: readerCookie } });
    expect(readerArchived.json().projects).toContainEqual(expect.objectContaining({ id: projectId, archived: true, permission: "read" }));

    const restoredByAdmin = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/archive`, headers: { cookie } });
    expect(restoredByAdmin.statusCode).toBe(200);
    const adminRestored = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(adminRestored.json().projects).toContainEqual(expect.objectContaining({ id: projectId, archived: false }));
    const readerStillArchived = await app.inject({ method: "GET", url: "/api/projects?archived=1", headers: { cookie: readerCookie } });
    expect(readerStillArchived.json().projects).toContainEqual(expect.objectContaining({ id: projectId, archived: true }));
  });

  it("paginates project lists with thirty-two projects per page by default", async () => {
    const prefix = `Pagination ${randomUUID().slice(0, 8)}`;
    for (let index = 1; index <= 33; index += 1) {
      const created = await app.inject({
        method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: `${prefix} ${index}` }
      });
      expect(created.statusCode).toBe(201);
    }
    const firstPage = await app.inject({
      method: "GET", url: `/api/projects?search=${encodeURIComponent(prefix)}`, headers: { cookie }
    });
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json().projects).toHaveLength(32);
    expect(firstPage.json().pagination).toMatchObject({ page: 1, pageSize: 32, total: 33, totalPages: 2 });
    const secondPage = await app.inject({
      method: "GET", url: `/api/projects?search=${encodeURIComponent(prefix)}&page=2`, headers: { cookie }
    });
    expect(secondPage.json().projects).toHaveLength(1);
    expect(secondPage.json().pagination).toMatchObject({ page: 2, pageSize: 32, total: 33, totalPages: 2 });
    const favoriteId = secondPage.json().projects[0].id;
    const favorites = () => app.inject({
      method: "GET", url: `/api/projects?search=${encodeURIComponent(prefix)}&favorites=1&pageSize=1`, headers: { cookie }
    });
    expect((await favorites()).json()).toMatchObject({ projects: [], pagination: { total: 0 } });
    expect((await app.inject({ method: "PUT", url: `/api/projects/${favoriteId}/favorite`, headers: { cookie } })).statusCode).toBe(200);
    expect((await favorites()).json()).toMatchObject({
      projects: [{ id: favoriteId, favorite: true }], pagination: { total: 1 }, counts: { all: 1, owned: 1, shared: 0 }
    });
    const smallerPage = await app.inject({
      method: "GET", url: `/api/projects?search=${encodeURIComponent(prefix)}&page=2&pageSize=5`, headers: { cookie }
    });
    expect(smallerPage.json().projects).toHaveLength(5);
    expect(smallerPage.json().pagination).toMatchObject({ page: 2, pageSize: 5, total: 33, totalPages: 7 });
  });

  it("filters ownership before pagination and counts only accessible projects across all matching pages", async () => {
    const suffix = randomUUID();
    const prefix = `Ownership ${suffix}`;
    const ownerId = (db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: string }).id;
    const otherId = randomUUID();
    const tagId = randomUUID();
    const timestamp = new Date().toISOString();
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, 'hash', 'user', ?)")
      .run(otherId, `owner-${suffix}`, `Collaborator ${suffix}`, timestamp);
    const owned: string[] = [];
    const insert = db.prepare("INSERT INTO projects (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
    for (let index = 0; index < 31; index++) {
      const id = randomUUID(); owned.push(id); insert.run(id, ownerId, `${prefix} owned ${index}`, timestamp, timestamp);
    }
    const shared = [randomUUID(), randomUUID()];
    const hidden = randomUUID();
    for (const [index, id] of [...shared, hidden].entries()) insert.run(id, otherId, `${prefix} other ${index}`, timestamp, timestamp);
    const member = db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, ?, ?, ?)");
    member.run(shared[0], ownerId, "read", timestamp); member.run(shared[1], ownerId, "edit", timestamp);
    // Redundant membership must not double-count an owned project or make it shared.
    member.run(owned[0], ownerId, "edit", timestamp);
    const pageSize = 5;
    const list = async (extra = "") => {
      const params = new URLSearchParams({ search: prefix, pageSize: String(pageSize) });
      for (const [key, value] of new URLSearchParams(extra)) params.set(key, value);
      const response = await app.inject({ method: "GET", url: `/api/projects?${params}`, headers: { cookie } });
      expect(response.statusCode).toBe(200); return response.json();
    };
    try {
      for (const scope of ["all", "owned", "shared", "unknown"]) {
        const result = await list(`&scope=${scope}&page=2`);
        expect(result.counts).toEqual({ all: 33, owned: 31, shared: 2 });
        expect(result.projects.some((project: { id: string }) => project.id === hidden)).toBe(false);
        expect(result.pagination).toMatchObject({ total: scope === "owned" ? 31 : scope === "shared" ? 2 : 33,
          page: scope === "shared" ? 1 : 2 });
        if (scope === "owned") expect(result.projects.every((project: { ownerId: string }) => project.ownerId === ownerId)).toBe(true);
        if (scope === "shared") expect(result.projects.map((project: { id: string }) => project.id).sort()).toEqual([...shared].sort());
      }
      expect((await list("&search=no-such-project")).counts).toEqual({ all: 0, owned: 0, shared: 0 });
      const { activeCounts: previousActive, archivedCounts: previousArchived } = await list();
      const archive = db.prepare("INSERT INTO user_project_archives (project_id, user_id, archived_at) VALUES (?, ?, ?)");
      archive.run(owned[0], ownerId, timestamp); archive.run(shared[0], ownerId, timestamp);
      // Inaccessible projects and another user's archive choices must not count.
      archive.run(hidden, ownerId, timestamp); archive.run(owned[1], otherId, timestamp);
      const expectedArchived = { all: previousArchived.all + 2, owned: previousArchived.owned + 1, shared: previousArchived.shared + 1 };
      const expectedActive = { all: previousActive.all - 2, owned: previousActive.owned - 1, shared: previousActive.shared - 1 };
      for (const scope of ["all", "owned", "shared"]) {
        for (const archived of [false, true]) {
          const result = await list(`&scope=${scope}&archived=${archived ? "1" : "0"}&page=99`);
          expect(result.counts).toEqual({ all: 33, owned: 31, shared: 2 });
          expect(result.archivedCounts).toEqual(expectedArchived);
          expect(result.activeCounts).toEqual(expectedActive);
          const total = archived ? scope === "all" ? 2 : 1 : scope === "all" ? 31 : scope === "owned" ? 30 : 1;
          const lastPage = Math.ceil(total / pageSize);
          expect(result.pagination).toMatchObject({ total, page: lastPage, totalPages: lastPage });
          expect(result.projects).toHaveLength(total - (lastPage - 1) * pageSize);
        }
      }
      const mixed = await list("&scope=shared");
      expect(mixed.pagination).toMatchObject({ total: 2, page: 1 });
      expect(mixed.projects).toEqual([
        expect.objectContaining({ id: shared[0], archived: true }),
        expect.objectContaining({ id: shared[1], archived: false })
      ]);
      expect(await list("&scope=owned&activity=all&page=99")).toMatchObject({
        pagination: { total: 31, page: 7, totalPages: 7 }, archivedCounts: expectedArchived
      });
      expect(await list("&scope=shared&activity=active")).toMatchObject({
        projects: [expect.objectContaining({ id: shared[1], archived: false })], pagination: { total: 1 }
      });
      expect(await list("&scope=shared&activity=archived")).toMatchObject({
        projects: [expect.objectContaining({ id: shared[0], archived: true })], pagination: { total: 1 }
      });
      db.prepare("INSERT INTO user_tags (id, user_id, name, color, created_at, updated_at) VALUES (?, ?, ?, 'blue', ?, ?)")
        .run(tagId, ownerId, suffix, timestamp, timestamp);
      const tagLink = db.prepare("INSERT INTO user_project_tag_links (project_id, tag_id, created_at) VALUES (?, ?, ?)");
      for (const id of [owned[0], shared[1], hidden]) tagLink.run(id, tagId, timestamp);
      expect((await list(`&tag=${tagId}&scope=owned&activity=active`))).toMatchObject({ counts: { all: 2, owned: 1, shared: 1 }, projects: [], pagination: { total: 0 } });
      expect(await list(`&tag=${tagId}`)).toMatchObject({
        projects: expect.arrayContaining([expect.objectContaining({ id: owned[0], archived: true }),
          expect.objectContaining({ id: shared[1], archived: false })]), pagination: { total: 2 }
      });
      expect((await list(`&tag=${tagId}&archived=1`))).toMatchObject({ counts: { all: 2, owned: 1, shared: 1 }, pagination: { total: 1 } });
      expect((await list(`&tag=${tagId}&search=no-such-project&page=99`))).toMatchObject({
        archivedCounts: expectedArchived, activeCounts: expectedActive, projects: [], pagination: { total: 0 }
      });
      const unarchived = await app.inject({ method: "DELETE", url: `/api/projects/${shared[0]}/archive`, headers: { cookie } });
      expect(unarchived.statusCode).toBe(200);
      expect(await list("&scope=shared")).toMatchObject({
        archivedCounts: { ...expectedArchived, all: expectedArchived.all - 1, shared: expectedArchived.shared - 1 },
        activeCounts: { ...expectedActive, all: expectedActive.all + 1, shared: expectedActive.shared + 1 }
      });
      db.prepare("DELETE FROM projects WHERE id = ?").run(owned[0]);
      expect((await list("&scope=owned")).archivedCounts).toEqual(previousArchived);
    } finally {
      for (const id of [...owned, ...shared, hidden]) db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      db.prepare("DELETE FROM user_tags WHERE id = ?").run(tagId);
      db.prepare("DELETE FROM users WHERE id = ?").run(otherId);
    }
  });

  it("stores a validated shared project icon and restricts changes to its owner", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Icon catalog" } });
    const projectId = created.json().project.id as string;
    const other = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Independent icon color" } })).json().project;
    expect(created.json().project.icon).toBeNull();
    expect(projectIconColors).toContain(created.json().project.iconColor);

    const saved = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { icon: "brain-circuit", iconColor: "teal" }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().project).toMatchObject({ id: projectId, icon: "brain-circuit", iconColor: "teal" });
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } })).json().project.icon)
      .toBe("brain-circuit");

    const advanced = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { icon: "alarm-clock-minus" }
    });
    expect(advanced.statusCode).toBe(200);
    expect(advanced.json().project).toMatchObject({ id: projectId, icon: "alarm-clock-minus", iconColor: "teal" });
    const recolored = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { iconColor: "#FFE090" }
    });
    expect(recolored.statusCode, recolored.body).toBe(200);
    expect(recolored.json().project).toMatchObject({ id: projectId, icon: "alarm-clock-minus", iconColor: "#ffe090" });
    expect((await app.inject({ method: "GET", url: `/api/projects/${other.id}`, headers: { cookie } })).json().project.iconColor).toBe(other.iconColor);
    const invalidColor = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { iconColor: "url(example)" }
    });
    expect(invalidColor.statusCode).toBe(400);
    expect(invalidColor.json()).toMatchObject({ code: "PROJECT_ICON_COLOR_INVALID" });
    const advancedSvg = await app.inject({ method: "GET", url: "/api/project-icons/alarm-clock-minus", headers: { cookie } });
    expect(advancedSvg.statusCode).toBe(200);
    expect(advancedSvg.headers["content-type"]).toContain("image/svg+xml");
    expect(advancedSvg.body).toContain("lucide-alarm-clock-minus");

    const invalid = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { icon: "not-an-icon" }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: "PROJECT_ICON_INVALID" });

    for (const icon of ["lucide:alarm-clock-minus", "FileText", "file-code2", "github"]) {
      const rejected = await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie }, payload: { icon }
      });
      expect(rejected.statusCode, icon).toBe(400);
      expect(rejected.json()).toMatchObject({ code: "PROJECT_ICON_INVALID" });
    }
    // Older projects can keep displaying retained SVGs even though they are
    // not offered as new choices in the official catalog.
    for (const name of ["github", "file-code2"]) {
      expect((await app.inject({ method: "GET", url: `/api/project-icons/${name}`, headers: { cookie } })).statusCode).toBe(200);
    }

    const username = `icon-editor-${randomUUID().slice(0, 8)}`;
    const user = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, displayName: "Icon Editor", password: "editor-password" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${user.json().user.id}`, headers: { cookie }, payload: { permission: "edit" }
    });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "editor-password" } });
    const editorCookie = sessionCookie(login.headers);
    const forbidden = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/icon`, headers: { cookie: editorCookie }, payload: { iconColor: "blue" }
    });
    expect(forbidden.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie: editorCookie } })).json().project)
      .toMatchObject({ icon: "alarm-clock-minus", iconColor: "#ffe090" });
  });

  it("duplicates project sources without copying collaboration or build output", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Duplicate source" } });
    const source = created.json().project;
    const sourceContent = String.raw`\documentclass{article}
\begin{document}
Copied source.
\end{document}
`;
    await app.inject({ method: "PUT", url: `/api/projects/${source.id}/file`, headers: { cookie }, payload: { path: "main.tex", content: sourceContent } });
    await app.inject({ method: "PUT", url: `/api/projects/${source.id}/file`, headers: { cookie }, payload: { path: "assets/data.txt", content: "resource" } });
    await app.inject({ method: "PUT", url: `/api/projects/${source.id}/file`, headers: { cookie }, payload: { path: ".latexmkrc", content: "$silent = 1;\n" } });
    await app.inject({ method: "PATCH", url: `/api/projects/${source.id}`, headers: { cookie }, payload: { latexmkrc: ".latexmkrc", engine: "xelatex" } });
    await app.inject({ method: "PATCH", url: `/api/projects/${source.id}/icon`, headers: { cookie }, payload: { icon: "file-text", iconColor: "#ffccaa" } });
    await app.inject({
      method: "POST", url: `/api/projects/${source.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Source-only comment" }
    });

    const duplicated = await app.inject({ method: "POST", url: `/api/projects/${source.id}/duplicate`, headers: { cookie }, payload: {} });
    expect(duplicated.statusCode, duplicated.body).toBe(201);
    const copy = duplicated.json().project;
    expect(copy).toMatchObject({ name: "Duplicate source (1)", ownerUsername: "admin", mainFile: "main.tex", latexmkrc: ".latexmkrc", engine: "xelatex", icon: "file-text", iconColor: "#ffccaa" });
    expect(copy.id).not.toBe(source.id);
    const copiedMain = await app.inject({ method: "GET", url: `/api/projects/${copy.id}/file?path=main.tex`, headers: { cookie } });
    expect(copiedMain.json().content).toBe(sourceContent);
    const copiedResource = await app.inject({ method: "GET", url: `/api/projects/${copy.id}/file?path=assets%2Fdata.txt`, headers: { cookie } });
    expect(copiedResource.json().content).toBe("resource");
    const copiedComments = await app.inject({ method: "GET", url: `/api/projects/${copy.id}/comments?path=main.tex`, headers: { cookie } });
    expect(copiedComments.json().comments).toEqual([]);
    expect(fs.readdirSync(path.join(config.projectsDir, copy.id, "output"))).toEqual([".texlite"]);
    expect(fs.existsSync(path.join(config.projectsDir, copy.id, "output", ".texlite", "history"))).toBe(true);
  });

  it("skips settings-only snapshots, summarizes attachments and compares deleted text files", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot attachments" } });
    const projectId = created.json().project.id as string;
    const getVersions = async () => (await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } })).json().versions;
    const original = await getVersions();
    const configured = await app.inject({ method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { chktexEnabled: true } });
    expect(configured.statusCode).toBe(200);
    expect((await getVersions()).map((version: { id: string }) => version.id)).toEqual(original.map((version: { id: string }) => version.id));

    const pdf = multipartBody("figure.pdf", Buffer.from("%PDF-1.7\nnon-text document"));
    expect((await app.inject({ method: "POST", url: `/api/projects/${projectId}/upload`, headers: { cookie, "content-type": `multipart/form-data; boundary=${pdf.boundary}` }, payload: pdf.body })).statusCode).toBe(201);
    expect((await getVersions()).map((version: { id: string }) => version.id)).toEqual(original.map((version: { id: string }) => version.id));
    const tracking = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history/files`, headers: { cookie } });
    expect(tracking.statusCode).toBe(200);
    expect(tracking.json().files).toContainEqual(expect.objectContaining({ path: "figure.pdf", included: false, defaultIncluded: false }));
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${projectId}/history/files`, headers: { cookie }, payload: { path: "figure.pdf", included: true } })).statusCode).toBe(200);
    const withPdf = (await getVersions())[0];
    expect(withPdf.changedPaths).toContain("figure.pdf");
    const unsupported = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history/${withPdf.id}/file?path=figure.pdf`, headers: { cookie } });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json().code).toBe("HISTORY_FILE_PREVIEW_UNSUPPORTED");
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/file?path=figure.pdf`, headers: { cookie } })).statusCode).toBe(200);
    const deletedPdf = (await getVersions())[0];
    const detail = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history/${deletedPdf.id}`, headers: { cookie } });
    expect(detail.json().files).toContainEqual({ path: "figure.pdf", size: 0, deleted: true, textContent: false });

    expect((await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "notes.txt", content: "previous notes" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/file?path=notes.txt`, headers: { cookie } })).statusCode).toBe(200);
    const deletedText = (await getVersions())[0];
    const comparison = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history/${deletedText.id}/file?path=notes.txt&against=__previous__`, headers: { cookie } });
    expect(comparison.statusCode).toBe(200);
    expect(comparison.json()).toMatchObject({ historical: "", comparison: "previous notes" });
  });

  it("distinguishes an empty snapshot file from a missing file on either comparison target", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Empty file snapshot" } });
    expect(created.statusCode).toBe(201);
    const base = `/api/projects/${created.json().project.id}`;
    const added = await app.inject({ method: "POST", url: `${base}/file`, headers: { cookie }, payload: { path: "tab3.tex", content: "" } });
    expect(added.statusCode).toBe(201);
    const versions = await app.inject({ method: "GET", url: `${base}/history`, headers: { cookie } });
    const [snapshot, previous] = versions.json().versions;
    expect(snapshot.changedPaths).toContain("tab3.tex");
    const url = `${base}/history/${snapshot.id}/file?path=tab3.tex`;
    const compare = async (against = "") => {
      const response = await app.inject({ method: "GET", url: url + against, headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    expect(await compare("&against=__previous__")).toMatchObject({
      historical: "", comparison: "", historicalExists: true, comparisonExists: false, previousVersion: { id: previous.id }
    });
    expect(await compare()).toMatchObject({ historical: "", comparison: "", historicalExists: true, comparisonExists: true });
    expect((await app.inject({ method: "DELETE", url: `${base}/file?path=tab3.tex`, headers: { cookie } })).statusCode).toBe(200);
    expect(await compare()).toMatchObject({ historical: "", comparison: "", historicalExists: true, comparisonExists: false });
  });

  it.each([".gitignore", "chapters/.gitignore", "build.bat", "scripts/RUN.CMD", "settings.ini", ".env.local"])("compares managed text files in snapshots (%s)", async (filePath) => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Git ignore snapshot" } });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().project.id as string;
    const historyUrl = `/api/projects/${projectId}/history`;
    const batch = /\.(bat|cmd)$/i.test(filePath);
    const oldContent = batch ? "@echo off\r\necho Previous\r\n" : "# Build output\n*.aux\n";
    const newContent = batch ? "@echo off\r\necho Updated\r\n" : "# Build output\n*.aux\n*.log\n";
    const getLatest = async () => (await app.inject({ method: "GET", url: historyUrl, headers: { cookie } })).json().versions[0];
    const write = async (content: string) => {
      const response = await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: filePath, content } });
      expect(response.statusCode, response.body).toBe(200);
    };
    await write(oldContent);
    const previous = await getLatest();
    await write(newContent);
    const current = await getLatest();
    expect(current.changedPaths).toContain(filePath);
    const detail = await app.inject({ method: "GET", url: `${historyUrl}/${current.id}`, headers: { cookie } });
    expect(detail.json().files).toContainEqual({ path: filePath, size: Buffer.byteLength(newContent), textContent: true });
    const tracked = await app.inject({ method: "GET", url: `${historyUrl}/files`, headers: { cookie } });
    expect(tracked.json().files).toContainEqual(expect.objectContaining({ path: filePath, included: true, defaultIncluded: true }));

    const previousComparison = await app.inject({ method: "GET", url: `${historyUrl}/${current.id}/file?path=${encodeURIComponent(filePath)}&against=__previous__`, headers: { cookie } });
    expect(previousComparison.statusCode, previousComparison.body).toBe(200);
    expect(previousComparison.json()).toMatchObject({ path: filePath, historical: newContent, comparison: oldContent, previousVersion: { id: previous.id } });

    const currentComparison = await app.inject({ method: "GET", url: `${historyUrl}/${previous.id}/file?path=${encodeURIComponent(filePath)}`, headers: { cookie } });
    expect(currentComparison.statusCode, currentComparison.body).toBe(200);
    expect(currentComparison.json()).toMatchObject({ path: filePath, historical: oldContent, comparison: newContent, against: "current" });

    await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/file?path=${encodeURIComponent(filePath)}`, headers: { cookie } });
    const deleted = await getLatest();
    const deletionDetail = await app.inject({ method: "GET", url: `${historyUrl}/${deleted.id}`, headers: { cookie } });
    expect(deletionDetail.json().files).toContainEqual({ path: filePath, size: 0, deleted: true, textContent: true });
    const deletion = await app.inject({ method: "GET", url: `${historyUrl}/${deleted.id}/file?path=${encodeURIComponent(filePath)}&against=__previous__`, headers: { cookie } });
    expect(deletion.statusCode, deletion.body).toBe(200);
    expect(deletion.json()).toMatchObject({ historical: "", comparison: newContent });
  });

  it("allows writers to share snapshot file choices and rejects reader mutations and malformed paths", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot choices" } });
    const projectId = created.json().project.id as string;
    const user = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "history-file-member", displayName: "Member", password: "member-password" } });
    const userId = user.json().user.id;
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "history-file-member", password: "member-password" } });
    const memberCookie = sessionCookie(login.headers);
    const url = `/api/projects/${projectId}/history/files`;
    expect((await app.inject({ method: "GET", url, headers: { cookie: memberCookie } })).statusCode).toBe(404);
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${userId}`, headers: { cookie }, payload: { permission: "read" } });
    expect((await app.inject({ method: "GET", url, headers: { cookie: memberCookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url, headers: { cookie: memberCookie }, payload: { path: "main.tex", included: false } })).statusCode).toBe(403);
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${userId}`, headers: { cookie }, payload: { permission: "edit" } });
    expect((await app.inject({ method: "PATCH", url, headers: { cookie: memberCookie }, payload: { path: "main.tex", included: false } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).json().files)
      .toContainEqual(expect.objectContaining({ path: "main.tex", included: false, override: false }));
    expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { path: "../outside", included: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { path: "main.tex" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { path: "missing.tex", included: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { path: "main.tex", included: null } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url, headers: { cookie: memberCookie } })).json().files)
      .toContainEqual(expect.objectContaining({ path: "main.tex", included: true, override: null }));
    const failedRecord = vi.spyOn(ProjectHistoryService.prototype, "record").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { path: "main.tex", included: false } })).statusCode).toBe(500);
      expect(db.prepare("SELECT * FROM project_history_files WHERE project_id = ? AND path = 'main.tex'").get(projectId)).toBeUndefined();
    } finally { failedRecord.mockRestore(); }
  });

  it("exports a submission package from the selected successful build, with its .bbl opt-in", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "投稿论文" } });
    const { id } = created.json().project;
    const url = `/api/projects/${id}/compile`;
    const source = sourceRoot(config, id);
    const files = {
      "main.tex": "\\documentclass{article}\n\\begin{document}Old manuscript\\end{document}\n% submission-package-fixture",
      "chapters/appendix.txt": "Appendix used by the build", "figures/figure.pdf": "%PDF-figure", "figures/unused.png": "Unused figure",
      "references/paper refs.bib": "Bibliography used by BibTeX", "references/local.bst": "Local bibliography style", "unused.bib": "Unused bibliography",
      "README.md": "Private notes", ".gitignore": "Ignored", "other.tex": "\\documentclass{article}\n\\begin{document}Other manuscript\\end{document}\n% submission-package-alternate",
      "chapters/alternate.txt": "Used only by the other main document", "build.aux": "Compiler rewrites it",
      "main.bbl": "Unused source bibliography"
    };
    for (const [relative, content] of Object.entries(files)) {
      const absolute = path.join(source, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    }
    const compiled = await app.inject({ method: "POST", url, headers: { cookie } });
    expect(compiled.json().ok, compiled.json().log).toBe(true);
    const runId = compiled.json().runId;
    const included = ["chapters/appendix.txt", "figures/figure.pdf", "main.tex", "references/local.bst", "references/paper refs.bib"] as const;
    const artifacts = await app.inject({ url: `${url}/artifacts`, headers: { cookie } });
    expect(artifacts.json().submission).toEqual({ runId, sources: included, bblPaths: ["main.bbl"] });
    const target = `${url}/submission?mainFile=main.tex&run=${runId}`;
    expect((await app.inject({ url: target })).statusCode).toBe(401);
    expect((await app.inject({ url: `${target}&includeBbl=invalid`, headers: { cookie } })).statusCode).toBe(400);
    expect((await app.inject({ url: `${url}/submission?run=${randomUUID()}`, headers: { cookie } })).statusCode).toBe(409);

    const edited = await app.inject({ method: "PUT", url: `/api/projects/${id}/file`, headers: { cookie },
      payload: { path: "main.tex", content: files["main.tex"].replace("Old manuscript", "New manuscript") } });
    expect(edited.statusCode).toBe(200);
    const download = async (downloadUrl: string) => {
      const response = await app.inject({ url: downloadUrl, headers: { cookie } });
      expect(response.statusCode, response.statusCode === 200 ? "" : response.body).toBe(200);
      expect(response.headers["content-type"]).toContain("application/zip");
      expect(response.headers["content-disposition"]).toContain(`${encodeURIComponent("投稿论文")}-submission.zip`);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      const zip = new ZipReader(new Uint8ArrayReader(response.rawPayload));
      try {
        const entries = await zip.getEntries();
        return Object.fromEntries(await Promise.all(entries.map(async (entry) => [entry.filename, entry.directory ? "" : await entry.getData(new TextWriter())])));
      } finally { await zip.close(); }
    };
    const expected = Object.fromEntries(included.map((file) => [file, files[file]]));
    expect(await download(target)).toEqual(expected);
    expect(await download(`${target}&includeBbl=1`)).toEqual({ ...expected, "main.bbl": "Generated bibliography from this run" });
    const alternate = await app.inject({ method: "POST", url, headers: { cookie }, payload: { mainFile: "other.tex" } });
    expect(alternate.json().ok, alternate.json().log).toBe(true);
    const otherRun = alternate.json().runId;
    expect((await app.inject({ url: `${url}/submission?mainFile=other.tex&run=${runId}`, headers: { cookie } })).statusCode).toBe(409);
    expect(await download(`${url}/submission?mainFile=other.tex&run=${otherRun}&includeBbl=1`)).toEqual({
      "other.tex": files["other.tex"], "chapters/alternate.txt": files["chapters/alternate.txt"]
    });
    expect(await download(target)).toEqual(expected);
    const rebuilt = await app.inject({ method: "POST", url, headers: { cookie } });
    expect(rebuilt.json()).toMatchObject({ ok: true });
    expect(rebuilt.json().runId).not.toBe(runId);
    expect((await app.inject({ url: target, headers: { cookie } })).statusCode).toBe(409);
  });

  it("generates a difference PDF only for two named snapshots and falls back for missing images, not sources", async () => {
    const makeProject = async (name: string) => (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } })).json().project;
    const { id, ownerId } = await makeProject("论文: 初稿/终稿 (作者's)");
    const foreign = await makeProject("Foreign PDF comparison");
    const history = new ProjectHistoryService(config, db);
    const older = history.list(id)[0];
    history.setLabel(id, older.id, "Submission");
    const source = sourceRoot(config, id);
    fs.mkdirSync(path.join(source, "figures"));
    fs.writeFileSync(path.join(source, "figures", "retained.pdf"), "snapshot image");
    history.setFileTracking(id, "figures/retained.pdf", true);
    fs.writeFileSync(path.join(source, "main.tex"), "Recorded revision");
    history.record(id, ownerId, "file", ["main.tex", "figures/retained.pdf"]);
    const newer = history.list(id)[0];
    fs.writeFileSync(path.join(source, "main.tex"), "Unsnapshotted revision");
    fs.writeFileSync(path.join(source, "figures", "retained.pdf"), "current replacement");
    fs.writeFileSync(path.join(source, "figures", "current-only.png"), "current image");
    fs.writeFileSync(path.join(source, "current-only.tex"), "current source");
    const payload = { olderId: older.id, olderHash: older.snapshotHash, newerId: newer.id, newerHash: newer.snapshotHash };
    const page = () => app.inject({ method: "GET", url: `/api/projects/${id}/history?limit=1`, headers: { cookie } });
    const request = (body: object = payload, session = cookie) =>
      app.inject({ method: "POST", url: `/api/projects/${id}/history/diff-pdf`, headers: { cookie: session }, payload: body });
    let materialized = "";
    const render = vi.spyOn(snapshotDiff, "renderSnapshotDiff").mockImplementation(async (_config, scratch, _before, _after, options, signal, supplyImages) => {
      expect(options).toEqual({ style: "UNDERLINE", graphicsMarkup: "auto", mathMarkup: "coarse" });
      materialized = scratch;
      const newerDir = path.join(scratch, "new");
      expect(fs.readFileSync(path.join(newerDir, "main.tex"), "utf8")).toBe("Recorded revision");
      expect(fs.existsSync(path.join(newerDir, "figures", "current-only.png"))).toBe(false);
      await supplyImages!(newerDir, signal);
      expect(fs.readFileSync(path.join(newerDir, "figures", "current-only.png"), "utf8")).toBe("current image");
      expect(fs.readFileSync(path.join(newerDir, "figures", "retained.pdf"), "utf8")).toBe("snapshot image");
      expect(fs.existsSync(path.join(newerDir, "current-only.tex"))).toBe(false);
      return Buffer.from("%PDF-1.7\n");
    });
    try {
      expect((await page()).json().hasNamedSnapshotPair).toBe(false);
      expect((await request()).json().code).toBe("HISTORY_DIFF_NAMED_PAIR");
      history.setLabel(id, newer.id, "Revision");
      expect((await page()).json()).toMatchObject({ hasNamedSnapshotPair: true, versions: [expect.objectContaining({ id: newer.id })] });
      expect((await request(payload, "")).statusCode).toBe(401);
      expect((await request({ ...payload, olderId: newer.id })).statusCode).toBe(400);
      expect((await request({ ...payload, olderId: history.list(foreign.id)[0].id })).statusCode).toBe(404);
      expect((await request({ ...payload, newerHash: "0".repeat(64) })).statusCode).toBe(409);
      expect((await request({ ...payload, style: "OTHER" })).statusCode).toBe(400);
      expect((await request({ ...payload, graphicsMarkup: "OTHER" })).statusCode).toBe(400);
      expect(render).not.toHaveBeenCalled();
      const response = await request();
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["content-type"]).toBe("application/pdf");
      expect(response.headers["cache-control"]).toBe("private, no-store");
      const encodedName = response.headers["content-disposition"]?.split("filename*=UTF-8''").at(1);
      expect(encodedName).toContain("%28");
      expect(encodedName).toContain("%27");
      expect(decodeURIComponent(encodedName ?? "")).toMatch(/^论文_ 初稿_终稿 \(作者's\)-latexdiff-\d{4}-\d{2}-\d{2}-\d{6}\.pdf$/);
      expect(response.body).toBe("%PDF-1.7\n");
      expect(fs.existsSync(materialized)).toBe(false);
      expect(fs.readFileSync(path.join(source, "main.tex"), "utf8")).toBe("Unsnapshotted revision");
      expect((db.prepare("SELECT COUNT(*) AS count FROM compile_runs WHERE project_id = ?").get(id) as { count: number }).count).toBe(0);
    } finally { render.mockRestore(); }
  });

  it("builds a Git tag difference PDF from isolated trees without touching the working tree", async () => {
    const { id } = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Git tag PDF comparison" } })).json().project;
    const url = `/api/projects/${id}/git`;
    const cwd = sourceRoot(config, id);
    const requestsBefore = githubRequestCount;
    const localGit = (args: string[]) => execFileAsync("git", args, { cwd });
    const post = (route: string, payload?: object, session = cookie) =>
      app.inject({ method: "POST", url: `${url}/${route}`, headers: { cookie: session }, payload });
    expect((await post("init")).statusCode).toBe(200);
    const source = (text: string) => `\\documentclass{article}\n\\begin{document}\n${text}\n\\end{document}\n`;
    const files = (...parts: string[]) => path.join(cwd, ...parts);
    const commitVersion = async (message: string, tag: string) => {
      // Git timestamps have second precision. Guarantee a tie to exercise the
      // ancestry tiebreaker even if the subprocesses cross a wall-clock second.
      vi.stubEnv("GIT_COMMITTER_DATE", "2026-01-02T03:04:05Z");
      try { return await post("commit", { message, tag }); }
      finally { vi.unstubAllEnvs(); }
    };
    const olderImage = Buffer.from([0, 123, 254]);
    const newerImage = Buffer.from([0, 88, 160]);
    fs.writeFileSync(files("main.tex"), source("Older revision"));
    fs.mkdirSync(files("figures"));
    fs.writeFileSync(files("figures", "retired.png"), olderImage);
    fs.writeFileSync(files("figures", "chart.pdf"), olderImage);
    fs.writeFileSync(files(".gitattributes"), "figures/chart.pdf export-ignore\n");
    const first = await commitVersion("Submitted", "v1");
    expect(first.statusCode, first.body).toBe(201);
    fs.renameSync(files("main.tex"), files("paper.tex"));
    fs.writeFileSync(files("paper.tex"), source("Newer revision"));
    fs.writeFileSync(files("chapter.tex"), "A chapter\n");
    fs.writeFileSync(files("figures", "chart.pdf"), newerImage);
    fs.unlinkSync(files("figures", "retired.png"));
    const second = await commitVersion("Revised", "v2");
    expect(second.statusCode, second.body).toBe(201);
    await localGit(["tag", "--no-sign", "alias", first.json().commit.sha]);
    const tags = await app.inject({ method: "GET", url: `${url}/tags`, headers: { cookie } });
    expect(tags.json().tags[0]).toMatchObject({ name: "v2", committedAt: expect.stringContaining("2026-01-02T03:04:05") });
    expect(tags.json().tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "v1", sha: first.json().commit.sha }),
      expect.objectContaining({ name: "v2", sha: second.json().commit.sha }),
      expect.objectContaining({ name: "alias", sha: first.json().commit.sha })
    ]));
    fs.writeFileSync(files("paper.tex"), "Dirty working tree");
    fs.writeFileSync(files("figures", "chart.pdf"), "Uncommitted image");
    fs.writeFileSync(files("figures", "live-only.png"), "Uncommitted figure");
    const statusBefore = (await localGit(["status", "--porcelain"])).stdout;
    const older = { name: "v1", sha: first.json().commit.sha };
    const newer = { name: "v2", sha: second.json().commit.sha };
    let materialized = "";
    const render = vi.spyOn(snapshotDiff, "renderSnapshotDiff").mockImplementation(async (_config, scratch, before, after, options, signal, supplement) => {
      materialized = scratch;
      expect(path.dirname(scratch)).toBe(fs.realpathSync(os.tmpdir()));
      expect(before.settings.mainFile).toBe("main.tex");
      expect(after.settings).toMatchObject({ mainFile: "paper.tex", engine: "pdflatex" });
      expect(options).toEqual({ style: "CFONT", graphicsMarkup: "both", mathMarkup: "fine" });
      const oldDir = path.join(scratch, "old");
      const newDir = path.join(scratch, "new");
      expect(fs.readFileSync(path.join(oldDir, "main.tex"), "utf8")).toBe(source("Older revision"));
      expect(fs.readFileSync(path.join(newDir, "paper.tex"), "utf8")).toBe(source("Newer revision"));
      expect(fs.readFileSync(path.join(oldDir, "figures", "chart.pdf"))).toEqual(olderImage);
      await supplement?.(newDir, signal);
      expect(fs.readFileSync(path.join(newDir, "figures", "chart.pdf"))).toEqual(newerImage);
      expect(fs.readFileSync(path.join(newDir, "figures", "retired.png"))).toEqual(olderImage);
      expect(fs.existsSync(path.join(newDir, "figures", "live-only.png"))).toBe(false);
      expect(fs.existsSync(path.join(newDir, "main.tex"))).toBe(false);
      return Buffer.from("%PDF-1.7\n");
    });
    try {
      expect((await post("diff-pdf", { tagA: older, tagB: newer }, "")).statusCode).toBe(401);
      expect((await post("diff-pdf", { tagA: older, tagB: older })).statusCode).toBe(400);
      expect((await post("diff-pdf", { tagA: older, tagB: { ...older, name: "alias" } })).json().code).toBe("GIT_DIFF_TAG_PAIR");
      expect((await post("diff-pdf", { tagA: older, tagB: { ...newer, sha: older.sha } })).json().code).toBe("GIT_DIFF_TAG_CHANGED");
      expect((await post("diff-pdf", { tagA: older, tagB: newer, mathMarkup: "OTHER" })).statusCode).toBe(400);
      expect(render).not.toHaveBeenCalled();
      const response = await post("diff-pdf", { tagA: newer, tagB: older, style: "CFONT", graphicsMarkup: "both", mathMarkup: "fine" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).toBe("%PDF-1.7\n");
      expect(response.headers["content-disposition"]).toMatch(/^inline; filename="Git tag PDF comparison-latexdiff-\d{4}-\d{2}-\d{2}-\d{6}\.pdf";/);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(fs.existsSync(materialized)).toBe(false);
      expect((await localGit(["status", "--porcelain"])).stdout).toBe(statusBefore);
      expect((await localGit(["rev-parse", "HEAD"])).stdout.trim()).toBe(newer.sha);
      expect(githubRequestCount).toBe(requestsBefore);
    } finally { render.mockRestore(); }
  });

  it("does not restore a snapshot if its safety checkpoint fails", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot checkpoint failure" } });
    const projectId = created.json().project.id as string;
    const versions = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } });
    const versionId = versions.json().versions[0].id;
    fs.writeFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "current unsnapshotted content");
    const checkpoint = vi.spyOn(ProjectHistoryService.prototype, "checkpointForRestore").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      const result = await app.inject({ method: "POST", url: `/api/projects/${projectId}/history/${versionId}/restore`, headers: { cookie }, payload: {} });
      expect(result.statusCode).toBe(500);
      expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "utf8")).toBe("current unsnapshotted content");
    } finally { checkpoint.mockRestore(); }
  });

  it("rejects malformed or stale snapshot restores without flushing or entering maintenance", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot restore validation" } });
    const projectId = created.json().project.id as string;
    const history = new ProjectHistoryService(config, db);
    const snapshot = history.list(projectId)[0];
    const main = path.join(sourceRoot(config, projectId), "main.tex");
    fs.writeFileSync(main, "current source");
    const flush = vi.spyOn(CollaborationService.prototype, "flushProject");
    const maintain = vi.spyOn(CollaborationService.prototype, "beginMaintenance");
    const checkpoint = vi.spyOn(ProjectHistoryService.prototype, "checkpointForRestore");
    const stopAgent = vi.fn(async () => {});
    const runExclusive = ProjectMutationCoordinator.prototype.runExclusive;
    const exclusive = vi.spyOn(ProjectMutationCoordinator.prototype, "runExclusive").mockImplementationOnce(
      async function(this: ProjectMutationCoordinator, ...args: Parameters<typeof runExclusive>) {
        const unregister = this.registerExternalWriter(projectId, stopAgent)!;
        try { return await runExclusive.apply(this, args); }
        finally { unregister(); }
      }
    );
    const restore = (payload: object) => app.inject({ method: "POST",
      url: `/api/projects/${projectId}/history/${snapshot.id}/restore`, headers: { cookie }, payload });
    try {
      for (const invalid of [null, 7, false, {}, ["main.tex"], "", "../outside"]) {
        expect((await restore({ path: invalid, snapshotHash: snapshot.snapshotHash })).statusCode).toBe(400);
      }
      expect((await restore([])).statusCode).toBe(400);
      expect(exclusive).not.toHaveBeenCalled();
      const stale = await restore({ path: "main.tex", snapshotHash: "0".repeat(64) });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.json().code).toBe("HISTORY_VERSION_CHANGED");
      expect(exclusive).toHaveBeenCalledOnce();
      expect(stopAgent).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
      expect(maintain).not.toHaveBeenCalled();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(fs.readFileSync(main, "utf8")).toBe("current source");
    } finally {
      exclusive.mockRestore(); flush.mockRestore(); maintain.mockRestore(); checkpoint.mockRestore();
    }
  });

  it("leaves the collaboration room and draw.io locks intact when the final flush changes the snapshot", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot coalesced at flush" } });
    const projectId = created.json().project.id as string;
    const history = new ProjectHistoryService(config, db);
    const main = path.join(sourceRoot(config, projectId), "main.tex");
    fs.writeFileSync(main, "first autosave");
    const snapshot = history.record(projectId, null, "autosave", ["main.tex"])!;
    const flush = vi.spyOn(CollaborationService.prototype, "flushProject").mockImplementationOnce(() => {
      fs.writeFileSync(main, "latest collaborative edit");
      expect(history.record(projectId, null, "autosave", ["main.tex"])?.id).toBe(snapshot.id);
      return null;
    });
    const maintain = vi.spyOn(CollaborationService.prototype, "beginMaintenance");
    const revokeLocks = vi.spyOn(DrawioLocks.prototype, "revokeProject");
    try {
      const restore = await app.inject({ method: "POST", url: `/api/projects/${projectId}/history/${snapshot.id}/restore`,
        headers: { cookie }, payload: { path: "main.tex", snapshotHash: snapshot.snapshotHash } });
      expect(restore.statusCode, restore.body).toBe(409);
      expect(restore.json().code).toBe("HISTORY_VERSION_CHANGED");
      expect(flush).toHaveBeenCalledOnce();
      expect(revokeLocks).not.toHaveBeenCalled();
      expect(maintain).not.toHaveBeenCalled();
      expect(fs.readFileSync(main, "utf8")).toBe("latest collaborative edit");
      expect(history.list(projectId).some((version) => version.reason === "checkpoint")).toBe(false);
    } finally {
      revokeLocks.mockRestore(); flush.mockRestore(); maintain.mockRestore();
    }
  });

  it("restores sources for project editors but restores LaTeX settings only for the owner", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Snapshot restore settings permissions" } });
    const projectId = created.json().project.id as string;
    const url = `/api/projects/${projectId}`;
    const source = (marker: string) => `\\documentclass{article}\n\\begin{document}\n${marker}\n\\end{document}\n`;
    const save = async (filePath: string, content: string) => {
      const saved = await app.inject({ method: "PUT", url: `${url}/file`, headers: { cookie }, payload: { path: filePath, content } });
      expect(saved.statusCode, saved.body).toBe(200);
    };
    await save("alternate.tex", source("alternate"));
    await save(".latexmkrc", "$pdf_mode = 1;\n");
    await save("main.tex", source("snapshot"));
    const snapshot = new ProjectHistoryService(config, db).list(projectId)[0];
    const ownerSettings = { mainFile: "alternate.tex", engine: "xelatex", latexmkrc: ".latexmkrc", chktexEnabled: true };
    const settings = await app.inject({ method: "PATCH", url, headers: { cookie }, payload: ownerSettings });
    expect(settings.statusCode, settings.body).toBe(200);
    await save("main.tex", source("later"));

    const username = "snapshot-restore-editor";
    const editor = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, displayName: "Snapshot Editor", password: "editor-password" } });
    await app.inject({ method: "PUT", url: `${url}/members/${editor.json().user.id}`, headers: { cookie }, payload: { permission: "edit" } });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "editor-password" } });
    const editorCookie = sessionCookie(login.headers);
    const restore = (actor: string, payload: object = {}) => app.inject({ method: "POST",
      url: `${url}/history/${snapshot.id}/restore`, headers: { cookie: actor }, payload: { ...payload, snapshotHash: snapshot.snapshotHash } });
    const editorRestore = await restore(editorCookie, { restoreSettings: true });
    expect(editorRestore.statusCode, editorRestore.body).toBe(200);
    expect(editorRestore.json().project).toMatchObject(ownerSettings);
    const sourceDir = sourceRoot(config, projectId);
    expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe(source("snapshot"));

    await save("new-main.tex", source("new main"));
    expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { mainFile: "new-main.tex" } })).statusCode).toBe(200);
    const conflictingRestore = await restore(editorCookie);
    expect(conflictingRestore.statusCode, conflictingRestore.body).toBe(409);
    expect(conflictingRestore.json()).toMatchObject({ code: "HISTORY_RESTORE_SETTINGS_CONFLICT", path: "new-main.tex" });
    expect(fs.readFileSync(path.join(sourceDir, "new-main.tex"), "utf8")).toBe(source("new main"));

    await save("main.tex", source("latest"));
    const single = await restore(editorCookie, { path: "main.tex" });
    expect(single.statusCode, single.body).toBe(200);
    expect(single.json().project).toMatchObject({ ...ownerSettings, mainFile: "new-main.tex" });
    expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe(source("snapshot"));
    const ownerRestore = await restore(cookie);
    expect(ownerRestore.statusCode, ownerRestore.body).toBe(200);
    expect(ownerRestore.json().project).toMatchObject({ mainFile: "main.tex", engine: "pdflatex", latexmkrc: null, chktexEnabled: false });
  });

  it("builds the outline across included files and restores automatic project history", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "History paper" } });
    const projectId = created.json().project.id as string;
    const main = String.raw`\documentclass{article}
\begin{document}
\section{Main result}
UniqueTerm in the main document.
\input{sections/intro}
\end{document}
`;
    const intro = String.raw`\section{Introduction and
Motivation}
Another UniqueTerm appears here.
`;
    expect((await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "main.tex", content: main } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "sections/intro.tex", content: intro } })).statusCode).toBe(200);

    const versions = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } });
    expect(versions.statusCode).toBe(200);
    expect(versions.json().versions.length).toBeGreaterThanOrEqual(3);
    expect(versions.json().stats).toMatchObject({
      versionCount: expect.any(Number), ordinaryVersionCount: expect.any(Number),
      objectBytes: expect.any(Number), maxVersions: 200, maxStorageBytes: 512 * 1024 * 1024
    });
    const latestHistoryPage = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history?limit=1`, headers: { cookie } });
    expect(latestHistoryPage.statusCode).toBe(200);
    expect(latestHistoryPage.json().versions).toHaveLength(1);
    expect(latestHistoryPage.json().nextCursor).toEqual(expect.any(String));
    const olderHistoryPage = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/history?limit=1&before=${encodeURIComponent(latestHistoryPage.json().nextCursor)}`, headers: { cookie }
    });
    expect(olderHistoryPage.statusCode).toBe(200);
    expect(olderHistoryPage.json().versions[0].id).not.toBe(latestHistoryPage.json().versions[0].id);
    const crossPageComparison = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/history/${latestHistoryPage.json().versions[0].id}/file?path=main.tex&against=__previous__`,
      headers: { cookie }
    });
    expect(crossPageComparison.statusCode).toBe(200);
    expect(crossPageComparison.json()).toMatchObject({
      against: olderHistoryPage.json().versions[0].id,
      previousVersion: { id: olderHistoryPage.json().versions[0].id }
    });
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}/history?before=invalid`, headers: { cookie } })).statusCode).toBe(400);
    const selectedVersion = versions.json().versions[0];
    expect(selectedVersion.changedPaths).toContain("sections/intro.tex");
    expect(selectedVersion.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    const staleRestore = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/history/${selectedVersion.id}/restore`, headers: { cookie },
      payload: { path: "main.tex", snapshotHash: "0".repeat(64) }
    });
    expect(staleRestore.statusCode).toBe(409);
    expect(staleRestore.json()).toMatchObject({ code: "HISTORY_VERSION_CHANGED" });

    const outline = await app.inject({ method: "GET", url: `/api/projects/${projectId}/outline`, headers: { cookie } });
    expect(outline.json().outline).toEqual([
      expect.objectContaining({ path: "main.tex", line: 3, title: "Main result" }),
      expect.objectContaining({ path: "sections/intro.tex", line: 1, title: "Introduction and\nMotivation" })
    ]);
    for (const [filePath, content] of [["main.tex", main], ["sections/intro.tex", intro]]) {
      const edited = await app.inject({
        method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
        payload: { path: filePath, content: content.replace("UniqueTerm", "ChangedTerm") }
      });
      expect(edited.statusCode, edited.body).toBe(200);
    }

    const comparison = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/history/${selectedVersion.id}/file?path=main.tex`, headers: { cookie }
    });
    expect(comparison.json().historical).toContain("UniqueTerm");
    expect(comparison.json().comparison).toContain("ChangedTerm");
    const staleLabel = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie },
      payload: { label: "This label must not be applied", snapshotHash: "0".repeat(64) }
    });
    expect(staleLabel.statusCode).toBe(409);
    expect(staleLabel.json()).toMatchObject({ code: "HISTORY_VERSION_CHANGED" });
    const labeled = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie },
      payload: { label: "Before terminology update", snapshotHash: selectedVersion.snapshotHash }
    });
    expect(labeled.json().version.label).toBe("Before terminology update");
    expect(labeled.json().retentionScheduled).toBe(false);
    const olderVersion = olderHistoryPage.json().versions[0];
    const labelOlder = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/history/${olderVersion.id}`, headers: { cookie },
      payload: { label: "Early draft", snapshotHash: olderVersion.snapshotHash }
    });
    expect(labelOlder.statusCode, labelOlder.body).toBe(200);
    const namedHistoryUrl = `/api/projects/${projectId}/history?limit=1&namedOnly=1`;
    const namedPage = await app.inject({ method: "GET", url: namedHistoryUrl, headers: { cookie } });
    expect(namedPage.statusCode, namedPage.body).toBe(200);
    expect(namedPage.json()).toMatchObject({
      versions: [{ id: selectedVersion.id, label: "Before terminology update" }],
      nextCursor: expect.any(String),
      stats: { labeledVersionCount: 2, ordinaryVersionCount: expect.any(Number) }
    });
    const olderNamedPage = await app.inject({
      method: "GET", url: `${namedHistoryUrl}&before=${encodeURIComponent(namedPage.json().nextCursor)}`, headers: { cookie }
    });
    expect(olderNamedPage.statusCode, olderNamedPage.body).toBe(200);
    expect(olderNamedPage.json()).toMatchObject({
      versions: [{ id: olderVersion.id, label: "Early draft" }],
      nextCursor: null
    });
    const unlabeled = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie },
      payload: { label: null, snapshotHash: selectedVersion.snapshotHash }
    });
    expect(unlabeled.json().retentionScheduled).toBe(true);
    expect(unlabeled.json().retentionRefreshAfterMs).toBeGreaterThan(30_000);
    const remainingNamed = await app.inject({ method: "GET", url: namedHistoryUrl, headers: { cookie } });
    expect(remainingNamed.json()).toMatchObject({ versions: [{ id: olderVersion.id }], nextCursor: null });

    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "restore-target.txt", content: "restore me" }
    });
    const restoreVersions = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } });
    const restoreVersion = restoreVersions.json().versions.find((version: { changedPaths: string[] }) => version.changedPaths.includes("restore-target.txt"));
    expect(restoreVersion).toBeTruthy();
    await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/file?path=restore-target.txt`, headers: { cookie } });
    await app.inject({ method: "POST", url: `/api/projects/${projectId}/folders`, headers: { cookie }, payload: { path: "restore-target.txt" } });
    const versionsBeforeConflict = (await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } })).json().versions.length;
    const targetConflict = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/history/${restoreVersion.id}/restore`, headers: { cookie }, payload: { path: "restore-target.txt" }
    });
    expect(targetConflict.statusCode).toBe(409);
    expect(targetConflict.json()).toMatchObject({ code: "HISTORY_TARGET_CONFLICT" });
    const versionsAfterConflict = (await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } })).json().versions.length;
    expect(versionsAfterConflict).toBe(versionsBeforeConflict);
    expect(fs.readdirSync(sourceRoot(config, projectId)).some((entry) => entry.startsWith("restore-target.txt.history-") && entry.endsWith(".tmp"))).toBe(false);

    const restoredFile = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/history/${selectedVersion.id}/restore`, headers: { cookie }, payload: { path: "main.tex" }
    });
    expect(restoredFile.statusCode, restoredFile.body).toBe(200);
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "utf8")).toContain("UniqueTerm");
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "sections/intro.tex"), "utf8")).toContain("ChangedTerm");

    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "transient.txt", content: "remove on restore" } });
    const restoredProject = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/history/${selectedVersion.id}/restore`, headers: { cookie }, payload: {}
    });
    expect(restoredProject.statusCode, restoredProject.body).toBe(200);
    expect(fs.existsSync(path.join(sourceRoot(config, projectId), "transient.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "sections/intro.tex"), "utf8")).toContain("UniqueTerm");

    const suffix = randomUUID().slice(0, 8);
    const username = `history-reader-${suffix}`;
    const reader = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, displayName: "History Reader", password: "reader-password" }
    });
    const readerId = reader.json().user.id as string;
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${readerId}`, headers: { cookie }, payload: { permission: "read" } });
    const readerLogin = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "reader-password" } });
    const readerCookie = sessionCookie(readerLogin.headers);
    const readerHistory = await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie: readerCookie } });
    expect(readerHistory.statusCode).toBe(200);
    expect(readerHistory.json().stats).toBeNull();
    expect((await app.inject({ method: "POST", url: `/api/projects/${projectId}/history/${selectedVersion.id}/restore`, headers: { cookie: readerCookie }, payload: { path: "main.tex" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie: readerCookie } })).statusCode).toBe(403);

    const currentBeforeDelete = fs.readFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "utf8");
    const deletedVersion = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie } });
    expect(deletedVersion.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "main.tex"), "utf8")).toBe(currentBeforeDelete);
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}/history/${selectedVersion.id}`, headers: { cookie } })).statusCode).toBe(404);
    const clearedHistory = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/history`, headers: { cookie } });
    expect(clearedHistory.statusCode).toBe(200);
    expect(clearedHistory.json().stats).toMatchObject({ versionCount: 0, objectCount: 0, objectBytes: 0 });
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}/history`, headers: { cookie } })).json().versions).toEqual([]);
  });

  it("exposes compiler versions to signed-in users without exposing host paths", async () => {
    expect((await app.inject({ method: "GET", url: "/api/compiler/versions" })).statusCode).toBe(401);
    const username = `versions-user-${randomUUID().slice(0, 8)}`;
    await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { username, displayName: "Versions User", password: "versions-password" } });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "versions-password" } });
    const response = await app.inject({ method: "GET", url: "/api/compiler/versions", headers: { cookie: sessionCookie(login.headers) } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const tools = response.json().tools as { id: string; version: string | null }[];
    expect(tools.map(({ id }) => id)).toEqual(["texlive", "pdflatex", "xelatex", "lualatex", "latexmk", "latexdiff", "bibtex", "biber", "texcount", "chktex"]);
    expect(tools.every((tool) => Object.keys(tool).sort().join(",") === "id,version")).toBe(true);
    expect(tools.every(({ version }) => version === null || /^\d[\w.-]*$/.test(version))).toBe(true);
  });

  it("exposes operational metrics only to administrators", async () => {
    const adminMetrics = await app.inject({ method: "GET", url: "/api/health/metrics", headers: { cookie } });
    expect(adminMetrics.statusCode).toBe(200);
    expect(adminMetrics.headers["cache-control"]).toBe("no-store");
    const resourceMemory = adminMetrics.json();
    expect(["host", "container"]).toContain(resourceMemory.systemMemory.scope);
    expect(resourceMemory).toHaveProperty("texMemory.rssBytes");
    expect(resourceMemory).toHaveProperty("texMemory.processCount");
    expect(["warming", "ready", "unavailable"]).toContain(resourceMemory.cpu.status);
    expect(resourceMemory.cpu).toHaveProperty("texlitePercent");
    expect(adminMetrics.json()).toMatchObject({
      compileQueue: { concurrency: 1 },
      collaboration: expect.objectContaining({ rooms: expect.any(Number), sessions: expect.any(Number) }),
      caches: { completions: expect.any(Object), outlines: expect.any(Object) },
      durationsMs: expect.any(Object)
    });
    const username = `metrics-user-${randomUUID().slice(0, 8)}`;
    await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { username, displayName: "Metrics User", password: "metrics-password" } });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "metrics-password" } });
    const userCookie = sessionCookie(login.headers);
    expect((await app.inject({ method: "GET", url: "/api/health/metrics", headers: { cookie: userCookie } })).statusCode).toBe(403);
  });

  it("serves normalized event-loop lag through the metrics API", async () => {
    const lag = { p50Ms: 0.1, p95Ms: 0.2, maxMs: 80.5 };
    const summarize = vi.spyOn(metricSummaries, "eventLoopDelaySummary").mockReturnValue(lag);
    try {
      const response = await app.inject({ method: "GET", url: "/api/health/metrics", headers: { cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json().eventLoopDelay).toEqual(lag);
      expect(summarize).toHaveBeenCalledOnce();
    } finally { summarize.mockRestore(); }
  });

  it("initializes and commits a project locally without contacting GitHub", async () => {
    const requestsBefore = githubRequestCount;
    const create = async (name: string) => {
      const response = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().project.id as string;
    };
    const projectId = await create("Local Git history");
    const url = `/api/projects/${projectId}/git`;
    const init = (id = projectId) => app.inject({ method: "POST", url: `/api/projects/${id}/git/init`, headers: { cookie } });
    const cwd = sourceRoot(config, projectId);
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).json().status)
      .toMatchObject({ initialized: false, tokenConfigured: false, remoteUrl: null });
    expect((await app.inject({ method: "POST", url: `${url}/init` })).statusCode).toBe(401);
    expect(fs.existsSync(path.join(cwd, ".git"))).toBe(false);

    fs.mkdirSync(path.join(cwd, "figures"));
    fs.writeFileSync(path.join(cwd, "figures", "chart.pdf"), "%PDF fixture");
    fs.writeFileSync(path.join(cwd, "main.aux"), "Generated by LaTeX");
    const initialized = await init();
    expect(initialized.statusCode, initialized.body).toBe(200);
    expect(initialized.json().status).toMatchObject({ initialized: true, tokenConfigured: false, remoteUrl: null, branch: "main", latestCommit: null });
    const ignore = await app.inject({ method: "GET", url: `/api/projects/${projectId}/file?path=.gitignore`, headers: { cookie } });
    expect(ignore.json().content).toContain("*.aux");

    const makeCommit = (tag: unknown) => app.inject({ method: "POST", url: `${url}/commit`, headers: { cookie },
      payload: { message: "First local commit", tag } });
    const committed = await makeCommit("release/v1.0.0");
    expect(committed.statusCode, committed.body).toBe(201);
    expect(committed.json().status).toMatchObject({ ahead: 0, dirty: false });
    expect(committed.json().commit.tags).toEqual(["release/v1.0.0"]);
    expect((await execFileAsync("git", ["cat-file", "-t", "refs/tags/release/v1.0.0"], { cwd })).stdout.trim()).toBe("tag");
    expect((await execFileAsync("git", ["rev-parse", "refs/tags/release/v1.0.0^{}"], { cwd })).stdout.trim()).toBe(committed.json().commit.sha);
    const history = await app.inject({ method: "GET", url: `${url}/history`, headers: { cookie } });
    expect(history.json().commits).toEqual([expect.objectContaining({ message: "First local commit", tags: ["release/v1.0.0"] })]);
    const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd });
    expect(stdout.split(/\r?\n/)).toEqual(expect.arrayContaining([".gitignore", "main.tex", "figures/chart.pdf"]));
    expect(stdout).not.toContain("main.aux");
    expect((await init()).json().status.latestCommit.sha).toBe(committed.json().commit.sha);
    fs.writeFileSync(path.join(cwd, "revision.tex"), "A second revision\n");
    for (const tag of ["release/v1.0.0", "RELEASE/v1.0.0", "release", "release/v1.0.0/copy"]) {
      const rejected = await makeCommit(tag);
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json()).toMatchObject({ code: "GIT_TAG_EXISTS", tag });
    }
    for (const tag of ["bad tag", "HEAD", "-option", "bad\0tag", 42]) {
      const rejected = await makeCommit(tag);
      expect(rejected.statusCode, rejected.body).toBe(400);
      expect(rejected.json().code).toBe("GIT_TAG_INVALID");
    }
    expect((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim()).toBe(committed.json().commit.sha);
    expect((await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd })).stdout).toBe("");

    const importedProject = await create("Custom ignore rules");
    const customIgnore = path.join(sourceRoot(config, importedProject), ".gitignore");
    fs.writeFileSync(customIgnore, "my-private-drafts/\n");
    expect((await init(importedProject)).statusCode).toBe(200);
    expect(fs.readFileSync(customIgnore, "utf8")).toBe("my-private-drafts/\n");
    expect(githubRequestCount).toBe(requestsBefore);

    try {
      const configured = await app.inject({ method: "PUT", url: "/api/account/github", headers: { cookie },
        payload: { token: "github_pat_test_token_1234567890" } });
      expect(configured.statusCode).toBe(200);
      const connected = await app.inject({ method: "POST", url: `${url}/repository`, headers: { cookie },
        payload: { name: "local-git-history", private: true } });
      expect(connected.statusCode, connected.body).toBe(200);
      expect(connected.json().status).toMatchObject({ initialized: true, branch: "main", ahead: 1,
        repositoryName: "local-git-history", latestCommit: { sha: committed.json().commit.sha } });
    } finally {
      await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } });
    }
  });

  it("uses one actionable error for rejected GitHub tokens", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Git error diagnostics" } });
    const projectId = created.json().project.id as string;
    const localizedHeaders = { cookie, "accept-language": "zh-CN" };
    const getMe = () => app.inject({ method: "GET", url: "/api/me", headers: { cookie } });

    try {
      githubFailure = { pathSuffix: "/user", status: 401, message: "Bad credentials" };
      const invalidToken = await app.inject({
        method: "PUT", url: "/api/account/github", headers: localizedHeaders, payload: { token: "github_pat_expired_test_token_123456" }
      });
      expect(invalidToken.json()).toMatchObject({ code: "GIT_TOKEN_REJECTED" });
      expect(invalidToken.json().error).toContain("无效、已过期或权限不足");
      expect((await app.inject({ method: "GET", url: "/api/account/github", headers: { cookie } })).json().status)
        .toEqual({ tokenConfigured: false, githubLogin: null, gitUsername: "admin", gitEmail: "admin@texlite.com" });
      expect((await getMe()).json().user.githubTokenConfigured).toBe(false);

      githubFailure = null;
      const configured = await app.inject({
        method: "PUT", url: "/api/account/github", headers: localizedHeaders, payload: { token: "github_pat_valid_test_token_1234567890" }
      });
      expect(configured.statusCode).toBe(200);
      expect((await getMe()).json().user.githubTokenConfigured).toBe(true);
      const directory = await app.inject({ method: "GET", url: "/api/admin/users?search=admin", headers: { cookie } });
      expect(directory.json().users.find((user: { username: string }) => user.username === "admin"))
        .not.toHaveProperty("githubTokenConfigured");

      githubFailure = { pathSuffix: "/user/repos", status: 403, message: "Resource not accessible by personal access token" };
      const permissionDenied = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/git/repository`, headers: localizedHeaders,
        payload: { name: "permission-denied", private: true }
      });
      expect(permissionDenied.json()).toMatchObject({ code: "GIT_TOKEN_REJECTED" });
      expect(permissionDenied.json().error).toContain("无效、已过期或权限不足");
    } finally {
      githubFailure = null;
      await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } });
    }
    expect((await getMe()).json().user.githubTokenConfigured).toBe(false);
  });

  it("does not contact GitHub when the local backup branch is ambiguous", async () => {
    const name = "ambiguous-backup";
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } });
    const projectId = created.json().project.id as string;
    const local = { cwd: sourceRoot(config, projectId) };
    const repository = () => app.inject({ method: "POST", url: `/api/projects/${projectId}/git/repository`,
      headers: { cookie }, payload: { name } });
    await app.inject({ method: "PUT", url: "/api/account/github", headers: { cookie },
      payload: { token: "github_pat_valid_test_token_1234567890" } });
    try {
      await execFileAsync("git", ["init"], local);
      await execFileAsync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], local);
      const tree = await execFileAsync("git", ["write-tree"], local);
      const commit = await execFileAsync("git", [
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
        "commit-tree", tree.stdout.trim(), "-m", "Initial"
      ], local);
      await execFileAsync("git", ["update-ref", "refs/heads/main", commit.stdout.trim()], local);
      await execFileAsync("git", ["branch", "other"], local);
      await execFileAsync("git", ["switch", "--detach", "HEAD"], local);
      const refused = await repository();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe("GIT_BACKUP_BRANCH_NOT_FOUND");
      expect(githubCreates).not.toContain(name);

      await execFileAsync("git", ["switch", "main"], local);
      expect((await repository()).json().status).toMatchObject({ repositoryName: name, branch: "main" });
      expect(githubCreates.filter((entry) => entry === name)).toHaveLength(1);
    } finally { await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } }); }
  });

  it("resumes the same GitHub repository after origin is set but SQLite binding fails", async () => {
    const name = "retry-backup";
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name } });
    const projectId = created.json().project.id as string;
    const local = { cwd: sourceRoot(config, projectId) };
    const repository = (isPrivate: boolean) => app.inject({ method: "POST", url: `/api/projects/${projectId}/git/repository`,
      headers: { cookie }, payload: { name, private: isPrivate } });
    await app.inject({ method: "PUT", url: "/api/account/github", headers: { cookie },
      payload: { token: "github_pat_valid_test_token_1234567890" } });
    try {
      db.exec(`CREATE TEMP TRIGGER fail_git_binding BEFORE UPDATE OF remote_url ON project_git_settings
        WHEN NEW.project_id = '${projectId}' BEGIN SELECT RAISE(ABORT, 'fixture binding failure'); END`);
      try {
        expect((await repository(true)).statusCode).toBe(500);
      } finally { db.exec("DROP TRIGGER fail_git_binding"); }
      const remote = githubRepositories.get(name)!;
      expect((await execFileAsync("git", ["remote", "get-url", "origin"], local)).stdout.trim()).toBe(remote.clone_url);
      const interrupted = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
      expect(interrupted.json().status).toMatchObject({ remoteUrl: null, pendingRepository: { name, isPrivate: true } });

      // A same-name repository that doesn't match the creation proof must
      // never be adopted, even when it uses the same account and visibility.
      githubRepositories.set(name, { ...remote, description: "Unrelated repository" });
      const refused = await repository(true);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().code).toBe("GIT_REPOSITORY_NAME_TAKEN");

      githubRepositories.set(name, remote);
      const mismatched = await repository(false);
      expect(mismatched.statusCode).toBe(409);
      expect(mismatched.json()).toMatchObject({
        code: "GIT_REPOSITORY_VISIBILITY_CONFLICT", pendingRepository: { name, isPrivate: true }
      });
      const retried = await repository(true);
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json().status).toMatchObject({ remoteUrl: remote.clone_url, repositoryName: name,
        pendingRepository: null, branch: "trunk", defaultBranch: "trunk" });
      expect(githubCreates.filter((entry) => entry === name)).toHaveLength(1);
    } finally { await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } }); }
  });

  it("rejects a private retry of an older public attempt before contacting GitHub", async () => {
    const older = "older-public-backup";
    const newer = "newer-private-backup";
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Visibility retry" } });
    const projectId = created.json().project.id as string;
    const repository = (name: string, isPrivate: boolean) => app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/repository`, headers: { cookie }, payload: { name, private: isPrivate }
    });
    await app.inject({ method: "PUT", url: "/api/account/github", headers: { cookie },
      payload: { token: "github_pat_valid_test_token_1234567890" } });
    try {
      githubFailure = { pathSuffix: "/user/repos", status: 503, message: "Service unavailable" };
      expect((await repository(older, false)).statusCode).toBe(500);
      expect((await repository(newer, true)).statusCode).toBe(500);
      githubFailure = null;
      const status = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
      expect(status.json().status.pendingRepository).toEqual({ name: newer, isPrivate: true });
      const before = githubRequestCount;
      const conflict = await repository(older.toUpperCase(), true);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({
        code: "GIT_REPOSITORY_VISIBILITY_CONFLICT", pendingRepository: { name: older, isPrivate: false }
      });
      expect(githubRequestCount).toBe(before);
      expect(githubRepositories.has(older)).toBe(false);
      expect(db.prepare("SELECT remote_url FROM project_git_settings WHERE project_id = ?").get(projectId)).toEqual({ remote_url: null });

      // Continuing with the original visibility remains an explicit option.
      expect((await repository(older, false)).statusCode).toBe(200);
      expect(githubRepositories.get(older)?.private).toBe(false);
    } finally {
      githubFailure = null;
      await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } });
    }
  });

  it("manages an owner-only encrypted GitHub backup with commit, diff, checkout and push", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Git backup paper" } });
    const projectId = created.json().project.id as string;
    const initialStatus = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
    expect(initialStatus.json().status).toMatchObject({ initialized: false, tokenConfigured: false });

    const token = "github_pat_test_token_1234567890";
    const configured = await app.inject({
      method: "PUT", url: "/api/account/github", headers: { cookie }, payload: { token }
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.json().status).toMatchObject({ tokenConfigured: true, githubLogin: "texlite-owner" });
    const currentUser = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    const stored = db.prepare("SELECT token_ciphertext FROM user_github_settings WHERE user_id = ?").get(currentUser.json().user.id) as { token_ciphertext: string };
    expect(stored.token_ciphertext).not.toContain(token);
    expect(fs.statSync(path.join(root, "git-token.key")).mode & 0o777).toBe(0o600);
    const projectStatusWithAccountToken = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
    expect(projectStatusWithAccountToken.json().status).toMatchObject({ initialized: false, tokenConfigured: true, githubLogin: "texlite-owner" });

    const repository = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/repository`, headers: { cookie },
      payload: { name: "git-backup-paper", private: true }
    });
    expect(repository.statusCode).toBe(200);
    expect(repository.json().status).toMatchObject({ initialized: true, repositoryName: "git-backup-paper", branch: "trunk", defaultBranch: "trunk" });
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), ".gitignore"), "utf8")).toContain("*.fdb_latexmk");
    const initAgain = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/init`, headers: { cookie } });
    expect(initAgain.json().status).toMatchObject({ repositoryName: "git-backup-paper", branch: "trunk" });

    const conflictDirectory = path.join(sourceRoot(config, projectId), ".texlite-agent-conflicts", "task");
    fs.mkdirSync(conflictDirectory, { recursive: true });
    fs.writeFileSync(path.join(conflictDirectory, "main.tex"), "Recovery copy, not backup content");
    // Even a copy staged by an external CLI must stay out of a UI commit.
    await execFileAsync("git", ["add", "--all"], { cwd: sourceRoot(config, projectId) });
    await execFileAsync("git", ["add", "--force", "--", ".texlite-agent-conflicts/task/main.tex"], { cwd: sourceRoot(config, projectId) });

    const initialSource = String.raw`\documentclass{article}
\begin{document}
First version from the working tree.
\end{document}
`;
    const initialEdit = await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "main.tex", content: initialSource }
    });
    expect(initialEdit.statusCode).toBe(200);
    const notesDirectory = path.join(sourceRoot(config, projectId), "notes");
    fs.mkdirSync(notesDirectory);
    fs.writeFileSync(path.join(notesDirectory, "outline.md"), "Untracked outline\n");
    fs.writeFileSync(path.join(notesDirectory, "references.md"), "Untracked references\n");
    const beforeFirstCommit = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
    expect(beforeFirstCommit.json().status).toMatchObject({ initialized: true, latestCommit: null, dirty: true, changedFiles: 4, ahead: 0 });
    const initialDiff = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git/diff`, headers: { cookie } });
    expect(initialDiff.statusCode, initialDiff.body).toBe(200);
    expect(initialDiff.json()).toMatchObject({ truncated: false, omittedUntrackedFiles: 0 });
    expect(initialDiff.json().diff).toContain("+First version from the working tree.");
    expect(initialDiff.json().diff).toContain("+Untracked outline");
    expect(initialDiff.json().diff).toContain("+Untracked references");
    expect(initialDiff.json().diff).not.toContain("a/.texlite-agent-conflicts/");

    const firstCommit = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/commit`, headers: { cookie }, payload: { message: "Initial backup", tag: "v1.0.0" }
    });
    expect(firstCommit.statusCode, firstCommit.body).toBe(201);
    expect(firstCommit.json().commit).toMatchObject({ authorName: "admin", authorEmail: "admin@texlite.com", message: "Initial backup" });
    expect(firstCommit.json().status.ahead).toBe(1);
    const firstSha = firstCommit.json().commit.sha as string;
    const committedFiles = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: sourceRoot(config, projectId) });
    expect(committedFiles.stdout).not.toContain(".texlite-agent-conflicts");
    expect(fs.readFileSync(path.join(conflictDirectory, "main.tex"), "utf8")).toBe("Recovery copy, not backup content");
    expect(firstCommit.json().status.dirty).toBe(false);

    const changedSource = String.raw`\documentclass{article}
\begin{document}
Second version.
\end{document}
`;
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "main.tex", content: changedSource }
    });
    const workingDiff = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git/diff`, headers: { cookie } });
    expect(workingDiff.statusCode).toBe(200);
    expect(workingDiff.json().diff).toContain("+Second version.");
    expect(workingDiff.json()).toMatchObject({ truncated: false, omittedUntrackedFiles: 0 });
    const extraPath = (index: number) => `extra-${String(index).padStart(3, "0")}.txt`;
    for (let index = 0; index < 101; index++) {
      fs.writeFileSync(path.join(sourceRoot(config, projectId), extraPath(index)), "tiny\n");
    }
    const limitedDiff = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git/diff`, headers: { cookie } });
    expect(limitedDiff.json()).toMatchObject({ truncated: true, omittedUntrackedFiles: 1 });
    expect(limitedDiff.json().diff).toContain(extraPath(99));
    expect(limitedDiff.json().diff).not.toContain(extraPath(100));
    const secondCommit = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/commit`, headers: { cookie }, payload: { message: "Second backup" }
    });
    expect(secondCommit.statusCode).toBe(201);
    expect(secondCommit.json().status.ahead).toBe(2);
    const committedExtra = await execFileAsync("git", ["show", `HEAD:${extraPath(100)}`], { cwd: sourceRoot(config, projectId) });
    expect(committedExtra.stdout).toBe("tiny\n");

    const bare = path.join(root, "remote.git");
    const gitDir = { cwd: sourceRoot(config, projectId) };
    await execFileAsync("git", ["init", "--bare", bare]);
    await execFileAsync("git", ["remote", "set-url", "origin", bare], gitDir);
    await execFileAsync("git", ["tag", "--no-sign", "lightweight-local-only", "HEAD"], gitDir);
    const pushCommand = vi.spyOn(processTree, "spawnOwnedCommand");
    const pushed = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/push`, headers: { cookie } });
    const pushArgs = pushCommand.mock.calls.find(([, args]) => args.includes("push"))?.[1];
    pushCommand.mockRestore();
    expect(pushArgs?.slice(0, 3)).toEqual(["-c", "credential.helper=", "push"]);
    expect(pushed.statusCode).toBe(200);
    expect(pushed.json().status.ahead).toBe(0);
    const remoteBranches = await execFileAsync("git", ["for-each-ref", "--format=%(refname)", "refs/heads/"], { cwd: bare });
    expect(remoteBranches.stdout.trim()).toBe("refs/heads/trunk");
    const remoteTags = () => execFileAsync("git", ["for-each-ref", "--format=%(objecttype) %(refname:strip=2)", "refs/tags"], { cwd: bare });
    expect((await remoteTags()).stdout.trim()).toBe("tag v1.0.0");
    await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "tag", "--no-sign", "-a", "v1.1.0", "-m", "Backup"], gitDir);
    const tagsOnly = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/push`, headers: { cookie } });
    expect(tagsOnly.statusCode, tagsOnly.body).toBe(200);
    expect(tagsOnly.json().status.ahead).toBe(0);
    expect((await remoteTags()).stdout.trim().split(/\r?\n/)).toEqual(["tag v1.0.0", "tag v1.1.0"]);

    const storeBranch = db.prepare("UPDATE project_git_settings SET default_branch = ? WHERE project_id = ?");
    // Simulate older metadata that named the remote's default rather than
    // the actual branch checked out locally.
    storeBranch.run("main", projectId);
    const checkedOut = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/checkout`, headers: { cookie }, payload: { revision: firstSha, force: false }
    });
    expect(checkedOut.statusCode).toBe(200);
    expect(checkedOut.json().status).toMatchObject({ branch: null, defaultBranch: "trunk" });
    expect(db.prepare("SELECT default_branch FROM project_git_settings WHERE project_id = ?").get(projectId))
      .toEqual({ default_branch: "trunk" });
    const detachedCommit = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/commit`, headers: { cookie }, payload: { message: "Detached commit" }
    });
    expect(detachedCommit.statusCode).toBe(409);
    const detachedPush = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/push`, headers: { cookie } });
    expect(detachedPush.statusCode).toBe(409);
    const historicalFile = await app.inject({ method: "GET", url: `/api/projects/${projectId}/file?path=main.tex`, headers: { cookie } });
    expect(historicalFile.json().content).not.toContain("Second version.");

    // Reproduce the same legacy mismatch for a project already detached at
    // the time of upgrade; the sole local branch is recoverable.
    storeBranch.run("main", projectId);
    const legacyStatus = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie } });
    expect(legacyStatus.json().status).toMatchObject({ branch: null, defaultBranch: "trunk" });
    const returned = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/checkout`, headers: { cookie }, payload: { revision: null, force: false }
    });
    expect(returned.statusCode).toBe(200);
    expect(returned.json().status.branch).toBe("trunk");
    const currentFile = await app.inject({ method: "GET", url: `/api/projects/${projectId}/file?path=main.tex`, headers: { cookie } });
    expect(currentFile.json().content).toContain("Second version.");
    // Do not surface commits reachable only from another ref created by a
    // host-side tool. TexLite only shows the backup branch's timeline.
    const local = { cwd: sourceRoot(config, projectId) };
    const externalCommit = await execFileAsync("git", [
      "-c", "user.name=Backup fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false",
      "commit-tree", "HEAD^{tree}", "-m", "External ref"
    ], local);
    await execFileAsync("git", ["update-ref", "refs/heads/external", externalCommit.stdout.trim()], local);
    const backupHistory = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git/history`, headers: { cookie } });
    expect(backupHistory.json().commits.map((commit: { message: string }) => commit.message))
      .toEqual(["Second backup", "Initial backup"]);

    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: changedSource.replace("Second", "Discarded") }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "untracked.txt", content: "keep me" }
    });
    fs.mkdirSync(conflictDirectory, { recursive: true });
    fs.writeFileSync(path.join(conflictDirectory, "main.tex"), "Keep recovery on discard");
    await execFileAsync("git", ["add", "--", ".texlite-agent-conflicts"], { cwd: sourceRoot(config, projectId) });
    const discarded = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/discard`, headers: { cookie } });
    expect(discarded.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(conflictDirectory, "main.tex"), "utf8")).toBe("Keep recovery on discard");
    expect(discarded.json().status).toMatchObject({ dirty: true, restorable: false });
    const restoredFile = await app.inject({ method: "GET", url: `/api/projects/${projectId}/file?path=main.tex`, headers: { cookie } });
    expect(restoredFile.json().content).toContain("Second version.");
    expect(fs.readFileSync(path.join(sourceRoot(config, projectId), "untracked.txt"), "utf8")).toBe("keep me");

    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: changedSource.replace("Second", "Uncommitted") }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie }, payload: { path: "untracked.txt", content: "temporary" }
    });
    const refused = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/checkout`, headers: { cookie }, payload: { revision: firstSha, force: false }
    });
    expect(refused.statusCode).toBe(400);
    expect(fs.existsSync(path.join(sourceRoot(config, projectId), "untracked.txt"))).toBe(true);
    const forced = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/checkout`, headers: { cookie }, payload: { revision: firstSha, force: true }
    });
    expect(forced.statusCode).toBe(200);
    expect(fs.existsSync(path.join(sourceRoot(config, projectId), "untracked.txt"))).toBe(false);

    const readerCreated = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "git-reader", displayName: "Git Reader", password: "reader-password" }
    });
    const readerId = readerCreated.json().user.id;
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${readerId}`, headers: { cookie }, payload: { permission: "edit" } });
    const readerLogin = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "git-reader", password: "reader-password" } });
    const readerCookie = sessionCookie(readerLogin.headers);
    const forbidden = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git`, headers: { cookie: readerCookie } });
    expect(forbidden.statusCode).toBe(403);
    const forbiddenInit = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git/init`, headers: { cookie: readerCookie } });
    expect(forbiddenInit.statusCode).toBe(403);

    const removed = await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().status).toEqual({ tokenConfigured: false, githubLogin: null, gitUsername: "admin", gitEmail: "admin@texlite.com" });
  });

  it("uses the account's configured Git author identity and preserves it when the token is removed", async () => {
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    const userId = me.json().user.id as string;
    const defaults = await app.inject({ method: "GET", url: "/api/account/github", headers: { cookie } });
    expect(defaults.json().status).toMatchObject({ gitUsername: "admin", gitEmail: "admin@texlite.com" });

    const invalid = await app.inject({
      method: "PUT", url: "/api/account/github/identity", headers: { cookie },
      payload: { username: "Backup Bot", email: "not-an-email" }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe("GIT_IDENTITY_INVALID");

    const invalidControl = await app.inject({
      method: "PUT", url: "/api/account/github/identity", headers: { cookie },
      payload: { username: "Backup Bot", email: "backup\u0000@example.com" }
    });
    expect(invalidControl.statusCode).toBe(400);
    expect(invalidControl.json().code).toBe("GIT_IDENTITY_INVALID");
    expect((db.prepare("SELECT git_email FROM user_github_settings WHERE user_id = ?").get(userId) as { git_email: string | null } | undefined)?.git_email ?? null)
      .toBeNull();

    const saved = await app.inject({
      method: "PUT", url: "/api/account/github/identity", headers: { cookie },
      payload: { username: "Backup Bot", email: "backup@example.com" }
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().status).toMatchObject({ gitUsername: "Backup Bot", gitEmail: "backup@example.com" });
    expect(db.prepare("SELECT git_username, git_email FROM user_github_settings WHERE user_id = ?").get(userId))
      .toEqual({ git_username: "Backup Bot", git_email: "backup@example.com" });

    const token = "github_pat_test_token_1234567890";
    expect((await app.inject({
      method: "PUT", url: "/api/account/github", headers: { cookie }, payload: { token }
    })).statusCode).toBe(200);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Identity backup paper" } });
    const projectId = created.json().project.id as string;
    const repository = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/repository`, headers: { cookie },
      payload: { name: "identity-backup-paper", private: true }
    });
    expect(repository.statusCode).toBe(200);
    expect(repository.json().status.commitIdentity).toEqual({ name: "Backup Bot", email: "backup@example.com" });

    const hostileEnvironment = {
      GIT_AUTHOR_NAME: "Hostile Author",
      GIT_AUTHOR_EMAIL: "hostile-author@example.com",
      GIT_COMMITTER_NAME: "Hostile Committer",
      GIT_COMMITTER_EMAIL: "hostile-committer@example.com"
    };
    const previousEnvironment = Object.fromEntries(
      Object.keys(hostileEnvironment).map((key) => [key, process.env[key]])
    ) as Record<string, string | undefined>;
    Object.assign(process.env, hostileEnvironment);
    let commit: Awaited<ReturnType<typeof app.inject>>;
    try {
      commit = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/git/commit`, headers: { cookie },
        payload: { message: "Configured identity" }
      });
    } finally {
      for (const [key, value] of Object.entries(previousEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(commit.statusCode, commit.body).toBe(201);
    expect(commit.json().commit).toMatchObject({ authorName: "Backup Bot", authorEmail: "backup@example.com" });
    const committer = await execFileAsync("git", ["log", "-1", "--format=%cn%x1f%ce"], { cwd: sourceRoot(config, projectId) });
    expect(committer.stdout.trim()).toBe("Backup Bot\x1fbackup@example.com");
    const repositoryEmail = await execFileAsync("git", ["config", "--local", "--get", "user.email"], { cwd: sourceRoot(config, projectId) })
      .catch(() => ({ stdout: "" }));
    expect(repositoryEmail.stdout.trim()).toBe("");

    const removed = await app.inject({ method: "DELETE", url: "/api/account/github", headers: { cookie } });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().status).toMatchObject({
      tokenConfigured: false, gitUsername: "Backup Bot", gitEmail: "backup@example.com"
    });
    expect(db.prepare("SELECT token_ciphertext, git_username, git_email FROM user_github_settings WHERE user_id = ?").get(userId))
      .toEqual({ token_ciphertext: null, git_username: "Backup Bot", git_email: "backup@example.com" });

    // Restore the defaults used by later assertions in this suite.
    await app.inject({
      method: "PUT", url: "/api/account/github/identity", headers: { cookie },
      payload: { username: "admin", email: "admin@texlite.com" }
    });
  });

  it("does not grant project creation to new users by default", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "writer", displayName: "Writer", password: "writer-password" }
    });
    expect(createdUser.statusCode).toBe(201);
    expect(createdUser.json().user.canCreateProjects).toBe(false);
    expect(createdUser.json().user.mustChangePassword).toBe(true);
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "writer", password: "writer-password" } });
    expect(login.json().user.mustChangePassword).toBe(true);
    const writerCookie = sessionCookie(login.headers);
    const project = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: writerCookie }, payload: { name: "Not allowed" } });
    expect(project.statusCode).toBe(403);
    const granted = await app.inject({ method: "PATCH", url: `/api/admin/users/${createdUser.json().user.id}`, headers: { cookie }, payload: { canCreateProjects: true } });
    expect(granted.json().user.canCreateProjects).toBe(true);
    const allowed = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: writerCookie }, payload: { name: "Allowed" } });
    expect(allowed.statusCode).toBe(201);
  });

  it("refuses resolution changes from readers, records the actual resolver, and clears metadata on reopen", async () => {
    const reader = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "resolution-reader", displayName: "Resolution Reader", password: "reader-password" }
    });
    const readerId = reader.json().user.id as string;
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login",
      payload: { username: "resolution-reader", password: "reader-password" } });
    const readerCookie = sessionCookie(login.headers);
    const project = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Resolution attribution" } })).json().project as { id: string };
    const setPermission = (permission: "read" | "edit") => app.inject({ method: "PUT",
      url: `/api/projects/${project.id}/members/${readerId}`, headers: { cookie }, payload: { permission } });
    await setPermission("read");
    const created = await app.inject({ method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Please review." } });
    const commentId = created.json().comment.id as string;
    const empty = { resolvedById: null, resolvedByUsername: null, resolvedByDisplayName: null, resolvedAt: null };
    expect(created.json().comment).toMatchObject({ resolved: false, ...empty });
    const update = (resolved: boolean, actor = readerCookie) => app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie: actor }, payload: { resolved }
    });
    // A read-only member can neither resolve nor reopen, even their own thread.
    const ownComment = (await app.inject({ method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie: readerCookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "My own note." } })).json().comment.id as string;
    for (const [target, payload] of [[commentId, { resolved: true }], [ownComment, { resolved: true, content: "Should not be saved." }]] as const) {
      const refused = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}/comments/${target}`,
        headers: { cookie: readerCookie }, payload });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().code).toBe("COMMENT_RESOLVE_FORBIDDEN");
    }
    expect((await update(true, cookie)).statusCode).toBe(200);
    expect((await update(false)).statusCode).toBe(403);
    expect((await update(false, cookie)).statusCode).toBe(200);
    expect(db.prepare("SELECT content, resolved FROM comments WHERE id = ?").get(ownComment)).toEqual({ content: "My own note.", resolved: 0 });
    await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/comments/${ownComment}`, headers: { cookie: readerCookie } });
    await setPermission("edit");
    const load = async (scope = "path=main.tex") => (await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?${scope}`, headers: { cookie }
    })).json().comments[0];
    const confirmed = await update(true);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      resolution: { id: commentId, filePath: "main.tex", resolved: true, resolvedById: readerId,
        resolvedByUsername: "resolution-reader", resolvedByDisplayName: "Resolution Reader", resolvedAt: expect.any(String) },
      summary: { totalCount: 1, unresolvedCount: 0, filePaths: ["main.tex"] }
    });
    const resolved = await load();
    expect(resolved).toMatchObject({ resolved: true, resolvedById: readerId,
      resolvedByUsername: "resolution-reader", resolvedByDisplayName: "Resolution Reader", resolvedAt: expect.any(String) });
    expect(resolved.authorId).not.toBe(readerId);
    expect(new Date(resolved.resolvedAt).toISOString()).toBe(resolved.resolvedAt);
    expect((await load("scope=project")).resolvedAt).toBe(resolved.resolvedAt);
    expect((await update(true, cookie)).statusCode).toBe(200);
    const edited = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie },
      payload: { content: "Updated review.", expectedContent: resolved.content } });
    expect(edited.statusCode).toBe(200);
    expect(await load()).toMatchObject({ content: "Updated review.", resolvedById: readerId, resolvedAt: resolved.resolvedAt });
    const reopened = await update(false);
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({ resolution: { id: commentId, resolved: false, ...empty }, summary: { unresolvedCount: 1 } });
    expect(await load()).toMatchObject({ resolved: false, ...empty });
    expect((await update(true, cookie)).statusCode).toBe(200);
    expect(await load()).toMatchObject({ resolved: true, resolvedByUsername: "admin", resolvedAt: expect.any(String) });
    await update(false);
    await update(true);
    const beforeDeletion = await load();
    const deleted = await app.inject({ method: "DELETE", url: `/api/admin/users/${readerId}`, headers: { cookie },
      payload: { deleteProjects: false } });
    expect(deleted.statusCode).toBe(200);
    expect(await load()).toMatchObject({ resolved: true, ...empty, resolvedAt: beforeDeletion.resolvedAt });
    expect(db.prepare("SELECT resolved_by, resolved_at FROM comments WHERE id = ?").get(commentId))
      .toEqual({ resolved_by: null, resolved_at: beforeDeletion.resolvedAt });
  });

  it("creates personal @mention notifications only for project members and clears them explicitly or on resolve", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "mention-reader", displayName: "Mention Reader", password: "reader-password" }
    });
    const readerId = createdUser.json().user.id as string;
    const readerLogin = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "mention-reader", password: "reader-password" }
    });
    const readerCookie = sessionCookie(readerLogin.headers);
    const project = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Mention notifications" }
    })).json().project as { id: string };
    await app.inject({ method: "PUT", url: `/api/projects/${project.id}/members/${readerId}`, headers: { cookie }, payload: { permission: "read" } });

    const candidates = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mention-candidates`, headers: { cookie: readerCookie } });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.json().users).toEqual([{ id: expect.any(String), username: "admin", displayName: "Administrator" }]);

    const ordinaryAt = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Mail mention-reader@example.test and @nobody." }
    });
    expect(ordinaryAt.statusCode).toBe(201);
    const noMention = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions?unread=1`, headers: { cookie: readerCookie } });
    expect(noMention.json().mentions).toEqual([]);

    const mentionedComment = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Could you check this, @mention-reader?" }
    });
    const commentId = mentionedComment.json().comment.id as string;
    const unread = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions?unread=1`, headers: { cookie: readerCookie } });
    expect(unread.json().mentions).toMatchObject([{ commentId, replyId: null, filePath: "main.tex", resolved: false }]);
    const mentionId = unread.json().mentions[0].id as string;
    const inaccessibleMention = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions/${mentionId}`, headers: { cookie } });
    expect(inaccessibleMention.statusCode).toBe(404);
    const listed = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: readerCookie } });
    expect(listed.json().projects.find((entry: { id: string }) => entry.id === project.id)).toMatchObject({ unreadMentionCount: 1 });

    const countsUrl = `/api/projects/mention-counts?ids=${project.id}`;
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: { [project.id]: 1 } });
    expect((await app.inject({ url: countsUrl, headers: { cookie } })).json()).toEqual({ counts: {} });

    const removeMention = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie },
      payload: { content: "Please check this without a direct notification.", expectedContent: "Could you check this, @mention-reader?" }
    });
    expect(removeMention.statusCode).toBe(200);
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: {} });
    const resolveMention = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie },
      payload: { content: "Please check this, @mention-reader.", expectedContent: "Please check this without a direct notification." }
    });
    expect(resolveMention.statusCode).toBe(200);
    const newlyUnread = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions?unread=1`, headers: { cookie: readerCookie } });
    expect(newlyUnread.json().mentions).toHaveLength(1);
    expect(newlyUnread.json().mentions[0].id).not.toBe(mentionId);
    const staleRead = await app.inject({ method: "POST", url: `/api/projects/${project.id}/mentions/${mentionId}/read`, headers: { cookie: readerCookie } });
    expect(staleRead.json().code).toBe("MENTION_NOT_FOUND");
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: { [project.id]: 1 } });
    await app.inject({ method: "PATCH", url: `/api/projects/${project.id}/comments/${commentId}`, headers: { cookie }, payload: { resolved: true } });
    const resolvedUnread = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions?unread=1`, headers: { cookie: readerCookie } });
    expect(resolvedUnread.json().mentions).toEqual([]);

    // A fresh reply after resolving a thread is actionable again; resolving
    // only clears notifications which existed at the time of resolution.
    const replyUrl = `/api/projects/${project.id}/comments/${commentId}/replies`;
    const content = "One more detail for @mention-reader.";
    const sendReply = (submissionId: string) => app.inject({ method: "POST", url: replyUrl, headers: { cookie }, payload: { content, submissionId } });
    const submissionId = randomUUID();
    const reply = await sendReply(submissionId);
    expect(reply.statusCode).toBe(201);
    const replay = await sendReply(submissionId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().reply.id).toBe(reply.json().reply.id);
    const replyUnread = await app.inject({ method: "GET", url: `/api/projects/${project.id}/mentions?unread=1`, headers: { cookie: readerCookie } });
    expect(replyUnread.json().mentions).toMatchObject([{ commentId, replyId: reply.json().reply.id }]);
    const markAll = await app.inject({ method: "POST", url: `/api/projects/${project.id}/mentions/read-all`, headers: { cookie: readerCookie } });
    expect(markAll.json()).toMatchObject({ ok: true, changed: 1 });

    const another = await sendReply(randomUUID());
    expect(another.statusCode).toBe(201);
    expect(another.json().reply.id).not.toBe(reply.json().reply.id);
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: { [project.id]: 1 } });
    const anotherUrl = `${replyUrl}/${another.json().reply.id}`;
    const edited = await app.inject({ method: "PATCH", url: anotherUrl, headers: { cookie }, payload: { content: "No longer a direct request", expectedContent: content } });
    expect(edited.statusCode).toBe(200);
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: {} });

    expect((await app.inject({ method: "DELETE", url: `${replyUrl}/${reply.json().reply.id}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await sendReply(submissionId)).json().code).toBe("REPLY_NOT_FOUND");

    await sendReply(randomUUID());
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: { [project.id]: 1 } });
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/members/${readerId}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: countsUrl, headers: { cookie: readerCookie } })).json()).toEqual({ counts: {} });
  });

  it("requires ASCII for new usernames and routes legacy mentions like login", async () => {
    for (const username of ["Änne", "用户", "alice+bob", "alice bob", "period-reader."]) {
      const result = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { username, password: "reader-password" } });
      expect(result.statusCode).toBe(400);
      expect(result.json().code).toBe("USERNAME_INVALID");
    }
    const created = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "ascii_reader-1.lab", displayName: "中文显示名", password: "reader-password" } });
    expect(created.statusCode).toBe(201);
    const project = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Legacy username mentions" } })).json().project;
    const endpoint = `/api/projects/${project.id}`;
    const passwordHash = await hashPassword("reader-password");
    const legacyCookies: string[] = [];
    for (const [username, displayName] of [["Änne", "A First"], ["änne", "Z Second"], ["period-reader", "Plain"], ["period-reader.", "Legacy dotted"]]) {
      const id = randomUUID();
      db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'user', ?)")
        .run(id, username, displayName, passwordHash, new Date().toISOString());
      const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "reader-password" } });
      expect(login.statusCode).toBe(200);
      legacyCookies.push(sessionCookie(login.headers));
      expect((await app.inject({ method: "PUT", url: `${endpoint}/members/${id}`, headers: { cookie }, payload: { permission: "read" } })).statusCode).toBe(200);
    }
    const post = (content: string) => app.inject({ method: "POST", url: `${endpoint}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content } });
    const read = async () => Promise.all(legacyCookies.map(async (cookie) =>
      (await app.inject({ url: `${endpoint}/mentions?unread=1`, headers: { cookie } })).json().mentions.length));
    expect((await post("@ÄNNE please check")).statusCode).toBe(201);
    expect((await post("Please ask @period-reader.")).statusCode).toBe(201);
    expect(await read()).toEqual([1, 0, 1, 0]);
    expect((await post("Please ask @{period-reader.}.")).statusCode).toBe(201);
    expect(await read()).toEqual([1, 0, 1, 1]);
  });

  it("lists a readable project-wide comment review with source paths and replies", async () => {
    const reader = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "comment-review-reader", displayName: "Comment Review Reader", password: "reader-password" }
    });
    const readerLogin = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login",
      payload: { username: "comment-review-reader", password: "reader-password" }
    });
    const readerCookie = sessionCookie(readerLogin.headers);
    const project = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Comment review scope" }
    })).json().project as { id: string };
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/members/${reader.json().user.id}`, headers: { cookie },
      payload: { permission: "read" }
    });
    const chapterSource = "\\section{Introduction}\nA reviewed paragraph.\n";
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "chapters/intro.tex", content: chapterSource }
    });
    const rootComment = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Review the root." }
    });
    const chapterComment = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "chapters/intro.tex", startOffset: 0, endOffset: 8, content: "Review the chapter." }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${chapterComment.json().comment.id}/replies`, headers: { cookie },
      payload: { content: "A reply in the chapter thread." }
    });
    await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}/comments/${chapterComment.json().comment.id}`, headers: { cookie },
      payload: { resolved: true }
    });

    const projectComments = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?scope=project`, headers: { cookie: readerCookie }
    });
    expect(projectComments.statusCode).toBe(200);
    expect(projectComments.json().summary).toEqual({ totalCount: 2, unresolvedCount: 1, filePaths: ["chapters/intro.tex", "main.tex"] });
    expect(projectComments.json().comments).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: rootComment.json().comment.id, filePath: "main.tex", replies: [] }),
      expect.objectContaining({ id: chapterComment.json().comment.id, filePath: "chapters/intro.tex", resolved: true, replies: [expect.objectContaining({ content: "A reply in the chapter thread." })] })
    ]));
    const fileComments = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?path=main.tex`, headers: { cookie: readerCookie }
    });
    expect(fileComments.statusCode).toBe(200);
    expect(fileComments.json().summary).toEqual(projectComments.json().summary);
    expect(fileComments.json().comments).toEqual([expect.objectContaining({ id: rootComment.json().comment.id, filePath: "main.tex" })]);
    const conflictingScope = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?scope=project&path=main.tex`, headers: { cookie: readerCookie }
    });
    expect(conflictingScope.statusCode).toBe(400);
    expect(conflictingScope.json()).toMatchObject({ code: "REQUEST_INVALID" });
  });

  it("orders project comments by the configured root's expanded source and updates that order after root changes", async () => {
    const project = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Manuscript comment order" }
    })).json().project as { id: string };
    const sources = new Map([
      ["main.tex", "\\documentclass{article}\nRoot before\n\\input{z-intro}\nRoot middle\n\\include{a-method}\nRoot after\n"],
      ["alternate.tex", "\\documentclass{article}\n\\input{a-method}\n\\input{z-intro}\n"],
      ["z-intro.tex", "Intro before\n\\input{nested}\nIntro after\n"],
      ["nested.tex", "Nested note\n"], ["a-method.tex", "Method note\n"], ["aaa-orphan.tex", "Unreferenced note\n"]
    ]);
    for (const [filePath, content] of sources) {
      expect((await app.inject({
        method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie }, payload: { path: filePath, content }
      })).statusCode).toBe(200);
    }
    const notes = [
      ["main.tex", "Root before"], ["z-intro.tex", "Intro before"], ["nested.tex", "Nested note"],
      ["z-intro.tex", "Intro after"], ["main.tex", "Root middle"], ["a-method.tex", "Method note"],
      ["main.tex", "Root after"], ["aaa-orphan.tex", "Unreferenced note"]
    ];
    const noteIds = new Map<string, string>();
    for (const [filePath, marker] of [...notes].reverse()) {
      const startOffset = sources.get(filePath)!.indexOf(marker);
      const added = await app.inject({
        method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
        payload: { path: filePath, startOffset, endOffset: startOffset + marker.length, content: marker }
      });
      expect(added.statusCode).toBe(201);
      expect(added.json().comment).not.toHaveProperty("sourceOrder");
      noteIds.set(marker, added.json().comment.id);
    }
    const firstReply = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${noteIds.get("Intro before")}/replies`, headers: { cookie },
      payload: { content: "Earlier reply" }
    });
    const secondReply = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${noteIds.get("Intro before")}/replies`, headers: { cookie },
      payload: { content: "Later reply" }
    });
    expect(firstReply.statusCode).toBe(201); expect(secondReply.statusCode).toBe(201);
    const review = await app.inject({ method: "GET", url: `/api/projects/${project.id}/comments?scope=project`, headers: { cookie } });
    expect(review.statusCode).toBe(200);
    expect(review.json().comments.map((item: { content: string }) => item.content)).toEqual(notes.map(([, marker]) => marker));
    expect(review.json().comments.map((item: { sourceOrder: number }) => item.sourceOrder)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(review.json().comments[1].replies.map((item: { content: string }) => item.content)).toEqual(["Earlier reply", "Later reply"]);

    // Merely opening another file never changes the configured ordering root.
    const file = await app.inject({ method: "GET", url: `/api/projects/${project.id}/comments?path=z-intro.tex`, headers: { cookie } });
    expect(file.statusCode).toBe(200);
    expect(file.json().comments.every((item: object) => !("sourceOrder" in item))).toBe(true);
    const sameRoot = await app.inject({ method: "GET", url: `/api/projects/${project.id}/comments?scope=project`, headers: { cookie } });
    expect(sameRoot.json().comments.map((item: { content: string }) => item.content)).toEqual(notes.map(([, marker]) => marker));

    const signal = vi.spyOn(CollaborationService.prototype, "signalComments");
    try {
      const settings = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie }, payload: { mainFile: "alternate.tex" } });
      expect(settings.statusCode).toBe(200);
      expect(signal).toHaveBeenCalledWith(project.id);
    } finally { signal.mockRestore(); }
    const changedRoot = await app.inject({ method: "GET", url: `/api/projects/${project.id}/comments?scope=project`, headers: { cookie } });
    expect(changedRoot.statusCode).toBe(200);
    expect(changedRoot.json().comments.map((item: { content: string }) => item.content)).toEqual([
      "Method note", "Intro before", "Nested note", "Intro after", "Unreferenced note", "Root before", "Root middle", "Root after"
    ]);
  });

  it("keeps project comment counts consistent across the dashboard and files without source includes", async () => {
    const project = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Bibliography comments" }
    })).json().project as { id: string };
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "custom.bib", content: "@book{example, title={Example}}" }
    });
    const commentIds: string[] = [];
    for (const filePath of ["main.tex", "main.tex", "custom.bib"]) {
      const added = await app.inject({
        method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
        payload: { path: filePath, startOffset: 0, endOffset: 0, content: "Review this file." }
      });
      expect(added.statusCode).toBe(201);
      commentIds.push(added.json().comment.id);
    }
    // Replies must not inflate the number of unresolved discussions.
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${commentIds[2]}/replies`, headers: { cookie },
      payload: { content: "A reply." }
    });
    for (const [unresolved, resolve] of [[3, false], [2, true]] as const) {
      if (resolve) await app.inject({
        method: "PATCH", url: `/api/projects/${project.id}/comments/${commentIds[2]}`, headers: { cookie },
        payload: { resolved: true }
      });
      const fileComments = await app.inject({
        method: "GET", url: `/api/projects/${project.id}/comments?path=main.tex`, headers: { cookie }
      });
      expect(fileComments.json().comments).toHaveLength(2);
      expect(fileComments.json().summary).toEqual({ totalCount: 3, unresolvedCount: unresolved, filePaths: ["custom.bib", "main.tex"] });
      const projectComments = await app.inject({
        method: "GET", url: `/api/projects/${project.id}/comments?scope=project`, headers: { cookie }
      });
      expect(projectComments.json().comments).toHaveLength(3);
      expect(projectComments.json().summary).toEqual(fileComments.json().summary);
      const listed = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
      expect(listed.json().projects.find((item: { id: string }) => item.id === project.id))
        .toMatchObject({ commentCount: 3, unresolvedCommentCount: unresolved });
    }
  });

  it("allows only authors to edit or delete their comments and replies", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "comment-reader", displayName: "Comment Reader", password: "reader-password" }
    });
    const readerId = createdUser.json().user.id;
    const login = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "comment-reader", password: "reader-password" }
    });
    const readerCookie = sessionCookie(login.headers);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Authored comments" } });
    const projectId = created.json().project.id;
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${readerId}`, headers: { cookie }, payload: { permission: "read" }
    });
    const beforePrivateTag = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    const readerTagResponse = await app.inject({
      method: "POST", url: "/api/tags", headers: { cookie: readerCookie },
      payload: { name: "Private review", color: "orange" }
    });
    const adminSameNameTag = await app.inject({
      method: "POST", url: "/api/tags", headers: { cookie },
      payload: { name: "Private review", color: "blue" }
    });
    expect(readerTagResponse.statusCode).toBe(201);
    expect(adminSameNameTag.statusCode).toBe(201);
    expect(readerTagResponse.json().tag.id).not.toBe(adminSameNameTag.json().tag.id);
    const readerTagged = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/tags`, headers: { cookie: readerCookie },
      payload: { tagId: readerTagResponse.json().tag.id }
    });
    expect(readerTagged.statusCode).toBe(201);
    expect(readerTagged.json().project.tags).toEqual([expect.objectContaining({ name: "Private review", color: "orange" })]);
    const readerProject = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie: readerCookie } });
    const adminProject = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(readerProject.json().project.tags).toHaveLength(1);
    expect(adminProject.json().project.tags).toEqual([]);
    expect(adminProject.json().project.updatedAt).toBe(beforePrivateTag.json().project.updatedAt);
    const readerTags = await app.inject({ method: "GET", url: "/api/tags", headers: { cookie: readerCookie } });
    const adminTags = await app.inject({ method: "GET", url: "/api/tags", headers: { cookie } });
    expect(readerTags.json().tags).toContainEqual(readerTagResponse.json().tag);
    expect(readerTags.json().tags).not.toContainEqual(adminSameNameTag.json().tag);
    expect(adminTags.json().tags).toContainEqual(adminSameNameTag.json().tag);
    expect(adminTags.json().tags).not.toContainEqual(readerTagResponse.json().tag);
    const comment = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Administrator comment" }
    });
    const commentId = comment.json().comment.id;
    const reply = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments/${commentId}/replies`, headers: { cookie },
      payload: { content: "Administrator reply" }
    });
    const replyId = reply.json().reply.id;

    const readerComment = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: readerCookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Read member comment" }
    });
    expect(readerComment.statusCode).toBe(201);
    expect(readerComment.json().comment).toMatchObject({ authorUsername: "comment-reader", content: "Read member comment" });
    const readerReply = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments/${commentId}/replies`, headers: { cookie: readerCookie },
      payload: { content: "Read member reply" }
    });
    expect(readerReply.statusCode).toBe(201);
    expect(readerReply.json().reply).toMatchObject({ authorUsername: "comment-reader", content: "Read member reply" });

    for (const request of [
      { method: "PATCH", url: `/api/projects/${projectId}/comments/${commentId}`, payload: { content: "Overwritten" } },
      { method: "DELETE", url: `/api/projects/${projectId}/comments/${commentId}` },
      { method: "PATCH", url: `/api/projects/${projectId}/comments/${commentId}/replies/${replyId}`, payload: { content: "Overwritten" } },
      { method: "DELETE", url: `/api/projects/${projectId}/comments/${commentId}/replies/${replyId}` }
    ] as const) {
      const response = await app.inject({ ...request, headers: { cookie: readerCookie } });
      expect(response.statusCode).toBe(403);
    }
    const unchanged = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie: readerCookie }
    });
    expect(unchanged.json().comments[0]).toMatchObject({
      content: "Administrator comment", replies: [
        { content: "Administrator reply" }, { content: "Read member reply" }
      ]
    });

    const successfulRunId = randomUUID();
    const compiledAt = new Date(Date.now() - 1_000).toISOString();
    db.prepare(`INSERT INTO compile_runs
      (id, project_id, requested_by, main_file, status, log, created_at, finished_at)
      VALUES (?, ?, ?, 'main.tex', 'succeeded', 'Successful compile', ?, ?)`)
      .run(successfulRunId, projectId, comment.json().comment.authorId, compiledAt, compiledAt);
    const failedRunId = randomUUID();
    const failedAt = new Date().toISOString();
    db.prepare(`INSERT INTO compile_runs
      (id, project_id, requested_by, main_file, status, log, created_at, finished_at)
      VALUES (?, ?, ?, 'main.tex', 'failed', 'Latest compile failed', ?, ?)`)
      .run(failedRunId, projectId, comment.json().comment.authorId, failedAt, failedAt);
    const snapshot = await captureCompileSnapshot(config, projectId, successfulRunId, {
      mainFile: "main.tex", engine: "pdflatex", latexmkrc: null, extraArgs: []
    });
    const pdf = path.join(snapshot.outputDir, "main.pdf");
    fs.writeFileSync(pdf, "%PDF-1.4\nretained\n");
    // Attribute the actual PDF even if the project's engine or the latest run differs.
    fs.writeFileSync(path.join(snapshot.outputDir, "main.log"), "This is LuaHBTeX, Version 1.24.0\n");
    publishCompileArtifacts(config, projectId, snapshot, {
      ok: true, log: "Successful compile", diagnostics: { warnings: [], errors: [] }, pdfPath: pdf, synctexPath: null
    });
    const latestCompile = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/compile/latest`, headers: { cookie: readerCookie }
    });
    expect(latestCompile.statusCode).toBe(200);
    expect(latestCompile.json()).toMatchObject({
      hasPdf: true,
      pdfUrl: `/api/projects/${projectId}/pdf?mainFile=main.tex&run=${successfulRunId}`,
      pdfEngine: "lualatex",
      latestRun: { id: failedRunId, status: "failed", log: "Latest compile failed" }
    });
    const retainedPdf = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/pdf`, headers: { cookie: readerCookie }
    });
    expect(retainedPdf.statusCode).toBe(200);
    expect(retainedPdf.headers["content-type"]).toContain("application/pdf");
    const versionedPdf = await app.inject({
      method: "GET", url: latestCompile.json().pdfUrl, headers: { cookie: readerCookie }
    });
    expect(versionedPdf.statusCode).toBe(200);
    expect(versionedPdf.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect((await app.inject({
      method: "GET", url: `/api/projects/${projectId}/pdf?run=1790000000000`, headers: { cookie: readerCookie }
    })).statusCode).toBe(404);
  });

  it("imports ZIP projects and manages colored tags", async () => {
    const archive = makeZip({
      "paper/draft.tex": "Draft document",
      "paper/main.tex": String.raw`\documentclass{article}\begin{document}Imported\end{document}`,
      "paper/refs.bib": ""
    });
    const multipart = multipartBody("paper.zip", archive);
    const imported = await app.inject({
      method: "POST", url: "/api/projects/import?name=Imported%20Paper", headers: {
        cookie, "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(imported.statusCode, imported.body).toBe(201);
    const project = imported.json().project;
    expect(projectIconColors).toContain(project.iconColor);
    expect(project).toMatchObject({ name: "Imported Paper", mainFile: "main.tex" });
    const files = await app.inject({ method: "GET", url: `/api/projects/${project.id}/files`, headers: { cookie } });
    expect(files.json().files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining(["draft.tex", "main.tex", "refs.bib"]));

    const createdTag = await app.inject({
      method: "POST", url: "/api/tags", headers: { cookie }, payload: { name: "Research", color: "purple" }
    });
    expect(createdTag.statusCode).toBe(201);
    const tag = createdTag.json().tag;
    const catalog = await app.inject({ method: "GET", url: "/api/tags", headers: { cookie } });
    expect(catalog.json().tags).toContainEqual(tag);

    // Add a comment to the project
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 5, content: "Draft note" }
    });

    const tagged = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/tags`, headers: { cookie }, payload: { tagId: tag.id }
    });
    expect(tagged.statusCode).toBe(201);
    expect(tagged.json().tags[0]).toMatchObject({ name: "Research", color: "purple" });
    expect(tagged.json().project).toMatchObject({ commentCount: 1, unresolvedCommentCount: 1 });
    const projects = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(projects.json().projects.find((item: { id: string }) => item.id === project.id)).toMatchObject({
      ownerUsername: "admin", lastModifiedUsername: "admin", tags: [{ name: "Research" }],
      commentCount: 1, unresolvedCommentCount: 1
    });

    const renamed = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie }, payload: { name: "Renamed Paper" }
    });
    expect(renamed.json().project).toMatchObject({
      name: "Renamed Paper", lastModifiedUsername: "admin",
      commentCount: 1, unresolvedCommentCount: 1
    });

    const untagged = await app.inject({
      method: "DELETE", url: `/api/projects/${project.id}/tags/${tag.id}`, headers: { cookie }
    });
    expect(untagged.statusCode).toBe(200);
    expect(untagged.json().project).toMatchObject({
      commentCount: 1, unresolvedCommentCount: 1
    });

    const download = await app.inject({ method: "GET", url: `/api/projects/${project.id}/download`, headers: { cookie } });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-type"]).toContain("application/zip");
    expect(download.headers["content-disposition"]).toContain("Renamed%20Paper.zip");
    expect(download.rawPayload.subarray(0, 2).toString()).toBe("PK");
  });

  it("keeps an imported latexmkrc disabled until selected and clears it when deleted", async () => {
    const archive = makeZip({
      "paper/main.tex": String.raw`\documentclass{article}\begin{document}Imported\end{document}`,
      "paper/.latexmkrc": "$silent = 1;\n"
    });
    const multipart = multipartBody("paper.zip", archive);
    const imported = await app.inject({
      method: "POST", url: "/api/projects/import?name=RC%20project", headers: {
        cookie, "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(imported.statusCode, imported.body).toBe(201);
    const projectId = imported.json().project.id as string;
    expect(imported.json().project.latexmkrc).toBeNull();
    const files = await app.inject({ method: "GET", url: `/api/projects/${projectId}/files`, headers: { cookie } });
    expect(files.json().files).toContainEqual(expect.objectContaining({ path: ".latexmkrc", type: "file" }));

    const enabled = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { latexmkrc: ".latexmkrc" }
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().project.latexmkrc).toBe(".latexmkrc");

    const disabled = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { latexmkrc: null }
    });
    expect(disabled.json().project.latexmkrc).toBeNull();
    expect(fs.existsSync(path.join(sourceRoot(config, projectId), ".latexmkrc"))).toBe(true);
    await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { latexmkrc: ".latexmkrc" }
    });

    const deleted = await app.inject({
      method: "DELETE", url: `/api/projects/${projectId}/file?path=.latexmkrc`, headers: { cookie }
    });
    expect(deleted.statusCode).toBe(200);
    const project = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(project.json().project.latexmkrc).toBeNull();
  });

  it("manages a private tag catalog without deleting associated projects", async () => {
    const firstProject = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Tag catalog first" }
    })).json().project;
    const secondProject = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Tag catalog second" }
    })).json().project;
    const tagName = `Catalog ${randomUUID().slice(0, 8)}`;
    const created = await app.inject({
      method: "POST", url: "/api/tags", headers: { cookie }, payload: { name: tagName, color: "blue" }
    });
    expect(created.statusCode).toBe(201);
    const tag = created.json().tag as { id: string; name: string; color: string };

    for (const project of [firstProject, secondProject]) {
      const assigned = await app.inject({
        method: "POST", url: `/api/projects/${project.id}/tags`, headers: { cookie }, payload: { tagId: tag.id }
      });
      expect(assigned.statusCode).toBe(201);
    }

    const catalog = await app.inject({ method: "GET", url: "/api/tags/management", headers: { cookie } });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().tags).toContainEqual(expect.objectContaining({ ...tag, projectCount: 2 }));

    const renamed = await app.inject({
      method: "PATCH", url: `/api/tags/${tag.id}`, headers: { cookie }, payload: { name: `${tagName} revised`, color: "orange" }
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().tag).toMatchObject({ id: tag.id, name: `${tagName} revised`, color: "orange" });
    const firstAfterRename = await app.inject({ method: "GET", url: `/api/projects/${firstProject.id}`, headers: { cookie } });
    expect(firstAfterRename.json().project.tags).toEqual([expect.objectContaining({ id: tag.id, name: `${tagName} revised`, color: "orange" })]);

    const duplicateName = await app.inject({
      method: "POST", url: "/api/tags", headers: { cookie }, payload: { name: `${tagName} revised`, color: "purple" }
    });
    expect(duplicateName.statusCode).toBe(409);
    expect(duplicateName.json()).toMatchObject({ code: "TAG_NAME_EXISTS" });

    const otherUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: `tag-manager-${randomUUID().slice(0, 8)}`, displayName: "Tag Manager", password: "reader-password" }
    });
    const otherLogin = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: otherUser.json().user.username, password: "reader-password" }
    });
    const otherCookie = sessionCookie(otherLogin.headers);
    const otherEdit = await app.inject({
      method: "PATCH", url: `/api/tags/${tag.id}`, headers: { cookie: otherCookie }, payload: { name: "Not allowed", color: "red" }
    });
    expect(otherEdit.statusCode).toBe(404);
    expect(otherEdit.json()).toMatchObject({ code: "TAG_NOT_FOUND" });

    const deleted = await app.inject({ method: "DELETE", url: `/api/tags/${tag.id}`, headers: { cookie } });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deletedId: tag.id, projectCount: 2 });
    const catalogAfterDelete = await app.inject({ method: "GET", url: "/api/tags/management", headers: { cookie } });
    expect(catalogAfterDelete.json().tags).not.toContainEqual(expect.objectContaining({ id: tag.id }));

    for (const project of [firstProject, secondProject]) {
      const stillThere = await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } });
      expect(stillThere.statusCode).toBe(200);
      expect(stillThere.json().project.tags).toEqual([]);
    }
  });

  it("deletes a project together with its source files and history", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Disposable" } });
    const project = created.json().project;
    const historyDirectory = path.join(config.projectsDir, project.id, "output", ".texlite", "history");
    expect(fs.existsSync(path.join(config.projectsDir, project.id, "source", "main.tex"))).toBe(true);
    expect(fs.existsSync(historyDirectory)).toBe(true);
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(project.id) as { count: number }).count).toBeGreaterThan(0);
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_state WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(1);
    const deleted = await app.inject({ method: "DELETE", url: `/api/projects/${project.id}`, headers: { cookie } });
    expect(deleted.statusCode).toBe(200);
    expect(fs.existsSync(path.join(config.projectsDir, project.id))).toBe(false);
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_state WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(0);
    const missing = await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } });
    expect(missing.statusCode).toBe(404);
  });

  it("keeps a durable cleanup job when the deleted project directory is locked", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Fail Delete Project" }
    });
    const projectId = created.json().project.id as string;
    expect((db.prepare("SELECT COUNT(*) AS count FROM projects WHERE id = ?").get(projectId) as { count: number }).count).toBe(1);

    const originalRename = fs.renameSync.bind(fs);
    const originalRm = fs.rmSync.bind(fs);
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (String(oldPath).includes(projectId)) throw Object.assign(new Error("simulated EBUSY"), { code: "EBUSY" });
      return originalRename(oldPath, newPath);
    });
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation((targetPath, options) => {
      if (String(targetPath).includes(projectId)) throw Object.assign(new Error("simulated EPERM"), { code: "EPERM" });
      return originalRm(targetPath, options as any);
    });

    try {
      const deleteAttempt = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}`, headers: { cookie } });
      expect(deleteAttempt.statusCode).toBe(200);
      expect(db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)).toBeUndefined();
      expect(db.prepare("SELECT project_id FROM pending_project_deletions WHERE project_id = ?").get(projectId))
        .toEqual({ project_id: projectId });
      expect(fs.existsSync(sourceRoot(config, projectId))).toBe(true);
    } finally {
      renameSpy.mockRestore();
      rmSpy.mockRestore();
    }
    const missing = await app.inject({ method: "GET", url: "/api/projects/" + projectId, headers: { cookie } });
    expect(missing.statusCode).toBe(404);
  });

  it("does not grant administrators access to unshared projects", async () => {
    const suffix = randomUUID().slice(0, 8);
    const username = `private-owner-${suffix}`;
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username, displayName: "Private Owner", password: "owner-password", canCreateProjects: true }
    });
    expect(createdUser.statusCode).toBe(201);
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password: "owner-password" } });
    const ownerCookie = sessionCookie(login.headers);
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: ownerCookie }, payload: { name: "Administrator privacy" }
    });
    const projectId = created.json().project.id as string;

    const catalog = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().projects).not.toContainEqual(expect.objectContaining({ id: projectId }));
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}/files`, headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}`, headers: { cookie } })).statusCode).toBe(404);

    const administrator = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    const administratorId = administrator.json().user.id as string;
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${administratorId}`, headers: { cookie: ownerCookie }, payload: { permission: "read" }
    })).statusCode).toBe(200);
    const shared = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(shared.statusCode).toBe(200);
    expect(shared.json().project).toMatchObject({ id: projectId, permission: "read" });
    const sharedCatalog = await app.inject({ method: "GET", url: "/api/projects", headers: { cookie } });
    expect(sharedCatalog.json().projects).toContainEqual(expect.objectContaining({ id: projectId, permission: "read" }));
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}`, headers: { cookie } })).statusCode).toBe(403);
  });

  it("rejects invalid member permissions without granting access or changing an existing grant", async () => {
    const user = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: {
      username: "invalid-grant-member", displayName: "Member", password: "member-password"
    } });
    expect(user.statusCode).toBe(201);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Permission validation" } });
    expect(created.statusCode).toBe(201);
    const members = `/api/projects/${created.json().project.id}/members`;
    const change = (payload?: Record<string, unknown>) => app.inject({
      method: "PUT", url: `${members}/${user.json().user.id}`, headers: { cookie }, payload
    });
    const list = async () => (await app.inject({ method: "GET", url: members, headers: { cookie } })).json().members;

    expect((await change({})).statusCode).toBe(400);
    expect(await list()).toEqual([]);
    expect((await change({ permission: "edit" })).statusCode).toBe(200);
    for (const payload of [undefined, {}, { permission: "owner" }, { permission: "typo" }, { permission: null }]) {
      const response = await change(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe("REQUEST_INVALID");
    }
    expect(await list()).toMatchObject([{ id: user.json().user.id, permission: "edit" }]);
  });

  it("transfers ownership while retaining the former owner as an editor", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "project-recipient", displayName: "Project Recipient", password: "recipient-password" }
    });
    const recipient = createdUser.json().user;
    expect(recipient.canCreateProjects).toBe(false);
    const recipientLogin = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "project-recipient", password: "recipient-password" }
    });
    const recipientCookie = sessionCookie(recipientLogin.headers);
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    const formerOwnerId = me.json().user.id as string;
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Transferred paper" } });
    const project = created.json().project;
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/members/${recipient.id}`, headers: { cookie }, payload: { permission: "read" }
    });
    const historyCount = (db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(project.id) as { count: number }).count;
    const timestamp = new Date().toISOString();
    db.prepare(`INSERT INTO user_github_settings
      (user_id, token_ciphertext, github_login, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET token_ciphertext = excluded.token_ciphertext,
        github_login = excluded.github_login, updated_at = excluded.updated_at`)
      .run(formerOwnerId, "former-owner-token", "former-owner", timestamp, timestamp);

    // Add a comment to the project
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 5, content: "Transfer note" }
    });

    const transferred = await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/owner`, headers: { cookie }, payload: { userId: recipient.id }
    });
    expect(transferred.statusCode).toBe(200);
    expect(transferred.json().project.ownerId).toBe(recipient.id);
    expect(transferred.json().project).toMatchObject({ commentCount: 1, unresolvedCommentCount: 1, sharedMemberCount: 1 });
    const recipientProject = await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie: recipientCookie } });
    expect(recipientProject.json().project).toMatchObject({ ownerId: recipient.id, permission: "owner" });
    expect(db.prepare("SELECT permission FROM project_members WHERE project_id = ? AND user_id = ?").get(project.id, formerOwnerId)).toEqual({ permission: "edit" });
    expect(db.prepare("SELECT permission FROM project_members WHERE project_id = ? AND user_id = ?").get(project.id, recipient.id)).toBeUndefined();
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(project.id) as { count: number }).count).toBe(historyCount);
    expect(db.prepare("SELECT token_ciphertext, github_login FROM user_github_settings WHERE user_id = ?").get(formerOwnerId)).toEqual({
      token_ciphertext: "former-owner-token", github_login: "former-owner"
    });
    const transferredGitStatus = await app.inject({ method: "GET", url: `/api/projects/${project.id}/git`, headers: { cookie: recipientCookie } });
    expect(transferredGitStatus.json().status).toMatchObject({ tokenConfigured: false, githubLogin: null });
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/owner`, headers: { cookie }, payload: { userId: formerOwnerId }
    })).statusCode).toBe(403);
  });

  it("deletes a user's owned projects together with their histories", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "disposable-owner", displayName: "Disposable Owner", password: "owner-password", canCreateProjects: true }
    });
    const ownerId = createdUser.json().user.id as string;
    const ownerLogin = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "disposable-owner", password: "owner-password" }
    });
    const ownerCookie = sessionCookie(ownerLogin.headers);
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: ownerCookie }, payload: { name: "Delete with owner" }
    });
    const projectId = created.json().project.id as string;
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(projectId) as { count: number }).count).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(config.projectsDir, projectId, "output", ".texlite", "history"))).toBe(true);

    const deleted = await app.inject({
      method: "DELETE", url: `/api/admin/users/${ownerId}`, headers: { cookie }, payload: { deleteProjects: true }
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ ok: true, deletedProjects: 1 });
    expect(fs.existsSync(path.join(config.projectsDir, projectId))).toBe(false);
    expect(db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId)).toBeUndefined();
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_versions WHERE project_id = ?").get(projectId) as { count: number }).count).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS count FROM project_history_state WHERE project_id = ?").get(projectId) as { count: number }).count).toBe(0);
  });

  it("retries a locked directory after restart without skipping other deleted projects", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-delete-retry-"));
    const isolatedConfig = createTestConfig(directory);
    const owner = randomUUID(), first = randomUUID(), second = randomUUID(), kept = randomUUID(), admin = randomUUID();
    const timestamp = new Date().toISOString();
    let instance: FastifyInstance | undefined;
    let database = openDatabase(isolatedConfig);
    try {
      const users = database.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)");
      users.run(admin, "cleanup-admin", "Admin", await hashPassword("administrator password"), "admin", timestamp);
      users.run(owner, "cleanup-owner", "Owner", "unused", "user", timestamp);
      const insert = database.prepare("INSERT INTO projects (id, owner_id, name, main_file, engine, created_at, updated_at) VALUES (?, ?, ?, 'main.tex', 'xelatex', ?, ?)");
      for (const id of [first, second, kept]) {
        insert.run(id, id === kept ? admin : owner, id, timestamp, timestamp);
        createProjectFiles(isolatedConfig, id);
      }
      const lockedDirectory = path.join(isolatedConfig.projectsDir, first);
      const locked = Object.assign(new Error("fixture sharing violation"), { code: "EBUSY" });
      const rename = fs.renameSync, rm = fs.rmSync;
      instance = await buildApp(isolatedConfig, database, { logger: false });
      const login = await loginEstablishedUser(instance, { method: "POST", url: "/api/auth/login",
        payload: { username: "cleanup-admin", password: "administrator password" } });
      const move = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (from === lockedDirectory) throw locked;
        rename(from, to);
      });
      const remove = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
        // POSIX falls back to rm when rename fails. Model a lock that blocks both.
        if (target === lockedDirectory) throw locked;
        rm(target, options);
      });
      try {
        const response = await instance.inject({ method: "DELETE", url: `/api/admin/users/${owner}`,
          headers: { cookie: sessionCookie(login.headers) }, payload: { deleteProjects: true } });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ deletedProjects: 2 });
        expect(database.prepare("SELECT id FROM projects").all()).toEqual([{ id: kept }]);
        expect(database.prepare("SELECT project_id FROM pending_project_deletions").all()).toEqual([{ project_id: first }]);
        expect(fs.existsSync(path.join(lockedDirectory, "source", "main.tex"))).toBe(true);
        expect(fs.existsSync(path.join(isolatedConfig.projectsDir, second))).toBe(false);
      } finally {
        move.mockRestore();
        remove.mockRestore();
      }
      await instance.close();
      instance = undefined;
      database.close();
      database = openDatabase(isolatedConfig);
      instance = await buildApp(isolatedConfig, database, { logger: false });
      expect(database.prepare("SELECT project_id FROM pending_project_deletions").all()).toEqual([]);
      expect(fs.existsSync(lockedDirectory)).toBe(false);
      expect(fs.existsSync(path.join(sourceRoot(isolatedConfig, kept), "main.tex"))).toBe(true);
    } finally {
      await instance?.close();
      if (database.open) database.close();
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("returns shared member counts for readers and editors without including the owner", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: `Member count ${randomUUID()}` } });
    const project = created.json().project;
    expect(project.sharedMemberCount).toBe(0);
    const timestamp = new Date().toISOString();
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, 'Member', 'hash', 'user', ?)").run(id, id, timestamp);
    const details = async () => (await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } })).json().project;
    try {
      for (const [index, id] of ids.entries()) {
        expect((await app.inject({ method: "PUT", url: `/api/projects/${project.id}/members/${id}`, headers: { cookie }, payload: { permission: index ? "edit" : "read" } })).statusCode).toBe(200);
        expect((await details()).sharedMemberCount).toBe(index + 1);
      }
      // An owner membership from older data must not inflate the displayed count.
      db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, ?, 'edit', ?)").run(project.id, project.ownerId, timestamp);
      expect((await details()).sharedMemberCount).toBe(2);
      const listed = await app.inject({ method: "GET", url: `/api/projects?search=${encodeURIComponent(project.name)}`, headers: { cookie } });
      expect(listed.json().projects[0].sharedMemberCount).toBe(2);
      const updated = await app.inject({ method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie }, payload: { engine: "xelatex" } });
      expect(updated.json().project.sharedMemberCount).toBe(2);
      await app.inject({ method: "PUT", url: `/api/projects/${project.id}/members/${ids[0]}`, headers: { cookie }, payload: { permission: "edit" } });
      expect((await details()).sharedMemberCount).toBe(2);
      for (const [index, id] of ids.entries()) {
        await app.inject({ method: "DELETE", url: `/api/projects/${project.id}/members/${id}`, headers: { cookie } });
        expect((await details()).sharedMemberCount).toBe(1 - index);
      }
    } finally {
      await app.inject({ method: "DELETE", url: `/api/projects/${project.id}`, headers: { cookie } });
      for (const id of ids) db.prepare("DELETE FROM users WHERE id = ?").run(id);
    }
  });

  it("records the shared user who last changed project source", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "last-editor", displayName: "Last Editor", password: "editor-password" }
    });
    const editorId = createdUser.json().user.id;
    const login = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "last-editor", password: "editor-password" }
    });
    const editorCookie = sessionCookie(login.headers);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Shared paper" } });
    const project = created.json().project;
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/members/${editorId}`, headers: { cookie }, payload: { permission: "edit" }
    });
    const changed = await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie: editorCookie },
      payload: { path: "main.tex", content: "\\documentclass{article}\n" }
    });
    expect(changed.statusCode).toBe(200);
    const details = await app.inject({ method: "GET", url: `/api/projects/${project.id}`, headers: { cookie } });
    expect(details.json().project).toMatchObject({
      ownerUsername: "admin", lastModifiedUsername: "last-editor", lastModifiedDisplayName: "Last Editor"
    });
  });

  it("preserves comments and replies with a deleted-user author marker", async () => {
    const createdUser = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "former-reviewer", displayName: "Former Reviewer", password: "reviewer-password" }
    });
    const reviewerId = createdUser.json().user.id;
    const login = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login", payload: { username: "former-reviewer", password: "reviewer-password" }
    });
    const reviewerCookie = sessionCookie(login.headers);
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Reviewed paper" } });
    const project = created.json().project;
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/members/${reviewerId}`, headers: { cookie }, payload: { permission: "read" }
    });
    const comment = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie: reviewerCookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Former user comment" }
    });
    const commentId = comment.json().comment.id;
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${commentId}/replies`, headers: { cookie: reviewerCookie },
      payload: { content: "Former user reply" }
    });
    const deleted = await app.inject({
      method: "DELETE", url: `/api/admin/users/${reviewerId}`, headers: { cookie }, payload: { deleteProjects: false }
    });
    expect(deleted.statusCode).toBe(200);
    const comments = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?path=main.tex`, headers: { cookie }
    });
    expect(comments.json().comments[0]).toMatchObject({
      authorUsername: null, authorDisplayName: null,
      replies: [{ authorUsername: null, authorDisplayName: null, content: "Former user reply" }]
    });
  });

  it("rejects ZIP path traversal", async () => {
    const multipart = multipartBody("unsafe.zip", makeZip({ "../main.tex": "unsafe" }));
    const response = await app.inject({
      method: "POST", url: "/api/projects/import", headers: {
        cookie, "accept-language": "zh-CN", "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(response.statusCode).toBe(400);
    expect(fs.existsSync(path.join(root, "main.tex"))).toBe(false);
  });

  it("rejects duplicate ZIP entries instead of replacing an extracted file", async () => {
    const multipart = multipartBody("duplicates.zip", makeZipEntries([
      ["project/main.tex", "first"], ["project/main.tex", "second"]
    ]));
    const response = await app.inject({
      method: "POST", url: "/api/projects/import", headers: {
        cookie, "accept-language": "zh-CN", "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("重复文件名");
  });

  it("rejects a multi-tex ZIP without a documentclass candidate", async () => {
    const multipart = multipartBody("fragments.zip", makeZip({
      "fragments/chapter.tex": "\\section{Chapter}",
      "fragments/appendix.tex": "\\section{Appendix}"
    }));
    const response = await app.inject({
      method: "POST", url: "/api/projects/import", headers: {
        cookie, "accept-language": "zh-CN", "content-type": `multipart/form-data; boundary=${multipart.boundary}`
      }, payload: multipart.body
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain("没有找到 LaTeX 主文档");
  });

  it("does not allow the active administrator to delete itself", async () => {
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    const response = await app.inject({ method: "DELETE", url: `/api/admin/users/${me.json().user.id}`, headers: { cookie }, payload: { deleteProjects: true } });
    expect(response.statusCode).toBe(400);
  });

  it("validates project mainFile and allows temporarily having no main file", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Main File Validation" } });
    const project = created.json().project;
    expect(project.mainFile).toBe("main.tex");

    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "alt.tex", content: "\\documentclass{article}\n\\begin{document}Alt\\end{document}\n" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "refs.bib", content: "@article{sample, title={Sample}}\n" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${project.id}/file`, headers: { cookie },
      payload: { path: "chapter.tex", content: "% \\documentclass{book}\n\\section{A fragment}\n" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/folders`, headers: { cookie },
      payload: { path: "chapters" }
    });

    // 1. Changing mainFile to a valid existing .tex file succeeds
    const updateValid = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "alt.tex" }
    });
    expect(updateValid.statusCode).toBe(200);
    expect(updateValid.json().project.mainFile).toBe("alt.tex");

    const candidates = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/main-files`, headers: { cookie }
    });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.json()).toEqual({
      texFiles: ["alt.tex", "chapter.tex", "main.tex"],
      mainFiles: ["alt.tex", "main.tex"]
    });

    const updateFragment = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "chapter.tex" }
    });
    expect(updateFragment.statusCode).toBe(400);
    expect(updateFragment.json()).toMatchObject({ code: "MAIN_DOCUMENT_INVALID", path: "chapter.tex" });

    // 2. Changing mainFile to empty string / null fails with 400 MAIN_FILE_INVALID
    const updateEmpty = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "" }
    });
    expect(updateEmpty.statusCode).toBe(400);
    expect(updateEmpty.json()).toMatchObject({ code: "MAIN_FILE_INVALID" });

    // 3. Changing mainFile to a non-.tex file fails with 400 MAIN_FILE_INVALID
    const updateNonTex = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "refs.bib" }
    });
    expect(updateNonTex.statusCode).toBe(400);
    expect(updateNonTex.json()).toMatchObject({ code: "MAIN_FILE_INVALID" });

    // 4. Changing mainFile to a directory fails with 400 MAIN_FILE_INVALID
    const updateDirectory = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "chapters" }
    });
    expect(updateDirectory.statusCode).toBe(400);
    expect(updateDirectory.json()).toMatchObject({ code: "MAIN_FILE_INVALID" });

    // 5. Changing mainFile to a non-existent .tex file fails with 400 MAIN_FILE_NOT_FOUND
    const updateMissing = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { mainFile: "missing.tex" }
    });
    expect(updateMissing.statusCode).toBe(400);
    expect(updateMissing.json()).toMatchObject({ code: "MAIN_FILE_NOT_FOUND" });

    // 6. Changing latexmkrc to a directory fails with 400 LATEXMKRC_INVALID
    const updateRcDir = await app.inject({
      method: "PATCH", url: `/api/projects/${project.id}`, headers: { cookie },
      payload: { latexmkrc: "chapters" }
    });
    expect(updateRcDir.statusCode).toBe(400);
    expect(updateRcDir.json()).toMatchObject({ code: "LATEXMKRC_INVALID" });
  });

  it("uses a fragmentary tex file as the main-document fallback only when it is the sole tex file", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie }, payload: { name: "Single TeX fallback" }
    });
    const projectId = created.json().project.id as string;
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "main.tex", content: "\\section{Imported fragment}\n" }
    });

    const soleCandidate = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/main-files`, headers: { cookie }
    });
    expect(soleCandidate.json()).toEqual({ texFiles: ["main.tex"], mainFiles: ["main.tex"] });
    const soleUpdate = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { mainFile: "main.tex" }
    });
    expect(soleUpdate.statusCode).toBe(200);

    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "chapter.tex", content: "\\section{Another fragment}\n" }
    });
    const noCandidate = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/main-files`, headers: { cookie }
    });
    expect(noCandidate.json()).toEqual({ texFiles: ["chapter.tex", "main.tex"], mainFiles: [] });
    const invalidUpdate = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie }, payload: { mainFile: "main.tex" }
    });
    expect(invalidUpdate.statusCode).toBe(400);
    expect(invalidUpdate.json()).toMatchObject({ code: "MAIN_DOCUMENT_INVALID" });
    const invalidCompileState = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/compile/latest?mainFile=main.tex`, headers: { cookie }
    });
    expect(invalidCompileState.statusCode).toBe(400);
    expect(invalidCompileState.json()).toMatchObject({ code: "MAIN_DOCUMENT_INVALID" });
  });

  it("escapes SQL LIKE special characters when filtering projects by search term", async () => {
    await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "paper_draft_v1" }
    });
    await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "paperXdraftXv1" }
    });
    await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "accuracy 100%" }
    });
    await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "accuracy 1000" }
    });

    const searchUnderscore = await app.inject({
      method: "GET", url: "/api/projects?search=paper_draft", headers: { cookie }
    });
    expect(searchUnderscore.statusCode).toBe(200);
    const underscoreNames = searchUnderscore.json().projects.map((p: any) => p.name);
    expect(underscoreNames).toContain("paper_draft_v1");
    expect(underscoreNames).not.toContain("paperXdraftXv1");

    const searchPercent = await app.inject({
      method: "GET", url: "/api/projects?search=100%", headers: { cookie }
    });
    expect(searchPercent.statusCode).toBe(200);
    const percentNames = searchPercent.json().projects.map((p: any) => p.name);
    expect(percentNames).toContain("accuracy 100%");
    expect(percentNames).not.toContain("accuracy 1000");
  });

  it("batches and groups comment replies without N+1 query failures", async () => {
    const createProject = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Comment Batch Test" }
    });
    const project = createProject.json().project;

    const comment1Res = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 5, content: "Comment 1" }
    });
    const comment1 = comment1Res.json().comment;

    const comment2Res = await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 6, endOffset: 10, content: "Comment 2" }
    });
    const comment2 = comment2Res.json().comment;

    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${comment1.id}/replies`, headers: { cookie },
      payload: { content: "Reply 1.1" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${comment1.id}/replies`, headers: { cookie },
      payload: { content: "Reply 1.2" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${project.id}/comments/${comment2.id}/replies`, headers: { cookie },
      payload: { content: "Reply 2.1" }
    });

    const getComments = await app.inject({
      method: "GET", url: `/api/projects/${project.id}/comments?path=main.tex`, headers: { cookie }
    });
    expect(getComments.statusCode).toBe(200);
    const comments = getComments.json().comments;
    expect(comments).toHaveLength(2);

    const c1 = comments.find((c: any) => c.id === comment1.id);
    expect(c1.replies).toHaveLength(2);
    expect(c1.replies.map((r: any) => r.content)).toEqual(["Reply 1.1", "Reply 1.2"]);

    const c2 = comments.find((c: any) => c.id === comment2.id);
    expect(c2.replies).toHaveLength(1);
    expect(c2.replies[0].content).toBe("Reply 2.1");
  });

  it("exposes unresolvedCommentCount and commentCount on project lists and details", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Comment Count Project" }
    });
    const projectId = created.json().project.id as string;

    // Add 2 comments: 1 resolved, 1 unresolved
    const commentRes1 = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Unresolved comment" }
    });
    expect(commentRes1.statusCode).toBe(201);
    const commentRes2 = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "To be resolved" }
    });
    expect(commentRes2.statusCode).toBe(201);
    const comment2 = commentRes2.json().comment;
    await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/comments/${comment2.id}`, headers: { cookie },
      payload: { resolved: true }
    });

    // Check project detail endpoint
    const detailRes = await app.inject({
      method: "GET", url: `/api/projects/${projectId}`, headers: { cookie }
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().project).toMatchObject({
      unresolvedCommentCount: 1,
      commentCount: 2
    });

    // Check project list endpoint
    const listRes = await app.inject({
      method: "GET", url: `/api/projects?search=Comment%20Count%20Project`, headers: { cookie }
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json().projects.find((p: any) => p.id === projectId);
    expect(listed).toMatchObject({
      unresolvedCommentCount: 1,
      commentCount: 2
    });

    // Create a companion file and a directory file with comments
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "sections/intro.tex", content: "Introduction section" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "sections/intro.tex", startOffset: 0, endOffset: 5, content: "Intro comment" }
    });

    const withSectionRes = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(withSectionRes.json().project).toMatchObject({ unresolvedCommentCount: 2, commentCount: 3 });

    // Delete sections directory
    const deleteRes = await app.inject({
      method: "DELETE", url: `/api/projects/${projectId}/file?path=sections`, headers: { cookie }
    });
    expect(deleteRes.statusCode).toBe(200);

    // Comments for sections/intro.tex should be deleted from DB and project summary updated
    const afterDeleteRes = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(afterDeleteRes.json().project).toMatchObject({ unresolvedCommentCount: 1, commentCount: 2 });

    const commentsForDeleted = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/comments?path=sections%2Fintro.tex`, headers: { cookie }
    });
    expect(commentsForDeleted.json().comments).toHaveLength(0);
  });

  it("escapes SQLite GLOB special characters when cleaning up comments on file deletion", async () => {
    expect(escapeGlobPattern("dir[1]")).toBe("dir[[]1]");
    expect(escapeGlobPattern("doc*name?")).toBe("doc[*]name[?]");

    const createProjectRes = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "GLOB Comment Project" }
    });
    const projectId = createProjectRes.json().project.id;

    // Create two directories: dir1 and dir[1]
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "dir1/note.tex", content: "dir1 content" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: "dir[1]/note.tex", content: "dir[1] content" }
    });

    // Add comments to both
    await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "dir1/note.tex", startOffset: 0, endOffset: 4, content: "dir1 comment" }
    });
    await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie },
      payload: { path: "dir[1]/note.tex", startOffset: 0, endOffset: 6, content: "dir[1] comment" }
    });

    const beforeDelete = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(beforeDelete.json().project).toMatchObject({ commentCount: 2 });

    // Delete dir[1]
    const deleteRes = await app.inject({
      method: "DELETE", url: `/api/projects/${projectId}/file?path=dir%5B1%5D`, headers: { cookie }
    });
    expect(deleteRes.statusCode).toBe(200);

    // dir1 comment should NOT be deleted
    const dir1Comments = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/comments?path=dir1%2Fnote.tex`, headers: { cookie }
    });
    expect(dir1Comments.json().comments).toHaveLength(1);

    // dir[1] comment should be deleted
    const dirBracketComments = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/comments?path=dir%5B1%5D%2Fnote.tex`, headers: { cookie }
    });
    expect(dirBracketComments.json().comments).toHaveLength(0);

    const afterDelete = await app.inject({ method: "GET", url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(afterDelete.json().project).toMatchObject({ commentCount: 1 });
  });

  it("localizes generic server errors from Accept-Language without exposing internal details", async () => {
    const testApp = await buildApp(config, db, { logger: false });
    testApp.get("/api/test-unexpected-error", async () => {
      throw new TypeError("Simulated internal runtime null dereference error");
    });
    await testApp.ready();

    const response = await testApp.inject({
      method: "GET",
      url: "/api/test-unexpected-error"
    });

    expect(response.statusCode).toBe(500);
    const body = response.json();
    expect(body).toEqual({
      code: "SERVER_ERROR",
      error: "The server could not complete the request."
    });
    expect(body.error).not.toContain("Simulated internal runtime");
    const chineseResponse = await testApp.inject({
      method: "GET",
      url: "/api/test-unexpected-error",
      headers: { "accept-language": "zh-CN" }
    });
    expect(chineseResponse.json()).toEqual({ code: "SERVER_ERROR", error: "服务器内部错误" });
    await testApp.close();
  });

  it("rate limits repeated failed login attempts with 429 AUTH_RATE_LIMITED", async () => {
    const testUsername = "ratelimit-target";
    await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: testUsername, displayName: "Rate Limit Target", password: "correct-password-123" }
    });

    // 5 consecutive bad passwords
    for (let i = 0; i < 4; i++) {
      const res = await loginEstablishedUser(app, {
        method: "POST", url: "/api/auth/login",
        payload: { username: testUsername, password: "wrong-password" }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().code).toBe("AUTH_INVALID");
    }

    // 5th bad attempt triggers lockout
    const fifthRes = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login",
      payload: { username: testUsername, password: "wrong-password" }
    });
    expect(fifthRes.statusCode).toBe(429);
    expect(fifthRes.json().code).toBe("AUTH_RATE_LIMITED");

    // Even with the correct password, it is locked out
    const lockedRes = await loginEstablishedUser(app, {
      method: "POST", url: "/api/auth/login",
      payload: { username: testUsername, password: "correct-password-123" }
    });
    expect(lockedRes.statusCode).toBe(429);
    expect(lockedRes.json().code).toBe("AUTH_RATE_LIMITED");
  });

  it("returns HTTP 400 for safeRelativePath and short password validation errors", async () => {
    const projectRes = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Error Handling Test Project" }
    });
    const projectId = projectRes.json().project.id;

    // Invalid relative path should return 400 INVALID_PATH
    const invalidPathRes = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/file/raw?path=..%2Fsecret`, headers: { cookie }
    });
    expect(invalidPathRes.statusCode).toBe(400);
    expect(invalidPathRes.json().code).toBe("INVALID_PATH");

    // Reserved .git path should return 400 RESERVED_PATH
    const reservedPathRes = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/file/raw?path=.git%2Fconfig`, headers: { cookie }
    });
    expect(reservedPathRes.statusCode).toBe(400);
    expect(reservedPathRes.json().code).toBe("RESERVED_PATH");

    // Short password (< 8 chars) on user creation should return 400 PASSWORD_TOO_SHORT
    const shortPasswordRes = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "short-pass-user", displayName: "Short", password: "123" }
    });
    expect(shortPasswordRes.statusCode).toBe(400);
    expect(shortPasswordRes.json().code).toBe("PASSWORD_TOO_SHORT");
  });

  it("keeps citation updates explicit and prevents stale writes", async () => {
    const tagResponse = await app.inject({
      method: "POST", url: "/api/citations/tags", headers: { cookie },
      payload: { name: "Unassigned citation tag", color: "purple" }
    });
    expect(tagResponse.statusCode).toBe(201);
    const tagId = tagResponse.json().tag.id as string;
    const tagsBeforeAssignment = await app.inject({ method: "GET", url: "/api/citations/tags", headers: { cookie } });
    expect(tagsBeforeAssignment.json().tags).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: tagId, name: "Unassigned citation tag" })
    ]));

    const created = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie },
      payload: citationPayload("versioned2026", "Original", "@article{versioned2026, title={Original}, year={2026}}")
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().entry.revision).toBe(1);
    const entryId = created.json().entry.id as string;

    const duplicate = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie },
      payload: citationPayload("versioned2026", "Accidental replacement", "@article{versioned2026, title={Accidental replacement}, year={2026}}")
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe("CITATION_KEY_EXISTS");

    const lookup = await app.inject({
      method: "POST", url: "/api/citations/lookup", headers: { cookie },
      payload: { keys: ["VERSIONED2026", "missing"] }
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json().matches).toEqual([
      expect.objectContaining({ id: entryId, citationKey: "versioned2026", revision: 1 })
    ]);

    const tagged = await app.inject({
      method: "PATCH", url: `/api/citations/${entryId}/tags`, headers: { cookie },
      payload: { tagIds: [tagId], expectedRevision: 1 }
    });
    expect(tagged.statusCode).toBe(200);
    expect(tagged.json().entry).toMatchObject({ revision: 2, bibtex: "@article{versioned2026, title={Original}, year={2026}}" });

    const staleEdit = await app.inject({
      method: "PATCH", url: `/api/citations/${entryId}`, headers: { cookie },
      payload: citationPayload("versioned2026", "Stale", "@article{versioned2026, title={Stale}, year={2026}}", { expectedRevision: 1 })
    });
    expect(staleEdit.statusCode).toBe(409);
    expect(staleEdit.json().code).toBe("CITATION_CONFLICT");

    const edited = await app.inject({
      method: "PATCH", url: `/api/citations/${entryId}`, headers: { cookie },
      payload: citationPayload("versioned2026", "Edited safely", "@article{versioned2026, title={Edited safely}, year={2026}}", { expectedRevision: 2 })
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().entry).toMatchObject({ revision: 3, title: "Edited safely" });
    expect(edited.json().entry.tags).toEqual([expect.objectContaining({ id: tagId })]);

    const staleTags = await app.inject({
      method: "PATCH", url: `/api/citations/${entryId}/tags`, headers: { cookie },
      payload: { tagIds: [], expectedRevision: 2 }
    });
    expect(staleTags.statusCode).toBe(409);
    // POST only creates; even an explicit overwrite request cannot replace an entry.
    const explicitOverwrite = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie },
      payload: citationPayload("versioned2026", "Updated from a project", "@article{versioned2026, title={Updated from a project}, year={2026}}", {
        overwrite: true, expectedRevision: 3
      })
    });
    expect(explicitOverwrite.statusCode).toBe(409);
    expect(explicitOverwrite.json().code).toBe("CITATION_KEY_EXISTS");
    const stored = await app.inject({ method: "GET", url: "/api/citations?q=versioned2026", headers: { cookie } });
    expect(stored.json().entries[0]).toMatchObject({ revision: 3, title: "Edited safely" });
    expect(stored.json().entries[0].tags).toEqual([expect.objectContaining({ id: tagId })]);

    expect((await app.inject({ method: "DELETE", url: `/api/citations/${entryId}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/citations/tags/${tagId}`, headers: { cookie } })).statusCode).toBe(200);
  });

  it("manages private citation tags without deleting their citations", async () => {
    const createTag = (name: string) => app.inject({ method: "POST", url: "/api/citations/tags", headers: { cookie }, payload: { name, color: "green" } });
    const first = (await createTag("Managed citation tag")).json().tag;
    const other = (await createTag("Other managed tag")).json().tag;
    const entry = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie },
      payload: citationPayload("tagmanagement2026", "Kept paper", "@article{tagmanagement2026, title={Kept paper}}", { tagIds: [first.id, other.id] })
    });
    const entryId = entry.json().entry.id as string;
    const guest = await app.inject({ method: "POST", url: "/api/admin/users", headers: { cookie }, payload: { username: "citation-tag-guest", password: "guest-password" } });
    const login = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "citation-tag-guest", password: "guest-password" } });
    const guestCookie = sessionCookie(login.headers);
    const url = `/api/citations/tags/${first.id}`;
    try {
      expect((await app.inject({ method: "PATCH", url, payload: { name: "Unauthorized" } })).statusCode).toBe(401);
      expect((await app.inject({ method: "PATCH", url, headers: { cookie: guestCookie }, payload: { name: "Unauthorized" } })).statusCode).toBe(404);
      expect((await app.inject({ method: "DELETE", url, headers: { cookie: guestCookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { name: "OTHER MANAGED TAG" } })).statusCode).toBe(409);
      expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { name: "" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { color: "invalid" } })).statusCode).toBe(400);
      const renamed = await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { name: "Renamed citation tag", color: "purple" } });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().tag).toMatchObject({ id: first.id, name: "Renamed citation tag", color: "purple" });
      const filtered = await app.inject({ method: "GET", url: `/api/citations?tag=${first.id}`, headers: { cookie } });
      expect(filtered.json().entries).toEqual([expect.objectContaining({ id: entryId, tags: expect.arrayContaining([renamed.json().tag]) })]);
      expect((await app.inject({ method: "DELETE", url, headers: { cookie } })).statusCode).toBe(200);
      const kept = (await app.inject({ method: "GET", url: "/api/citations?q=tagmanagement2026", headers: { cookie } })).json().entries[0];
      expect(kept).toMatchObject({ id: entryId, bibtex: entry.json().entry.bibtex, revision: 1, tags: [other] });
      expect((await app.inject({ method: "PATCH", url, headers: { cookie }, payload: { name: "Missing" } })).statusCode).toBe(404);
    } finally {
      db.prepare("DELETE FROM citation_library_entries WHERE id = ?").run(entryId);
      db.prepare("DELETE FROM citation_library_tags WHERE id IN (?, ?)").run(first.id, other.id);
      db.prepare("DELETE FROM users WHERE id = ?").run(guest.json().user.id);
    }
  });

  it("keeps citation libraries private per user", async () => {
    const tagResponse = await app.inject({
      method: "POST", url: "/api/citations/tags", headers: { cookie },
      payload: { name: "Security papers", color: "blue" }
    });
    expect(tagResponse.statusCode).toBe(201);
    const citationResponse = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie },
      payload: citationPayload("shared2026", "Shared paper", "@article{shared2026, title={Shared paper}, author={Author}, year={2026}}", { authors: "Author", tagIds: [tagResponse.json().tag.id] })
    });
    expect(citationResponse.statusCode).toBe(201);
    expect(citationResponse.json().entry.tags).toEqual([expect.objectContaining({ name: "Security papers", color: "blue" })]);
    const ownLibrary = await app.inject({ method: "GET", url: "/api/citations", headers: { cookie } });
    expect(ownLibrary.json().pagination).toEqual({ page: 1, pageSize: 60, total: 1, totalPages: 1 });
    expect((await app.inject({ method: "PATCH", url: "/api/citations/settings", headers: { cookie }, payload: { visibility: "public" } })).statusCode).toBe(403);

    const readerCreated = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "citation-reader", displayName: "Citation Reader", password: "reader-pass-123" }
    });
    const readerLogin = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username: "citation-reader", password: "reader-pass-123" } });
    const readerCookie = sessionCookie(readerLogin.headers);
    const readerLibrary = await app.inject({ method: "GET", url: "/api/citations", headers: { cookie: readerCookie } });
    expect(readerLibrary.statusCode).toBe(200);
    expect(readerLibrary.json().entries).toHaveLength(0);
    expect(readerLibrary.json().pagination).toEqual({ page: 1, pageSize: 60, total: 0, totalPages: 0 });
    expect((await app.inject({ method: "GET", url: "/api/citations/tags", headers: { cookie: readerCookie } })).json().tags).toHaveLength(0);
    const unauthorizedEdit = await app.inject({
      method: "PATCH", url: `/api/citations/${citationResponse.json().entry.id}`, headers: { cookie: readerCookie },
      payload: { bibtex: "@article{hijack, title={No}}" }
    });
    expect(unauthorizedEdit.statusCode).toBe(404);
    const readerCitation = await app.inject({
      method: "POST", url: "/api/citations", headers: { cookie: readerCookie },
      payload: citationPayload("reader2026", "Reader paper", "@article{reader2026, title={Reader paper}, author={Reader}, year={2026}}", { authors: "Reader" })
    });
    expect(readerCitation.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: "/api/citations", headers: { cookie: readerCookie } })).json().entries)
      .toEqual([expect.objectContaining({ citationKey: "reader2026", ownerUsername: "citation-reader" })]);
    expect((await app.inject({ method: "GET", url: "/api/citations", headers: { cookie } })).json().entries)
      .toEqual([expect.objectContaining({ citationKey: "shared2026", ownerUsername: "admin" })]);
    expect(readerCreated.statusCode).toBe(201);
  });

  it("returns 409 USERNAME_EXISTS when creating a duplicate username (case-insensitively)", async () => {
    const first = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "dup_user_check", displayName: "Dup User", password: "valid-password-1" }
    });
    expect(first.statusCode).toBe(201);

    const exact = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "dup_user_check", displayName: "Dup Again", password: "valid-password-2" }
    });
    expect(exact.statusCode).toBe(409);
    expect(exact.json().code).toBe("USERNAME_EXISTS");

    const folded = await app.inject({
      method: "POST", url: "/api/admin/users", headers: { cookie },
      payload: { username: "DUP_USER_CHECK", displayName: "Dup Upper", password: "valid-password-3" }
    });
    expect(folded.statusCode).toBe(409);
    expect(folded.json().code).toBe("USERNAME_EXISTS");
  });

  it("reads source settings inside the consistent-read barrier when duplicating a project", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Duplicate Race Source" }
    });
    expect(created.statusCode).toBe(201);
    const sourceId = created.json().project.id as string;
    const originalRun = ProjectMutationCoordinator.prototype.runConsistentRead;
    const spy = vi.spyOn(ProjectMutationCoordinator.prototype, "runConsistentRead").mockImplementationOnce(function (
      this: ProjectMutationCoordinator,
      projectId,
      operation,
      options
    ) {
      if (projectId === sourceId) {
        fs.renameSync(path.join(sourceRoot(config, sourceId), "main.tex"), path.join(sourceRoot(config, sourceId), "renamed.tex"));
        db.prepare("UPDATE projects SET main_file = ?, engine = ?, name = ? WHERE id = ?")
          .run("renamed.tex", "xelatex", "Renamed While Queued", sourceId);
      }
      return originalRun.call(this, projectId, operation, options);
    });
    try {
      const duplicated = await app.inject({
        method: "POST", url: `/api/projects/${sourceId}/duplicate`, headers: { cookie }, payload: {}
      });
      expect(duplicated.statusCode, duplicated.body).toBe(201);
      const copy = duplicated.json().project;
      expect(copy.mainFile).toBe("renamed.tex");
      expect(copy.engine).toBe("xelatex");
      expect(copy.name).toBe("Renamed While Queued (1)");
      expect(fs.existsSync(path.join(sourceRoot(config, copy.id), "renamed.tex"))).toBe(true);
      expect(fs.existsSync(path.join(sourceRoot(config, copy.id), "main.tex"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("passes --no-ext-diff and guards '-' filenames when diffing untracked files in git", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "Git Diff Untracked Guard" }
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().project.id as string;
    const init = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/git/init`, headers: { cookie },
      payload: { repositoryName: "git-diff-untracked-guard" }
    });
    expect(init.statusCode, init.body).toBe(200);
    const repoDir = sourceRoot(config, projectId);
    const markerFile = path.join(root, "git-ext-diff-marker.txt");
    // Configure a repo-local diff.external command that would fail/write a marker if invoked.
    await execFileAsync("git", ["config", "diff.external", `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran'); process.exit(1)"`], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "-"), "Literal dash filename content\n");

    const diff = await app.inject({ method: "GET", url: `/api/projects/${projectId}/git/diff`, headers: { cookie } });
    expect(diff.statusCode, diff.body).toBe(200);
    expect(diff.json().diff).toContain("+Literal dash filename content");
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it("returns 4xx rather than 500 for ENOTDIR paths traversing through a regular file", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie },
      payload: { name: "ENOTDIR Path Handling" }
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().project.id as string;
    const badPath = "main.tex/sub.tex";

    const latest = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/compile/latest?mainFile=${encodeURIComponent(badPath)}`, headers: { cookie }
    });
    expect(latest.statusCode).toBe(400);
    expect(latest.json().code).toBe("MAIN_DOCUMENT_INVALID");

    const compile = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie },
      payload: { mainFile: badPath }
    });
    expect(compile.statusCode).toBe(400);
    expect(compile.json().code).toBe("MAIN_DOCUMENT_INVALID");

    const syncPdf = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/sync/pdf?mainFile=main.tex&run=${randomUUID()}&path=${encodeURIComponent(badPath)}&line=1`,
      headers: { cookie }
    });
    expect(syncPdf.statusCode).toBe(404);
    expect(syncPdf.json().code).toBe("SOURCE_FILE_NOT_FOUND");

    const read = await app.inject({
      method: "GET", url: `/api/projects/${projectId}/file?path=${encodeURIComponent(badPath)}`, headers: { cookie }
    });
    expect(read.statusCode).toBe(404);

    const mkdir = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/folders`, headers: { cookie },
      payload: { path: "main.tex/sub" }
    });
    expect(mkdir.statusCode).toBe(409);
    expect(mkdir.json().code).toBe("PATH_EXISTS");

    const putFile = await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie },
      payload: { path: badPath, content: "content" }
    });
    expect(putFile.statusCode).toBe(409);
    expect(putFile.json().code).toBe("PATH_EXISTS");

    const del = await app.inject({
      method: "DELETE", url: `/api/projects/${projectId}/file?path=${encodeURIComponent(badPath)}`, headers: { cookie }
    });
    expect(del.statusCode).toBe(404);
    expect(del.json().code).toBe("PATH_NOT_FOUND");

    const patchMain = await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, headers: { cookie },
      payload: { mainFile: badPath }
    });
    expect(patchMain.statusCode).toBe(400);
    expect(patchMain.json().code).toBe("MAIN_FILE_NOT_FOUND");
  });
});

function multipartBody(filename: string, file: Buffer): { boundary: string; body: Buffer } {
  const boundary = "----texlite-test-boundary";
  return {
    boundary,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ])
  };
}

function makeZip(entries: Record<string, string>): Buffer {
  return makeZipEntries(Object.entries(entries));
}

function makeZipEntries(entries: Array<[string, string]>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [nameText, contentText] of entries) {
    const name = Buffer.from(nameText);
    const content = Buffer.from(contentText);
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, content);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + content.length;
  }
  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
import { loginEstablishedUser } from "./establishedUser";
