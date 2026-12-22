import { createTestConfig } from "./helpers/testConfig";
import fs from "node:fs";
import { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import type { OutgoingHttpHeaders } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { WebSocket, type RawData } from "ws";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { buildApp } from "../src/server/app.js";
import * as editHistoryModule from "../src/server/editHistory.js";
import * as sourceLinesModule from "../src/server/sourceLines.js";
import { ProjectEditHistoryService } from "../src/server/editHistory.js";
import { ProjectHistoryService } from "../src/server/history.js";
import { CollaborationService, type CollaborationPersistEvent, collaborationEpochPath, collaborationStatePath, collaborationStateUpdate, maxCollaborativeFileBytes } from "../src/server/collaboration.js";
import type { Config } from "../src/server/config.js";
import { openDatabase, type DatabaseConnection, type UserRow } from "../src/server/db.js";
import { digestToken, hashPassword } from "../src/server/security.js";
import { COLLABORATION_PROTOCOL_VERSION, CollaborationMessageType } from "../src/shared/collaborationProtocol.js";
import { useFakeTexTools } from "./texTools";

useFakeTexTools();

const REMOTE_ORIGIN = Symbol("remote");
const {
  Sync: MESSAGE_SYNC,
  Awareness: MESSAGE_AWARENESS,
  Flush: MESSAGE_FLUSH,
  Protocol: MESSAGE_PROTOCOL,
  Permission: MESSAGE_PERMISSION,
  CompileStates: MESSAGE_COMPILE_STATES,
  FormatLease: MESSAGE_FORMAT_LEASE
} = CollaborationMessageType;

describe("project collaboration", () => {
  let root: string;
  let config: Config;
  let db: DatabaseConnection;
  let app: FastifyInstance;
  let adminId: string;
  let adminCookie: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-collaboration-"));
    config = createTestConfig(root, { siteName: "Collaborative texLite", adminEmail: "admin@example.test", clientDir: path.join(root, "missing-client"), defaultEngine: "pdflatex", allowedEngines: ["pdflatex", "xelatex", "lualatex"], maxUploadBytes: 50 * 1024 * 1024 });
    db = openDatabase(config);
    adminId = randomUUID();
    db.prepare(`INSERT INTO users
      (id, username, display_name, password_hash, role, disabled, must_change_password, can_create_projects, created_at)
      VALUES (?, 'admin', 'Administrator', ?, 'admin', 0, 0, 1, ?)`) 
      .run(adminId, await hashPassword("administrator password"), new Date().toISOString());
    app = await buildApp(config, db, { logger: false });
    await app.listen({ host: "127.0.0.1", port: 0 });
    adminCookie = await login(app, "admin", "administrator password");
  });

  afterAll(async () => {
    await app?.close();
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("disconnects all tabs of a logged-out session without closing a separate login", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Logout collaboration" } });
    const projectId = created.json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const cookie = await login(app, "admin", "administrator password");
    const peers = await Promise.all([cookie, cookie, adminCookie].map((value) => TestPeer.connect(app, projectId, value, identity)));
    try {
      expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } })).statusCode).toBe(200);
      await waitFor(() => !peers[0].connected && !peers[1].connected);
      expect(peers[2].connected).toBe(true);
      expect((await peers[2].flush()).ok).toBe(true);
    } finally { peers.forEach((peer) => peer.destroy()); }
  });

  it("broadcasts a project engine change without starting a compile", async () => {
    const headers = { cookie: adminCookie };
    const created = await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "Shared compile settings" } });
    const { id, engine } = created.json().project;
    const url = `/api/projects/${id}`;
    const peer = await TestPeer.connect(app, id, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const meta = peer.doc.getMap("texlite:meta");
      const previousRevision = meta.get("chktexSettingsRevision");
      const response = await app.inject({ method: "PATCH", url, headers, payload: { engine: "lualatex", expectedSettings: { engine } } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().project.engine).toBe("lualatex");
      await waitFor(() => meta.get("chktexSettingsRevision") !== previousRevision);
      expect(db.prepare("SELECT id FROM compile_runs WHERE project_id = ?").all(id)).toEqual([]);
      const stale = await app.inject({ method: "PATCH", url, headers, payload: { engine: "xelatex", expectedSettings: { engine } } });
      expect(stale.statusCode).toBe(409);
      expect((await app.inject({ method: "GET", url, headers })).json().project.engine).toBe("lualatex");
    } finally { peer.destroy(); }
  });

  it("closes idle collaboration at session expiry without waiting for a client message", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Expiring collaboration" } });
    const cookie = await login(app, "admin", "administrator password");
    db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() + 1000).toISOString(), sessionId(cookie));
    const peer = await TestPeer.connect(app, created.json().project.id, cookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      expect(peer.connected).toBe(true);
      await waitFor(() => !peer.connected);
    } finally { peer.destroy(); }
  });

  it("disconnects other login sessions after a password change but keeps the current session", async () => {
    const account = await createUser(app, adminCookie, "ws-password-change", "Password change");
    const cookie = await login(app, "ws-password-change", "reader-password");
    const otherCookie = await login(app, "ws-password-change", "reader-password");
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Password collaboration" } });
    const projectId = created.json().project.id as string;
    expect((await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${account.id}`,
      headers: { cookie: adminCookie }, payload: { permission: "edit" } })).statusCode).toBe(200);
    const identity = { id: account.id, username: "ws-password-change", name: "Password change" };
    const [current, other] = await Promise.all([cookie, otherCookie].map((value) => TestPeer.connect(app, projectId, value, identity)));
    try {
      expect((await app.inject({ method: "PUT", url: "/api/me/password", headers: { cookie },
        payload: { currentPassword: "reader-password", newPassword: "updated-password" } })).statusCode).toBe(200);
      await waitFor(() => !other.connected);
      expect(current.connected).toBe(true);
      expect((await current.flush()).ok).toBe(true);
    } finally { current.destroy(); other.destroy(); }
  });

  it("updates avatar styles across active sessions without interrupting edits or trusting client-supplied styles", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Avatar presence" } });
    const projectId = created.json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const owner = await TestPeer.connect(app, projectId, adminCookie, identity);
    const other = await TestPeer.connect(app, projectId, adminCookie, identity);
    try {
      await waitFor(() => owner.awareness.getStates().size === 2);
      const save = await app.inject({ method: "PUT", url: "/api/me/avatar", headers: { cookie: adminCookie }, payload: { style: "lorelei" } });
      expect(save.statusCode).toBe(200);
      await waitFor(() => [...other.awareness.getStates().values()].every((state) => state.user?.avatarStyle === "lorelei"));
      // A modified browser may not choose another style on behalf of its account.
      const local = owner.awareness.getLocalState()!.user;
      owner.awareness.setLocalStateField("user", { ...local, avatarStyle: "pixel-art" });
      await waitFor(() => other.awareness.getStates().get(owner.doc.clientID)?.user.avatarStyle === "lorelei");
      expect(owner.connected).toBe(true);
      expect(other.connected).toBe(true);
      const text = owner.doc.getText("source:main.tex");
      text.insert(text.length, "\n% Editing still works\n");
      await waitFor(() => other.doc.getText("source:main.tex").toString().includes("Editing still works"));
    } finally {
      await app.inject({ method: "PUT", url: "/api/me/avatar", headers: { cookie: adminCookie }, payload: { style: null } });
      owner.destroy(); other.destroy();
    }
  });

  it("notifies connected read-only reviewers about new comments, replies and resolution changes", async () => {
    const projectId = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie },
      payload: { name: "Live comment review" } })).json().project.id as string;
    const reader = await createUser(app, adminCookie, "live-reviewer", "Live Reviewer");
    const cookie = await login(app, "live-reviewer", "reader-password");
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${reader.id}`, headers: { cookie: adminCookie },
      payload: { permission: "read" } });
    const peer = await TestPeer.connect(app, projectId, cookie, { id: reader.id, username: "live-reviewer", name: "Live Reviewer" });
    const meta = peer.doc.getMap("texlite:meta");
    const revision = () => meta.get("commentsRevision");
    const unread = async () => (await app.inject({ method: "GET", url: `/api/projects/${projectId}/mentions?unread=1&limit=100`,
      headers: { cookie } })).json().mentions as Array<{ id: string; commentId: string; replyId: string | null }>;
    try {
      let before = revision();
      const created = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: adminCookie },
        payload: { path: "main.tex", startOffset: 0, endOffset: 0, content: "Please review @live-reviewer" } });
      expect(created.statusCode).toBe(201);
      const commentId = created.json().comment.id as string;
      await waitFor(() => revision() !== before);
      expect(await unread()).toMatchObject([{ commentId, replyId: null }]);

      before = revision();
      const reply = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments/${commentId}/replies`,
        headers: { cookie: adminCookie }, payload: { content: "Another question @live-reviewer" } });
      expect(reply.statusCode).toBe(201);
      await waitFor(() => revision() !== before);
      expect(await unread()).toHaveLength(2);
      const comments = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?scope=project`, headers: { cookie } });
      expect(comments.json().comments[0].replies).toMatchObject([{ id: reply.json().reply.id, content: "Another question @live-reviewer" }]);

      // Reading in another browser/tab broadcasts an invalidation to this one.
      const notice = (await unread())[0];
      before = revision();
      const read = await app.inject({ method: "POST", url: `/api/projects/${projectId}/mentions/${notice.id}/read`, headers: { cookie } });
      expect(read.json()).toMatchObject({ changed: true });
      await waitFor(() => revision() !== before);
      expect(await unread()).toHaveLength(1);

      for (const resolved of [true, false]) {
        before = revision();
        const changed = await app.inject({ method: "PATCH", url: `/api/projects/${projectId}/comments/${commentId}`,
          headers: { cookie: adminCookie }, payload: { resolved } });
        expect(changed.statusCode).toBe(200);
        await waitFor(() => revision() !== before);
        expect(await unread()).toEqual([]);
        const current = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie } });
        expect(current.json().comments[0].resolved).toBe(resolved);
      }
      before = revision();
      await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments/${commentId}/replies`,
        headers: { cookie: adminCookie }, payload: { content: "Follow-up @live-reviewer" } });
      await waitFor(() => revision() !== before);
      before = revision();
      const allRead = await app.inject({ method: "POST", url: `/api/projects/${projectId}/mentions/read-all`, headers: { cookie } });
      expect(allRead.json()).toMatchObject({ changed: 1 });
      await waitFor(() => revision() !== before);
      expect(await unread()).toEqual([]);
    } finally { peer.destroy(); }
  });

  it("uses editor offsets across CRLF lines and preserves mixed endings on flush", async () => {
    const headers = { cookie: adminCookie };
    const { project } = (await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "CRLF" } })).json();
    const file = path.join(config.projectsDir, project.id, "source", "main.tex");
    fs.writeFileSync(file, "abc\r\ndef\nghi");
    const peer = await TestPeer.connect(app, project.id, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const text = peer.doc.getText("source:main.tex");
      expect(text.toString()).toBe("abc\ndef\nghi");
      peer.doc.transact(() => { text.delete(8, 1); text.insert(8, "X"); });
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe("abc\r\ndef\nXhi");
      const response = await app.inject({ method: "POST", url: "/api/projects/" + project.id + "/comments", headers,
        payload: { path: "main.tex", startOffset: 8, endOffset: 11, content: "Third line",
          sourceHash: createHash("sha256").update(text.toString()).digest("hex") } });
      expect(response.statusCode, response.body).toBe(201);
      expect(response.body).toContain("Xhi");
    } finally { peer.destroy(); }
  });

  it("preserves a live unsaved room when project deletion rolls back", async () => {
    const projectId = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie },
      payload: { name: "Rollback a deletion" } })).json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const connect = () => TestPeer.connect(app, projectId, adminCookie, identity);
    const writer = await connect();
    const observer = await connect();
    try {
      writer.doc.getText("source:main.tex").insert(0, "% pending draft\n");
      await waitFor(() => observer.doc.getText("source:main.tex").toString().startsWith("% pending draft"));
      db.exec("CREATE TEMP TRIGGER block_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      try {
        const response = await app.inject({ method: "DELETE", url: "/api/projects/" + projectId, headers: { cookie: adminCookie } });
        expect(response.statusCode).toBe(500);
      } finally { db.exec("DROP TRIGGER block_delete"); }
      const reopened = await connect();
      try {
        expect(reopened.doc.getText("source:main.tex").toString()).toMatch(/^% pending draft/);
        expect((await reopened.flush()).ok).toBe(true);
        expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8")).toMatch(/^% pending draft/);
      } finally { reopened.destroy(); }
    } finally { writer.destroy(); observer.destroy(); }
  });

  it("lets an MCP client read an unsaved Yjs draft and apply a versioned change without disturbing its anchors", async () => {
    const projectId = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie },
      payload: { name: "Live draft via MCP" } })).json().project.id as string;
    const settings = (enabled: boolean) => app.inject({ method: "PATCH", url: "/api/admin/settings/mcp",
      headers: { cookie: adminCookie }, payload: { enabled } });
    const status = await settings(true);
    expect(status.json()).toMatchObject({ enabled: true, endpointPath: "/mcp" });
    const issued = await app.inject({ method: "POST", url: "/api/me/mcp-tokens", headers: { cookie: adminCookie },
      payload: { name: "External editor", projectId } });
    const { token, endpointPath } = issued.json<{ token: string; endpointPath: string }>();
    const endpoint = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}${endpointPath}`;
    const call = async (name: string, args: object) => {
      const response = await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      expect(response.status).toBe(200);
      return (await response.json()).result.structuredContent;
    };
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const writer = await TestPeer.connect(app, projectId, adminCookie, identity);
    const observer = await TestPeer.connect(app, projectId, adminCookie, identity);
    const original = await call("read_file", { path: "main.tex" });
    try {
      const text = writer.doc.getText("source:main.tex");
      text.insert(0, "% LiveDraft preserved-anchor\n");
      await waitFor(() => observer.doc.getText("source:main.tex").toString().includes("LiveDraft"));
      const diskPath = path.join(config.projectsDir, projectId, "source", "main.tex");
      expect(fs.readFileSync(diskPath, "utf8")).not.toContain("LiveDraft");
      const live = await call("read_file", { path: "main.tex" });
      expect(live.content).toContain("LiveDraft");
      expect(live.version).not.toBe(original.version);
      const edit = { path: "main.tex", idempotencyKey: "live-edit", edits: [{ oldText: "LiveDraft", newText: "UpdatedDraft" }] };
      expect(await call("edit_file", { ...edit, expectedVersion: original.version })).toMatchObject({ code: "VERSION_CONFLICT" });
      const anchorStart = text.toString().indexOf("preserved-anchor");
      const comment = await app.inject({ method: "POST", url: "/api/projects/" + projectId + "/comments", headers: { cookie: adminCookie },
        payload: { path: "main.tex", startOffset: anchorStart, endOffset: anchorStart + "preserved-anchor".length, content: "Keep this anchor" } });
      expect(comment.statusCode).toBe(201);
      const result = await call("edit_file", { ...edit, expectedVersion: live.version });
      expect(result).toMatchObject({ durable: true });
      await waitFor(() => observer.doc.getText("source:main.tex").toString().includes("UpdatedDraft"));
      const current = observer.doc.getText("source:main.tex").toString();
      expect(fs.readFileSync(diskPath, "utf8")).toBe(current);
      const comments = await app.inject({ url: "/api/projects/" + projectId + "/comments?path=main.tex", headers: { cookie: adminCookie } });
      expect(comments.json().comments[0]).toMatchObject({ orphaned: false, startOffset: current.indexOf("preserved-anchor") });
    } finally { writer.destroy(); observer.destroy(); await settings(false); }
  });

  it("searches server-received collaborative edits before their automatic save", async () => {
    const projectId = (await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie },
      payload: { name: "Search a live draft" } })).json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const writer = await TestPeer.connect(app, projectId, adminCookie, identity);
    const observer = await TestPeer.connect(app, projectId, adminCookie, identity);
    try {
      const text = writer.doc.getText("source:main.tex");
      text.insert(text.length, "\n% SearchableLiveDraft preserved-anchor\n");
      // Receipt by a second peer proves the server has applied the update.
      await waitFor(() => observer.doc.getText("source:main.tex").toString().includes("SearchableLiveDraft"));
      const response = await app.inject({ method: "POST", url: `/api/projects/${projectId}/search`,
        headers: { cookie: adminCookie }, payload: { query: "SearchableLiveDraft" } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().matches).toMatchObject([{ path: "main.tex", column: 3, preview: "% SearchableLiveDraft preserved-anchor" }]);
      const anchorStart = text.toString().indexOf("preserved-anchor");
      const comment = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: adminCookie },
        payload: { path: "main.tex", startOffset: anchorStart, endOffset: anchorStart + "preserved-anchor".length, content: "Keep this anchor" } });
      expect(comment.statusCode).toBe(201);
      const match = response.json().matches[0];
      const lease = await writer.acquireFormatLease("main.tex");
      const replacementPayload = { query: "SearchableLiveDraft", replacement: "ReplacedCollaborativeDraft", targets: [{ path: match.path, sourceHash: match.sourceHash, ranges: [{ from: match.from, to: match.to }] }] };
      const busy = await app.inject({ method: "POST", url: `/api/projects/${projectId}/search/replace`, headers: { cookie: adminCookie }, payload: replacementPayload });
      expect(busy.statusCode, busy.body).toBe(409); expect(busy.json().code).toBe("PROJECT_BUSY");
      await writer.releaseFormatLease("main.tex", lease.token);
      const replaced = await app.inject({ method: "POST", url: `/api/projects/${projectId}/search/replace`, headers: { cookie: adminCookie },
        payload: replacementPayload });
      expect(replaced.statusCode, replaced.body).toBe(200);
      await waitFor(() => observer.doc.getText("source:main.tex").toString().includes("ReplacedCollaborativeDraft"));
      const after = observer.doc.getText("source:main.tex").toString();
      expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8")).toBe(after);
      const comments = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie: adminCookie } });
      expect(comments.json().comments[0]).toMatchObject({ orphaned: false, startOffset: after.indexOf("preserved-anchor") });
      const editHistory = await app.inject({ method: "GET", url: `/api/projects/${projectId}/edit-history?path=main.tex&start=0&end=${after.length}&sourceHash=${createHash("sha256").update(after).digest("hex")}`, headers: { cookie: adminCookie } });
      expect(editHistory.statusCode, editHistory.body).toBe(200);
      expect(editHistory.json().entries).toEqual(expect.arrayContaining([expect.objectContaining({ authors: expect.arrayContaining([expect.objectContaining({ id: adminId })]) })]));
      expect(writer.connected).toBe(true); expect(observer.connected).toBe(true);
    } finally { writer.destroy(); observer.destroy(); }
  });

  it("collaborates on generic text while excluding binary content from Yjs", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Generic text collaboration" } });
    const id = created.json().project.id as string;
    const source = path.join(config.projectsDir, id, "source");
    fs.writeFileSync(path.join(source, "settings.json"), '{"name":"论文"}\n');
    fs.writeFileSync(path.join(source, "LICENSE"), "Original license\n");
    fs.writeFileSync(path.join(source, "binary.unknown"), Buffer.from([0, 1, 255]));
    fs.writeFileSync(path.join(source, "figure.drawio"), "<mxfile/>\n");
    const owner = await TestPeer.connect(app, id, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const other = await TestPeer.connect(app, id, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const text = owner.doc.getText("source:settings.json");
      expect(text.toString()).toBe('{"name":"论文"}\n');
      text.insert(text.length, "\n");
      owner.doc.getText("source:LICENSE").insert(0, "Updated: ");
      await waitFor(() => other.doc.getText("source:settings.json").toString() === text.toString());
      expect((await owner.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(source, "settings.json"), "utf8")).toBe(text.toString());
      expect(fs.readFileSync(path.join(source, "LICENSE"), "utf8")).toBe("Updated: Original license\n");
      expect(owner.doc.share.has("source:binary.unknown")).toBe(false);
      expect(owner.doc.share.has("source:figure.drawio")).toBe(false);
      owner.doc.getText("source:figure.drawio").insert(0, "Bypass diagram lock");
      expect((await owner.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(source, "figure.drawio"), "utf8")).toBe("<mxfile/>\n");
    } finally { owner.destroy(); other.destroy(); }
  });

  it("persists edits to a newly created empty source and announces its saved byte size to peers", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Source file size" } });
    const projectId = created.json().project.id as string;
    const base = `/api/projects/${projectId}`;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const [writer, reader] = await Promise.all([TestPeer.connect(app, projectId, adminCookie, identity), TestPeer.connect(app, projectId, adminCookie, identity)]);
    const meta = reader.doc.getMap("texlite:meta");
    const content = "中文 source\n";
    try {
      const file = await app.inject({ method: "POST", url: `${base}/file`, headers: { cookie: adminCookie }, payload: { path: "tab.tex", content: "" } });
      expect(file.statusCode).toBe(201);
      const files = () => app.inject({ method: "GET", url: `${base}/files`, headers: { cookie: adminCookie } });
      expect((await files()).json().files).toContainEqual(expect.objectContaining({ path: "tab.tex", size: 0 }));
      await waitFor(() => (meta.get("filesEvent") as { path?: string } | undefined)?.path === "tab.tex");
      const structural = meta.get("filesEvent");
      writer.doc.getText("source:tab.tex").insert(0, content);
      expect((await writer.flush()).ok).toBe(true);
      const diskPath = path.join(config.projectsDir, projectId, "source", "tab.tex");
      expect(fs.readFileSync(diskPath, "utf8")).toBe(content);
      await waitFor(() => Array.isArray(meta.get("sourceFileSizes")));
      expect(meta.get("sourceFileSizes")).toEqual([{ path: "tab.tex", size: Buffer.byteLength(content), mtimeMs: fs.statSync(diskPath).mtimeMs }]);
      expect(meta.get("filesEvent")).toEqual(structural);
      expect((await files()).json().files).toContainEqual(expect.objectContaining({ path: "tab.tex", size: Buffer.byteLength(content) }));
    } finally { writer.destroy(); reader.destroy(); }
  });

  it("keeps comment anchors through another coauthor's partial edit and persisted Yjs undo", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Anchored coauthor edits" } });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nWe use large models.\n\\end{document}\n";
    const start = source.indexOf("large models");
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie }, payload: { path: "main.tex", content: source } });
    const comment = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: adminCookie }, payload: { path: "main.tex", startOffset: start, endOffset: start + 12, content: "Clarify the model" } });
    expect(comment.statusCode).toBe(201);
    const editor = await createUser(app, adminCookie, "anchor-editor", "Anchor Editor");
    const editorCookie = await login(app, "anchor-editor", "reader-password");
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${editor.id}`, headers: { cookie: adminCookie }, payload: { permission: "edit" } });
    const owner = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const editingPeer = await TestPeer.connect(app, projectId, editorCookie, { id: editor.id, username: "anchor-editor", name: "Anchor Editor" });
    const ownerText = owner.doc.getText("source:main.tex");
    const editorText = editingPeer.doc.getText("source:main.tex");
    const undo = new Y.UndoManager(ownerText, { captureTimeout: 0 });
    const loadComment = async () => {
      const response = await app.inject({ method: "GET", url: `/api/projects/${projectId}/comments?path=main.tex`, headers: { cookie: editorCookie } });
      expect(response.statusCode).toBe(200);
      const persisted = fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8");
      expect(response.json().comments[0].anchorSourceHash).toBe(createHash("sha256").update(persisted, "utf8").digest("hex"));
      return response.json().comments[0];
    };
    try {
      editorText.insert(start + 5, " language");
      await waitFor(() => ownerText.toString().includes("large language models"));
      expect((await editingPeer.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", startOffset: start, endOffset: start + 21, orphaned: false });
      ownerText.delete(start, 21);
      await waitFor(() => !editorText.toString().includes("large language models"));
      expect((await owner.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", orphaned: true });
      undo.undo();
      await waitFor(() => editorText.toString().includes("large language models"));
      expect((await owner.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", startOffset: start, endOffset: start + 21, orphaned: false });
      owner.doc.transact(() => {
        ownerText.delete(start, 21);
        ownerText.insert(start, "small language models");
      });
      await waitFor(() => editorText.toString().includes("small language models"));
      expect((await owner.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", orphaned: true });
      owner.doc.transact(() => {
        ownerText.delete(start, 21);
        ownerText.insert(start, "large language model");
      });
      await waitFor(() => editorText.toString().includes("large language model."));
      expect((await owner.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", orphaned: true });
      ownerText.insert(start + 20, "s");
      await waitFor(() => editorText.toString().includes("large language models"));
      expect((await owner.flush()).ok).toBe(true);
      expect(await loadComment()).toMatchObject({ selectedText: "large language models", startOffset: start, endOffset: start + 21, orphaned: false });
    } finally {
      undo.destroy(); owner.destroy(); editingPeer.destroy();
    }
  });

  it.each(["idle", "continue", "undo"] as const)("retries failed comment-anchor persistence without discarding its baseline (%s)", async (mode) => {
    const continuedEdits = mode !== "idle";
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Retry comment anchors" } });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nWe use large models.\n\\end{document}\n";
    const start = source.indexOf("large models");
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie }, payload: { path: "main.tex", content: source } });
    const createdComment = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: adminCookie }, payload: { path: "main.tex", startOffset: start, endOffset: start + 12, content: "Review the model" } });
    expect(createdComment.statusCode).toBe(201);
    const commentId = createdComment.json().comment.id as string;
    const loadAnchor = () => db.prepare("SELECT selected_text, start_offset, end_offset, orphaned FROM comments WHERE id = ?").get(commentId);
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    db.exec(`CREATE TEMP TRIGGER fail_comment_anchor BEFORE UPDATE OF start_offset ON comments
      WHEN OLD.id = '${commentId}' BEGIN SELECT RAISE(ABORT, 'simulated comment metadata failure'); END`);
    try {
      const text = peer.doc.getText("source:main.tex");
      if (continuedEdits) {
        text.insert(start + 5, " language");
        peer.doc.transact(() => {
          text.delete(start, 21);
          text.insert(start, "small language models");
        });
      } else {
        text.insert(0, "% note\n");
      }
      await expect(peer.flush()).rejects.toMatchObject({ failedPaths: ["main.tex"] });
      // The source is already durable, but the old DB baseline and exact
      // operations must remain available until the comment transaction succeeds.
      expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8")).toBe(text.toString());
      expect(loadAnchor()).toMatchObject({ selected_text: "large models", start_offset: start, orphaned: 0 });
      if (mode === "undo") {
        peer.doc.transact(() => {
          text.delete(0, text.length);
          text.insert(0, source);
        });
        // The DB never advanced, so undo needs no metadata update, but it
        // must still restore the already-written source file on disk.
        expect((await peer.flush()).ok).toBe(true);
        expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8")).toBe(source);
        expect(loadAnchor()).toMatchObject({ selected_text: "large models", start_offset: start, end_offset: start + 12, orphaned: 0 });
        return;
      }
      if (continuedEdits) {
        text.insert(0, "% note\n");
        await expect(peer.flush()).rejects.toMatchObject({ failedPaths: ["main.tex"] });
      }
      db.exec("DROP TRIGGER fail_comment_anchor");
      if (continuedEdits) {
        expect((await peer.flush()).ok).toBe(true);
        // A diff from the original source would miss the intermediate partial
        // edit and would not preserve this last attached quote.
        expect(loadAnchor()).toMatchObject({ selected_text: "large language models", orphaned: 1 });
        peer.doc.transact(() => {
          text.delete(start + 7, 21);
          text.insert(start + 7, "large language models");
        });
        expect((await peer.flush()).ok).toBe(true);
      } else {
        // Do not issue another flush or HTTP comment read: the scheduled retry
        // must finish even when the user has stopped typing.
        await waitFor(() => (loadAnchor() as { start_offset: number }).start_offset === start + 7, 4000);
      }
      expect(loadAnchor()).toMatchObject({
        selected_text: continuedEdits ? "large language models" : "large models",
        start_offset: start + 7, end_offset: start + 7 + (continuedEdits ? 21 : 12), orphaned: 0
      });
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_comment_anchor");
      peer.destroy();
    }
  });

  it("closes all removed member sessions in that project without disconnecting their other projects", async () => {
    const username = "removed-member";
    const member = await createUser(app, adminCookie, username, "Removed Member");
    const cookie = await login(app, username, "reader-password");
    const createSharedProject = async (name: string) => {
      const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name } });
      expect(created.statusCode).toBe(201);
      const id = created.json().project.id as string;
      const shared = await app.inject({ method: "PUT", url: `/api/projects/${id}/members/${member.id}`,
        headers: { cookie: adminCookie }, payload: { permission: "edit" } });
      expect(shared.statusCode).toBe(200);
      return id;
    };
    const projectId = await createSharedProject("Session revocation");
    const otherProjectId = await createSharedProject("Unaffected session");
    const identity = { id: member.id, username, name: "Removed Member" };
    const [owner, first, second, other] = await Promise.all([
      TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" }),
      TestPeer.connect(app, projectId, cookie, identity),
      TestPeer.connect(app, projectId, cookie, identity),
      TestPeer.connect(app, otherProjectId, cookie, identity)
    ]);
    try {
      await waitFor(() => owner.awareness.getStates().size === 3);
      const membership = `/api/projects/${projectId}/members/${member.id}`;
      const downgraded = await app.inject({ method: "PUT", url: membership, headers: { cookie: adminCookie }, payload: { permission: "read" } });
      expect(downgraded.statusCode).toBe(200);
      await waitFor(() => [first, second].every((peer) => peer.permissionChanges.includes("read")));
      const ownerText = owner.doc.getText("source:main.tex");
      ownerText.insert(0, "% Still shared with readers\n");
      await waitFor(() => [first, second].every((peer) => peer.doc.getText("source:main.tex").toString() === ownerText.toString()));

      const removed = await app.inject({ method: "DELETE", url: membership, headers: { cookie: adminCookie } });
      expect(removed.statusCode).toBe(200);
      // The test peers handle the notification without closing the socket; the
      // server must enforce revocation on its own.
      await waitFor(() => [first, second].every((peer) => !peer.connected && peer.permissionChanges.includes("revoked")));
      await waitFor(() => owner.awareness.getStates().size === 1);
      ownerText.insert(0, "% Edited after removal\n");
      expect((await owner.flush()).ok).toBe(true);
      for (const peer of [first, second]) expect(peer.doc.getText("source:main.tex").toString()).not.toContain("Edited after removal");
      expect(other.connected).toBe(true);
      other.doc.getText("source:main.tex").insert(0, "% Other project still editable\n");
      expect((await other.flush()).ok).toBe(true);
    } finally {
      for (const peer of [owner, first, second, other]) peer.destroy();
    }
  });

  it("merges concurrent edits, persists them, exposes each active session and rejects read-only writes", async () => {
    const editor = await createUser(app, adminCookie, "collab-editor", "Collaborative Editor");
    const reader = await createUser(app, adminCookie, "collab-reader", "Collaborative Reader");
    const editorCookie = await login(app, "collab-editor", "editor-password");
    const readerCookie = await login(app, "collab-reader", "reader-password");
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Concurrent paper" }
    });
    const projectId = created.json().project.id as string;
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${editor.id}`,
      headers: { cookie: adminCookie }, payload: { permission: "edit" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${reader.id}`,
      headers: { cookie: adminCookie }, payload: { permission: "read" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "appendix.tex", content: "\\section{Appendix}\n" }
    });
    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: {
        path: "standalone.tex",
        content: "\\documentclass{article}\n\\begin{document}\nStandalone.\n\\end{document}\n"
      }
    });

    const peers = await Promise.all([
      TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" }),
      TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" }),
      TestPeer.connect(app, projectId, editorCookie, { id: editor.id, username: "collab-editor", name: "Collaborative Editor" }),
      TestPeer.connect(app, projectId, readerCookie, { id: reader.id, username: "collab-reader", name: "Collaborative Reader" })
    ]);
    const [owner, secondOwnerSession, editingPeer, readPeer] = peers;
    try {
      await waitFor(() => owner.awareness.getStates().size === 4);
      const sessions = [...owner.awareness.getStates().values()];
      expect(sessions.filter((state) => state.user?.id === adminId)).toHaveLength(2);
      expect(sessions.find((state) => state.user?.id === editor.id)?.user).toMatchObject({
        username: "collab-editor", name: "Collaborative Editor", permission: "edit"
      });
      readPeer.awareness.setLocalStateField("cursor", { anchor: {}, head: {} });
      await waitFor(() => [...owner.awareness.getStates().values()].some((state) => state.user?.id === reader.id && state.cursor));

      const ownerText = owner.doc.getText("source:main.tex");
      const editorText = editingPeer.doc.getText("source:main.tex");
      owner.pauseUpdates = true;
      editingPeer.pauseUpdates = true;
      ownerText.insert(0, "% owner session\n");
      editorText.insert(0, "% editor session\n");
      owner.resumeUpdates();
      editingPeer.resumeUpdates();
      await waitFor(() => ownerText.toString() === editorText.toString()
        && secondOwnerSession.doc.getText("source:main.tex").toString() === ownerText.toString());
      expect(ownerText.toString()).toContain("% owner session");
      expect(ownerText.toString()).toContain("% editor session");

      const receipt = await owner.flush();
      expect(receipt.revision).toBeGreaterThan(0);
      expect(new Date(receipt.persistedAt).toISOString()).toBe(receipt.persistedAt);
      const repeatedReceipt = await owner.flush();
      expect(repeatedReceipt.revision).toBe(receipt.revision);
      const diskContent = fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8");
      expect(diskContent).toBe(ownerText.toString());
      const persistedDoc = new Y.Doc();
      Y.applyUpdate(persistedDoc, collaborationStateUpdate(fs.readFileSync(collaborationStatePath(config, projectId))));
      expect(persistedDoc.getText("source:main.tex").toString()).toBe(diskContent);
      persistedDoc.destroy();

      const ownerEditStart = diskContent.indexOf("% owner session");
      expect(ownerEditStart).toBeGreaterThanOrEqual(0);
      const selectionHistory = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/edit-history?path=main.tex&start=${ownerEditStart}&end=${ownerEditStart + "% owner session".length}&sourceHash=${createHash("sha256").update(diskContent).digest("hex")}`,
        headers: { cookie: adminCookie }
      });
      expect(selectionHistory.statusCode).toBe(200);
      const staleHistory = await app.inject({
        method: "GET", url: `/api/projects/${projectId}/edit-history?path=main.tex&start=0&end=4&sourceHash=${createHash("sha256").update(`prefix${diskContent}`).digest("hex")}`,
        headers: { cookie: adminCookie }
      });
      expect(staleHistory.statusCode).toBe(409);
      expect(staleHistory.json().code).toBe("SELECTION_HISTORY_SOURCE_CHANGED");
      expect(selectionHistory.json().entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ authors: expect.arrayContaining([expect.objectContaining({ id: adminId })]) })
      ]));

      const acceptedContent = ownerText.toString();
      for (const cookie of [editorCookie, readerCookie]) {
        expect((await app.inject({ method: "GET", url: `/api/projects/${projectId}/edit-history/stats`, headers: { cookie } })).statusCode).toBe(403);
        expect((await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/edit-history`, headers: { cookie } })).statusCode).toBe(403);
      }
      const editStats = await app.inject({ method: "GET", url: `/api/projects/${projectId}/edit-history/stats`, headers: { cookie: adminCookie } });
      expect(editStats.statusCode).toBe(200);
      expect(editStats.json().payloadBytes).toBeGreaterThan(0);
      const snapshotCount = db.prepare("SELECT COUNT(*) AS n FROM project_history_versions WHERE project_id = ?").get(projectId);
      const cleared = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}/edit-history`, headers: { cookie: adminCookie } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toMatchObject({ segmentCount: 0, payloadBytes: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM project_history_versions WHERE project_id = ?").get(projectId)).toEqual(snapshotCount);
      expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8")).toBe(acceptedContent);
      readPeer.doc.getText("source:main.tex").insert(0, "% forbidden read-only edit\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ownerText.toString()).toBe(acceptedContent);
      expect(editingPeer.doc.getText("source:main.tex").toString()).toBe(acceptedContent);

      const permissionChange = await app.inject({
        method: "PUT", url: `/api/projects/${projectId}/members/${editor.id}`,
        headers: { cookie: adminCookie }, payload: { permission: "read" }
      });
      expect(permissionChange.statusCode).toBe(200);
      await waitFor(() => editingPeer.permissionChanges.includes("read"));
      // The collaboration service uses a dedicated, prepared authorization
      // query on the WebSocket hot path, but must still observe a permission
      // row updated after this socket was attached.
      const contentBeforeDowngradedWrite = ownerText.toString();
      editingPeer.doc.getText("source:main.tex").insert(0, "% forbidden downgraded edit\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ownerText.toString()).toBe(contentBeforeDowngradedWrite);
      const permissionRestore = await app.inject({
        method: "PUT", url: `/api/projects/${projectId}/members/${editor.id}`,
        headers: { cookie: adminCookie }, payload: { permission: "edit" }
      });
      expect(permissionRestore.statusCode).toBe(200);
      await waitFor(() => editingPeer.permissionChanges.includes("edit"));

      const staleAppendix = owner.doc.getText("source:appendix.tex");
      expect(staleAppendix.toString()).toContain("Appendix");
      const deleted = await app.inject({
        method: "DELETE", url: `/api/projects/${projectId}/file?path=appendix.tex`, headers: { cookie: adminCookie }
      });
      expect(deleted.statusCode).toBe(200);
      await waitFor(() => staleAppendix.toString() === "");
      staleAppendix.insert(0, "% late edit after deletion\n");
      await waitFor(() => staleAppendix.toString() === "");
      await owner.flush();
      expect(fs.existsSync(path.join(config.projectsDir, projectId, "source", "appendix.tex"))).toBe(false);

      const [ownerCompile, editorCompile] = await Promise.all([
        app.inject({ method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: adminCookie } }),
        app.inject({ method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: editorCookie } })
      ]);
      expect(ownerCompile.json()).toMatchObject({ ok: true });
      expect(editorCompile.json()).toMatchObject({ ok: true, runId: ownerCompile.json().runId });
      await waitFor(() => {
        const states = owner.doc.getMap("texlite:meta").get("compileStates") as Record<string, { status?: string; runId?: string }> | undefined;
        const state = states?.["main.tex"];
        return state?.status === "succeeded" && state.runId === ownerCompile.json().runId;
      });
      const standaloneCompile = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: editorCookie },
        payload: { mainFile: "standalone.tex" }
      });
      expect(standaloneCompile.json()).toMatchObject({ ok: true, mainFile: "standalone.tex" });
      await waitFor(() => {
        const states = owner.doc.getMap("texlite:meta").get("compileStates") as Record<string, { status?: string; runId?: string }> | undefined;
        return states?.["main.tex"]?.runId === ownerCompile.json().runId
          && states?.["standalone.tex"]?.status === "succeeded"
          && states["standalone.tex"].runId === standaloneCompile.json().runId;
      });
      const cleanCache = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/compile/clean`, headers: { cookie: adminCookie },
        payload: { mainFile: "main.tex", mode: "cache" }
      });
      expect(cleanCache.json()).toMatchObject({ ok: true, mode: "cache", retainedPdf: true });
      await waitFor(() => {
        const states = owner.doc.getMap("texlite:meta").get("compileStates") as Record<string, { status?: string; cleanMode?: string }> | undefined;
        return states?.["main.tex"]?.status === "cleaned" && states["main.tex"]?.cleanMode === "cache";
      });
      const cleanArtifacts = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/compile/clean`, headers: { cookie: adminCookie },
        payload: { mainFile: "main.tex", mode: "artifacts" }
      });
      expect(cleanArtifacts.json()).toMatchObject({ ok: true, mode: "artifacts", retainedPdf: false });
      await waitFor(() => {
        const states = owner.doc.getMap("texlite:meta").get("compileStates") as Record<string, { status?: string; cleanMode?: string }> | undefined;
        return states?.["main.tex"]?.status === "cleaned" && states["main.tex"]?.cleanMode === "artifacts";
      });
    } finally {
      for (const peer of peers) peer.destroy();
    }
  });

  it("rejects missing or mismatched browser origins before joining a room even with a valid session", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Collaboration origin" }
    });
    const projectId = created.json().project.id as string;
    const connect = vi.spyOn(CollaborationService.prototype, "connect");
    try {
      for (const headers of [
        { cookie: adminCookie, host: "editor.test:3000" },
        { cookie: adminCookie, host: "editor.test:3000", origin: "null" },
        { cookie: adminCookie, host: "editor.test:3000", origin: "invalid" },
        { cookie: adminCookie, host: "editor.test:3000", origin: "http://editor.test:5173" },
        { cookie: adminCookie, host: "editor.test:3000", origin: "http://other.editor.test:3000" },
        { cookie: adminCookie, host: "editor.test:3000", origin: "https://editor.test:3000" },
        { cookie: adminCookie, host: "editor.test:8443", origin: "https://editor.test", "x-forwarded-proto": "https" },
        { cookie: adminCookie, host: "evil.test@editor.test", origin: "https://editor.test", "x-forwarded-proto": "https" },
        { cookie: adminCookie, host: "editor.test", origin: "https://editor.test/", "x-forwarded-proto": "https" }
      ]) {
        const closed = new Promise<number>((resolve, reject) => {
          void app.injectWS(`/api/collaboration/${projectId}`, { headers, socket: new Socket() }, {
            onInit: (socket) => {
              socket.once("close", resolve);
              socket.once("error", reject);
              socket.once("message", () => reject(new Error("Unexpected collaboration data")));
            }
          }).catch(reject);
        });
        expect(await closed, JSON.stringify(headers)).toBe(1008);
      }
      expect(connect).not.toHaveBeenCalled();

      for (const headers of [
        { cookie: adminCookie, host: "editor.test:443", origin: "https://editor.test", "x-forwarded-proto": "https" },
        { cookie: adminCookie, host: "editor.test:80", origin: "http://editor.test" },
        { cookie: adminCookie, host: "Editor.TEST", origin: "https://editor.test", "x-forwarded-proto": "HTTPS" },
        { cookie: adminCookie, host: "editor.test", origin: "https://editor.test", "x-forwarded-proto": "https, http" },
        { cookie: adminCookie, host: "[2001:DB8::1]:3000", origin: "http://[2001:db8::1]:3000" }
      ]) {
        const opened = await new Promise<WebSocket>((resolve, reject) => {
          void app.injectWS(`/api/collaboration/${projectId}`, { headers, socket: new Socket() }, {
            onInit: (socket) => {
              socket.once("message", () => resolve(socket));
              socket.once("close", (code) => reject(new Error(`Rejected valid origin ${JSON.stringify(headers)}: ${code}`)));
              socket.once("error", reject);
            }
          }).catch(reject);
        });
        await new Promise<void>((resolve) => {
          opened.once("close", () => resolve());
          opened.close();
        });
      }
    } finally {
      connect.mockRestore();
    }
  });

  it("re-syncs a live peer upgraded from read to edit after dropped updates so later edits persist", async () => {
    const member = await createUser(app, adminCookie, "resync-editor", "Resync Editor");
    const memberCookie = await login(app, "resync-editor", "reader-password");
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Permission resync" }
    });
    const projectId = created.json().project.id as string;
    const membership = `/api/projects/${projectId}/members/${member.id}`;
    expect((await app.inject({ method: "PUT", url: membership, headers: { cookie: adminCookie }, payload: { permission: "edit" } })).statusCode).toBe(200);

    const [owner, editor] = await Promise.all([
      TestPeer.connect(app, projectId, adminCookie, { id: "admin", username: "admin", name: "Admin" }),
      TestPeer.connect(app, projectId, memberCookie, { id: member.id, username: "resync-editor", name: "Resync Editor" })
    ]);
    try {
      const ownerText = owner.doc.getText("source:main.tex");
      const editorText = editor.doc.getText("source:main.tex");
      const baseline = ownerText.toString();

      expect((await app.inject({ method: "PUT", url: membership, headers: { cookie: adminCookie }, payload: { permission: "read" } })).statusCode).toBe(200);
      await waitFor(() => editor.permissionChanges.includes("read"));

      // Simulate an in-flight/kept edit dropped by the server while read-only.
      editorText.insert(0, "% dropped-while-read\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ownerText.toString()).toBe(baseline);

      // Re-granting edit must re-sync missing clocks so later edits do not stall in pendingStructs.
      expect((await app.inject({ method: "PUT", url: membership, headers: { cookie: adminCookie }, payload: { permission: "edit" } })).statusCode).toBe(200);
      await waitFor(() => editor.permissionChanges.includes("edit"));

      editorText.insert(editorText.length, "\n% post-upgrade-edit\n");
      expect((await editor.flush()).ok).toBe(true);
      await waitFor(() => ownerText.toString().includes("% post-upgrade-edit"));
      const onDisk = fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8");
      expect(onDisk).toContain("% dropped-while-read");
      expect(onDisk).toContain("% post-upgrade-edit");
    } finally {
      owner.destroy();
      editor.destroy();
    }
  });

  it.each([["edit", "read"], ["read", "edit"]] as const)("sends %s → %s access changes made before a peer connects", async (before, after) => {
    const username = `handshake-${after}`;
    const member = await createUser(app, adminCookie, username, "Handshake Member");
    const cookie = await login(app, username, "reader-password");
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Handshake access" } });
    const id = created.json().project.id as string;
    const changePermission = (permission: string) => app.inject({ method: "PUT", url: `/api/projects/${id}/members/${member.id}`,
      headers: { cookie: adminCookie }, payload: { permission } });
    expect((await changePermission(before)).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/projects/${id}`, headers: { cookie } })).json().project.permission).toBe(before);
    expect((await changePermission(after)).statusCode).toBe(200);
    const peer = await TestPeer.connect(app, id, cookie, { id: member.id, username, name: "Handshake Member" });
    try { expect(peer.permissionChanges).toEqual([after]); }
    finally { peer.destroy(); }
  });

  it("forces a legacy collaboration handshake to reload instead of accepting an incompatible client", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Protocol migration" }
    });
    const projectId = created.json().project.id as string;
    const epochs: string[] = [];
    const closed = new Promise<number>((resolve) => {
      void app.injectWS(`/api/collaboration/${projectId}`, { headers: { cookie: adminCookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() }, {
        onInit: (createdSocket) => {
          createdSocket.binaryType = "arraybuffer";
          createdSocket.on("message", (data) => {
            const decoder = decoding.createDecoder(rawData(data));
            if (decoding.readVarUint(decoder) !== MESSAGE_PROTOCOL) return;
            const epoch = decoding.readVarString(decoder);
            epochs.push(epoch);
            // Deliberately omit the protocol version, as a browser loaded from
            // before the versioned handshake would do.
            const acknowledgement = encoding.createEncoder();
            encoding.writeVarUint(acknowledgement, MESSAGE_PROTOCOL);
            encoding.writeVarString(acknowledgement, epoch);
            if (createdSocket.readyState === WebSocket.OPEN) createdSocket.send(encoding.toUint8Array(acknowledgement));
          });
          createdSocket.once("close", (code) => resolve(code));
        },
        onOpen: () => undefined
      });
    });
    const closeCode = await closed;
    expect(closeCode).toBe(4001);
    expect(epochs.length).toBeGreaterThanOrEqual(2);
    expect(epochs[0]).toMatch(/^3:[a-f0-9-]{36}$/i);
    expect(epochs[1]).toContain(":reload");
  });

  it("serializes format commits per file and grants the next session after a flush", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Formatter lease" }
    });
    const projectId = created.json().project.id as string;
    const first = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const second = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const third = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const fourth = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const firstLease = await first.acquireFormatLease("main.tex");
      const secondLeasePromise = second.acquireFormatLease("main.tex");
      await new Promise((resolve) => setTimeout(resolve, 20));
      const thirdLeasePromise = third.acquireFormatLease("main.tex");
      await new Promise((resolve) => setTimeout(resolve, 20));
      const fourthLeasePromise = fourth.acquireFormatLease("main.tex");
      await new Promise((resolve) => setTimeout(resolve, 40));

      first.doc.getText("source:main.tex").insert(0, "% formatted once\n");
      await first.flush();
      await first.releaseFormatLease("main.tex", firstLease.token);
      const secondLease = await secondLeasePromise;
      expect(secondLease.token).not.toBe(firstLease.token);
      await second.releaseFormatLease("main.tex", secondLease.token);
      const thirdLease = await thirdLeasePromise;
      await third.releaseFormatLease("main.tex", thirdLease.token);
      const fourthLease = await fourthLeasePromise;
      await fourth.releaseFormatLease("main.tex", fourthLease.token);
      expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8"))
        .toContain("% formatted once");
    } finally {
      first.destroy();
      second.destroy();
      third.destroy();
      fourth.destroy();
    }
  });

  it("releases a format lease when its websocket disconnects", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Formatter disconnect" }
    });
    const projectId = created.json().project.id as string;
    const first = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const second = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const firstLease = await first.acquireFormatLease("main.tex");
      await waitFor(() => second.formatLeaseDurations.has("main.tex"));
      expect(second.formatLeaseDurations.get("main.tex")).toBeGreaterThan(0);
      expect(second.formatLeaseDurations.get("main.tex")).toBeLessThanOrEqual(45_000);
      const secondLeasePromise = second.acquireFormatLease("main.tex");
      first.destroy();
      const secondLease = await secondLeasePromise;
      expect(secondLease.token).not.toBe(firstLease.token);
      await second.releaseFormatLease("main.tex", secondLease.token);
    } finally {
      first.destroy();
      second.destroy();
    }
  });

  it.each(["\n", "\r\n"])("recovers a Yjs update that was durable before its source-file rename (%j)", async (ending) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Crash recovery paper" }
    });
    const projectId = created.json().project.id as string;
    const recoveredContent = "\\documentclass{article}\n\\begin{document}\nRecovered draft.\n\\end{document}\n";
    const persisted = new Y.Doc();
    const file = path.join(config.projectsDir, projectId, "source", "main.tex");
    fs.writeFileSync(file, "Previous draft." + ending);
    const onDisk = recoveredContent.replaceAll("\n", ending);
    persisted.getText("source:main.tex").insert(0, onDisk);
    const statePath = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), randomUUID());
    persisted.destroy();

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:main.tex").toString() === recoveredContent);
      await waitFor(() => fs.readFileSync(file, "utf8") === onDisk);
      const receipt = await peer.flush();
      expect(receipt.revision).toBeGreaterThan(0);
      const oldReader = new Y.Doc();
      try {
        expect(() => Y.applyUpdate(oldReader, fs.readFileSync(statePath))).toThrow();
      } finally { oldReader.destroy(); }
    } finally { peer.destroy(); }
  });

  it("does not restore a stale running compile state after room recovery", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Stale compile state" }
    });
    const projectId = created.json().project.id as string;
    const staleRunId = randomUUID();
    const persisted = new Y.Doc();
    const persistedMeta = persisted.getMap("texlite:meta");
    persistedMeta.set("compileStates", {
      "main.tex": {
        mainFile: "main.tex", runId: staleRunId, status: "running",
        requestedBy: { id: adminId, username: "admin", name: "Administrator" },
        updatedAt: new Date().toISOString()
      }
    });
    persistedMeta.set("chktexSettingsRevision", "stale-chktex-revision");
    persistedMeta.set("filesEvent", { kind: "delete", path: "sec1.tex", revision: "stale-file-event" });
    persistedMeta.set("commentsRevision", "stale-comments");
    persistedMeta.set("dictionaryRevision", "stale-dictionary");
    persistedMeta.set("historyWarning", true);
    persistedMeta.set("sourceFileSizes", [{ path: "main.tex", size: 1, mtimeMs: 1 }]);
    const statePath = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), randomUUID());
    persisted.destroy();

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.authoritativeCompileStates !== null);
      expect(peer.authoritativeCompileStates).toEqual({});
      await waitFor(() => {
        const meta = peer.doc.getMap("texlite:meta");
        return meta.size === 0;
      });
      await waitFor(() => {
        const repaired = new Y.Doc();
        try {
          Y.applyUpdate(repaired, collaborationStateUpdate(fs.readFileSync(statePath)));
          return repaired.getMap("texlite:meta").size === 0;
        } finally { repaired.destroy(); }
      });
    } finally { peer.destroy(); }
  });

  it("quarantines stale texlite:meta replayed via SyncStep2 after a cold restart without dropping source edits", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Stale meta replay" }
    });
    const projectId = created.json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };
    const createdFile = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "sec1.tex", content: "Recreated section.\n" }
    });
    expect(createdFile.statusCode).toBe(201);

    const livePeer = await TestPeer.connect(app, projectId, adminCookie, identity);
    const liveObservedChanges: Array<{ keys: string[]; meta: Record<string, unknown> }> = [];
    livePeer.doc.getMap("texlite:meta").observe((event) => {
      if (event.changes.keys.size === 0) return;
      liveObservedChanges.push({
        keys: [...event.changes.keys.keys()],
        meta: livePeer.doc.getMap("texlite:meta").toJSON()
      });
    });

    // Simulate a stale IndexedDB cache from an older server session where
    // sec1.tex had been deleted before a cold room restart, alongside a real
    // offline text edit that must still merge cleanly.
    const staleCache = new Y.Doc();
    staleCache.clientID = 0xffff_fffe;
    const staleMeta = staleCache.getMap("texlite:meta");
    staleMeta.set("filesEvent", { kind: "delete", path: "sec1.tex", revision: "stale-delete-rev" });
    staleMeta.set("historyWarning", true);
    staleMeta.set("commentsRevision", "stale-comments-rev");
    staleMeta.set("dictionaryRevision", "stale-dictionary-rev");
    staleMeta.set("chktexSettingsRevision", "stale-chktex-rev");
    staleMeta.set("sourceFileSizes", [{ path: "sec1.tex", size: 999, mtimeMs: 1 }]);
    staleCache.getText("source:sec1.tex").insert(0, "% offline edit\n");
    const staleBytes = Y.encodeStateAsUpdate(staleCache);
    staleCache.destroy();

    const reconnectingPeer = await TestPeer.connect(app, projectId, adminCookie, identity, (doc) => {
      Y.applyUpdate(doc, staleBytes, REMOTE_ORIGIN);
    });
    try {
      await waitFor(() => livePeer.doc.getText("source:sec1.tex").toString().includes("% offline edit\n"));
      await waitFor(() => reconnectingPeer.doc.getMap("texlite:meta").size === 0);
      expect(livePeer.doc.getMap("texlite:meta").toJSON()).toEqual({});
      expect(liveObservedChanges).toEqual([]);
    } finally {
      reconnectingPeer.destroy();
      livePeer.destroy();
    }
  });

  it("keeps live server texlite:meta when a reconnecting peer replays a higher-clientID stale entry", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Higher clientID stale meta" }
    });
    const projectId = created.json().project.id as string;
    const identity = { id: adminId, username: "admin", name: "Administrator" };

    const livePeer = await TestPeer.connect(app, projectId, adminCookie, identity);
    try {
      const createdFile = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "sec1.tex", content: "Live section.\n" }
      });
      expect(createdFile.statusCode).toBe(201);
      await waitFor(() => (livePeer.doc.getMap("texlite:meta").get("filesEvent") as { path?: string } | undefined)?.path === "sec1.tex");
      const liveEvent = livePeer.doc.getMap("texlite:meta").get("filesEvent") as { kind: string; path: string; revision: string };
      expect(liveEvent.kind).toBe("update");

      const seenRevisions: string[] = [];
      livePeer.doc.getMap("texlite:meta").observe((event) => {
        if (!event.changes.keys.has("filesEvent")) return;
        const next = livePeer.doc.getMap("texlite:meta").get("filesEvent") as { revision?: string } | undefined;
        if (next?.revision) seenRevisions.push(next.revision);
      });

      const staleCache = new Y.Doc();
      staleCache.clientID = 0xffff_fffe;
      staleCache.getMap("texlite:meta").set("filesEvent", { kind: "delete", path: "sec1.tex", revision: "stale-higher-id" });
      const staleBytes = Y.encodeStateAsUpdate(staleCache);
      staleCache.destroy();

      const reconnectingPeer = await TestPeer.connect(app, projectId, adminCookie, identity, (doc) => {
        Y.applyUpdate(doc, staleBytes, REMOTE_ORIGIN);
      });
      try {
        await waitFor(() => {
          const event = reconnectingPeer.doc.getMap("texlite:meta").get("filesEvent") as { revision?: string } | undefined;
          return event?.revision === liveEvent.revision;
        });
        expect(livePeer.doc.getMap("texlite:meta").get("filesEvent")).toEqual(liveEvent);
        expect(seenRevisions).not.toContain("stale-higher-id");
      } finally {
        reconnectingPeer.destroy();
      }
    } finally {
      livePeer.destroy();
    }
  });

  it("removes a replayed completed compile state when it is no longer the latest run", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Replayed completed state" }
    });
    const projectId = created.json().project.id as string;
    const staleRunId = randomUUID();
    const currentRunId = randomUUID();
    const now = Date.now();
    db.prepare(`INSERT INTO compile_runs
      (id, project_id, requested_by, main_file, status, log, created_at, finished_at)
      VALUES (?, ?, ?, 'main.tex', 'succeeded', '', ?, ?), (?, ?, ?, 'main.tex', 'succeeded', '', ?, ?)`)
      .run(
        staleRunId, projectId, adminId, new Date(now - 1_000).toISOString(), new Date(now - 900).toISOString(),
        currentRunId, projectId, adminId, new Date(now).toISOString(), new Date(now).toISOString()
      );
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      peer.doc.getMap("texlite:meta").set("compileStates", {
        "main.tex": {
          mainFile: "main.tex", runId: staleRunId, status: "succeeded",
          requestedBy: { id: adminId, username: "admin", name: "Administrator" },
          updatedAt: new Date().toISOString()
        }
      });
      await waitFor(() => peer.doc.getMap("texlite:meta").get("compileStates") === undefined);
    } finally {
      peer.destroy();
      db.prepare("DELETE FROM compile_runs WHERE id IN (?, ?)").run(staleRunId, currentRunId);
    }
  });

  it("recompiles a changed collaborative source despite a colliding manifest generation", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Compile generation collision" }
    });
    const projectId = created.json().project.id as string;
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const first = await app.inject({ method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: adminCookie } });
      expect(first.json()).toMatchObject({ ok: true, skipped: false });
      const firstRunId = first.json().runId as string;

      const unchanged = await app.inject({ method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: adminCookie } });
      expect(unchanged.json()).toMatchObject({ ok: true, skipped: true, runId: firstRunId });
      await waitFor(() => {
        const states = peer.doc.getMap("texlite:meta").get("compileStates") as Record<string, { runId?: string }> | undefined;
        return states?.["main.tex"]?.runId === firstRunId;
      });

      peer.doc.getText("source:main.tex").insert(0, "% newer collaborative source\n");
      const receipt = await peer.flush();
      const targetsRoot = path.join(config.projectsDir, projectId, "output", ".texlite", "targets");
      const target = fs.readdirSync(targetsRoot).find((entry) => fs.existsSync(path.join(targetsRoot, entry, "latest.json")));
      expect(target).toBeTruthy();
      const manifestPath = path.join(targetsRoot, target!, "latest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      // A collaboration room's in-memory revision can restart from a small
      // value. Reproduce the former fast-path collision without changing the
      // source revision recorded in the manifest.
      manifest.generation = JSON.stringify({
        mainFile: "main.tex", engine: "pdflatex", latexmkrc: null,
        persistedRevision: receipt.revision, sourceGeneration: 0, extraArgs: []
      });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      const changed = await app.inject({ method: "POST", url: `/api/projects/${projectId}/compile`, headers: { cookie: adminCookie } });
      expect(changed.json()).toMatchObject({ ok: true, skipped: false });
      expect(changed.json().runId).not.toBe(firstRunId);
    } finally {
      peer.destroy();
    }
  });

  it("advertises an active database compile when the room had no live metadata", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Queued compile handshake" }
    });
    const projectId = created.json().project.id as string;
    const runId = randomUUID();
    db.prepare(`INSERT INTO compile_runs
      (id, project_id, requested_by, main_file, status, created_at)
      VALUES (?, ?, ?, 'main.tex', 'queued', ?)`).run(runId, projectId, adminId, new Date().toISOString());
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.authoritativeCompileStates?.["main.tex"] !== undefined);
      expect(peer.authoritativeCompileStates?.["main.tex"]).toMatchObject({ runId, mainFile: "main.tex", status: "queued" });
    } finally {
      peer.destroy();
      db.prepare("DELETE FROM compile_runs WHERE id = ?").run(runId);
    }
  });

  it("repairs an oversized recovered Yjs text from the authoritative source file", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Oversized recovery" }
    });
    const projectId = created.json().project.id as string;
    const sourcePath = path.join(config.projectsDir, projectId, "source", "main.tex");
    const sourceContent = fs.readFileSync(sourcePath, "utf8");
    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, "x".repeat(maxCollaborativeFileBytes(config) + 1));
    fs.mkdirSync(path.dirname(collaborationStatePath(config, projectId)), { recursive: true });
    fs.writeFileSync(collaborationStatePath(config, projectId), Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), randomUUID());
    persisted.destroy();

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:main.tex").toString() === sourceContent);
      const repaired = new Y.Doc();
      Y.applyUpdate(repaired, collaborationStateUpdate(fs.readFileSync(collaborationStatePath(config, projectId))));
      expect(repaired.getText("source:main.tex").toString()).toBe(sourceContent);
      repaired.destroy();
    } finally { peer.destroy(); }
  });

  it("rejects an oversized live edit and restores the last persisted source", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Oversized live edit" }
    });
    const projectId = created.json().project.id as string;
    const sourcePath = path.join(config.projectsDir, projectId, "source", "main.tex");
    const sourceContent = fs.readFileSync(sourcePath, "utf8");
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const text = peer.doc.getText("source:main.tex");
      peer.doc.transact(() => {
        text.delete(0, text.length);
        text.insert(0, "x".repeat(maxCollaborativeFileBytes(config) + 1));
      });
      await expect(peer.flush()).rejects.toMatchObject({ failedPaths: ["main.tex"] });
      await waitFor(() => text.toString() === sourceContent, 10_000);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(sourceContent);
    } finally { peer.destroy(); }
  }, 15_000);

  it("disconnects a user's active WebSocket connection across rooms when disabled by admin", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Disabled user disconnect" }
    });
    const projectId = created.json().project.id as string;
    const user = await createUser(app, adminCookie, "ws-disabled-user", "Disabled User");
    const userCookie = await login(app, "ws-disabled-user", "reader-password");

    await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${user.id}`, headers: { cookie: adminCookie },
      payload: { permission: "edit" }
    });

    const peer = await TestPeer.connect(app, projectId, userCookie, { id: user.id, username: "ws-disabled-user", name: "Disabled User" });
    try {
      expect(peer.connected).toBe(true);

      // Disable the user via admin API
      const patchRes = await app.inject({
        method: "PATCH", url: `/api/admin/users/${user.id}`, headers: { cookie: adminCookie },
        payload: { disabled: true }
      });
      expect(patchRes.statusCode).toBe(200);

      await waitFor(() => !peer.connected, 3000);
      expect(peer.connected).toBe(false);
    } finally {
      peer.destroy();
    }
  });

  it("rejects flush and identifies failed paths when a dirty file fails to write to disk", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Flush Error Project" }
    });
    const projectId = created.json().project.id as string;
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const peer = await TestPeer.connect(app, projectId, adminCookie, {
      id: adminUser.id, username: adminUser.username, name: adminUser.display_name
    });
    try {
      const text = peer.doc.getText("source:main.tex");
      text.insert(0, "New dirty text\n");

      // Spy on writeFileSync to fail for main.tex temporary file
      const originalWriteFileSync = fs.writeFileSync.bind(fs);
      const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
        if (String(file).includes("main.tex.collaboration")) {
          throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
        }
        return originalWriteFileSync(file, data, options as any);
      }) as typeof fs.writeFileSync);

      try {
        await expect(peer.flush()).rejects.toThrow(/Failed to persist|main\.tex/);
      } finally {
        writeSpy.mockRestore();
      }

      // After restoring writeFileSync, a subsequent flush succeeds
      const successfulReceipt = await peer.flush();
      expect(successfulReceipt.ok).toBe(true);
      expect(successfulReceipt.failedPaths).toEqual([]);
    } finally {
      peer.destroy();
    }
  });

  it("does not create a room when a collaborative source file cannot be read", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Unreadable source" }
    });
    const projectId = created.json().project.id as string;
    const sourcePath = path.join(config.projectsDir, projectId, "source", "main.tex");
    const service = new CollaborationService(config, db);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    let closeCode: number | null = null;
    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, "readFile").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
      if (path.resolve(String(file)) === path.resolve(sourcePath)) {
        return Promise.reject(Object.assign(new Error("simulated read failure"), { code: "EIO" }));
      }
      return (originalReadFile as (...parameters: unknown[]) => unknown)(file, ...args);
    }) as never);
    try {
      const socket = {
        readyState: WebSocket.OPEN,
        close: (code: number) => { closeCode = code; }
      } as unknown as WebSocket;
      await service.connect(socket, projectId, user, sessionId(adminCookie));
      expect(closeCode).toBe(1011);
      expect(service.stats()).toMatchObject({ rooms: 0, initializing: 0 });
    } finally {
      vi.restoreAllMocks();
      service.destroy();
    }
  });

  it("keeps a coding agent's imported text in its own flagged edit segment and reports it to autosave", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Agent attribution room" }
    });
    const projectId = created.json().project.id as string;
    const persisted: Array<{ userId: string | null; edits: Array<{ authorId: string; hasAgent?: boolean }> }> = [];
    const service = new CollaborationService(config, db, (event) => { persisted.push({ userId: event.userId, edits: event.edits }); });
    const internals = service as unknown as { initializeRoom: (id: string, generation: number) => Promise<unknown> };
    try {
      await internals.initializeRoom(projectId, 0);
      const original = fs.readFileSync(path.join(config.projectsDir, projectId, "source", "main.tex"), "utf8");
      expect(service.importExternalText(projectId, "main.tex", `${original}\nAgent text.\n`, adminId, { agent: true })).toBe(true);
      // The same user's next external write right away is not an agent edit.
      expect(service.importExternalText(projectId, "main.tex", `${original}\nAgent text.\nDirect text.\n`, adminId)).toBe(true);
      service.flushProject(projectId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].userId).toBe(adminId);
      expect(persisted[0].edits.map((edit) => ({ authorId: edit.authorId, hasAgent: Boolean(edit.hasAgent) })))
        .toEqual([{ authorId: adminId, hasAgent: true }, { authorId: adminId, hasAgent: false }]);
    } finally {
      service.destroy();
    }
  });

  it("restores a transient history warning when an idle room is recreated", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "History warning room" }
    });
    const projectId = created.json().project.id as string;
    const service = new CollaborationService(config, db);
    type RoomLike = { meta: Y.Map<unknown> };
    const internals = service as unknown as {
      initializeRoom: (id: string, generation: number) => Promise<RoomLike>;
      destroyRoom: (room: RoomLike) => void;
    };
    try {
      const first = await internals.initializeRoom(projectId, 0);
      service.setHistoryWarning(projectId, true);
      expect(first.meta.get("historyWarning")).toBe(true);

      internals.destroyRoom(first);
      const recreated = await internals.initializeRoom(projectId, 0);
      expect(recreated.meta.get("historyWarning")).toBe(true);

      service.setHistoryWarning(projectId, false);
      expect(recreated.meta.get("historyWarning")).toBe(false);
    } finally {
      service.destroy();
    }
  });

  it("reports missed path retirements even when the latest filesEvent is an update", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Undo history" }
    });
    const projectId = created.json().project.id as string;
    const service = new CollaborationService(config, db);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const handshake = async (cursor: string) => {
      const snapshot: Record<string, unknown> = {};
      const peer = createFakeSocketPeer(snapshot, cursor);
      try {
        await service.connect(peer.socket, projectId, user, sessionId(adminCookie));
        return snapshot;
      } finally { peer.close(); peer.doc.destroy(); }
    };
    try {
      const first = await handshake("");
      const initial = first.undoRevision as string;
      expect(initial).toEqual(expect.any(String));
      expect((await handshake(initial)).retiredPaths).toEqual([]);
      service.removePath(projectId, "a.tex");
      service.movePath(projectId, "old", "renamed", adminId);
      service.invalidateSourceTree(projectId, "a.tex");
      const replay = await handshake(initial);
      expect(replay.filesEvent).toMatchObject({ kind: "update", path: "a.tex" });
      expect(replay.retiredPaths).toEqual(["a.tex", "old"]);
      expect((await handshake(replay.undoRevision as string)).retiredPaths).toEqual([]);
      expect((await handshake("expired")).retiredPaths).toBeNull();
    } finally { service.destroy(); }
  });

  it("sends metadata snapshots and updates directly to readers without accepting cached source edits", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Read-only metadata" }
    });
    const projectId = created.json().project.id as string;
    const reader = await createUser(app, adminCookie, "metadata-reader", "Metadata reader");
    const cookie = await login(app, "metadata-reader", "reader-password");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${reader.id}`,
      headers: { cookie: adminCookie }, payload: { permission: "read" }
    })).statusCode).toBe(200);
    const service = new CollaborationService(config, db);
    const metadata: Record<string, unknown> = {};
    const peer = createFakeSocketPeer(metadata);
    const writer = createFakeSocketPeer();
    const cached = new Y.Doc();
    try {
      cached.clientID = 0xffff_fffe;
      cached.getMap("texlite:meta").set("commentsRevision", "stale");
      cached.getText("source:main.tex").insert(0, "reader-only edit");
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(cached), REMOTE_ORIGIN);
      const user = (id: string) => db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
      await service.connect(writer.socket, projectId, user(adminId), sessionId(adminCookie));
      service.signalComments(projectId);
      service.setHistoryWarning(projectId, true);
      await service.connect(peer.socket, projectId, user(reader.id), sessionId(cookie));
      const initial = metadata.commentsRevision;
      expect(initial).toEqual(expect.any(String));
      expect(initial).not.toBe("stale");
      expect(metadata.historyWarning).toBe(true);
      service.signalComments(projectId);
      service.setHistoryWarning(projectId, false);
      service.signalCompilerSettings(projectId);
      expect(metadata.commentsRevision).not.toBe(initial);
      expect(metadata.historyWarning).toBe(false);
      expect(metadata.chktexSettingsRevision).toEqual(expect.any(String));
      expect(writer.doc.getText("source:main.tex").toString()).not.toContain("reader-only edit");
    } finally {
      peer.close(); writer.close(); service.destroy();
      peer.doc.destroy(); writer.doc.destroy(); cached.destroy();
    }
  });

  it("re-asserts an active history warning on reconnect and skips source saves on meta-only replays", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "History warning reconnect" }
    });
    const projectId = created.json().project.id as string;
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const service = new CollaborationService(config, db);
    const internals = service as unknown as {
      rooms: Map<string, { lastModifiedUserId: string | null; saveTimer: NodeJS.Timeout | null }>;
    };
    const first = createFakeSocketPeer();
    const reloaded = createFakeSocketPeer();
    const staleMetaOnly = createFakeSocketPeer();
    try {
      await service.connect(first.socket, projectId, adminUser, sessionId(adminCookie));
      service.setHistoryWarning(projectId, true);
      expect(first.doc.getMap("texlite:meta").get("historyWarning")).toBe(true);

      // Simulate a reloaded tab whose IndexedDB already contains the room's
      // earlier historyWarning item (so SyncStep2 alone would be empty).
      Y.applyUpdate(reloaded.doc, Y.encodeStateAsUpdate(first.doc), REMOTE_ORIGIN);
      const observedWarnings: boolean[] = [];
      reloaded.doc.getMap("texlite:meta").observe((event, transaction) => {
        if (transaction.origin !== REMOTE_ORIGIN || !event.changes.keys.has("historyWarning")) return;
        observedWarnings.push(reloaded.doc.getMap("texlite:meta").get("historyWarning") === true);
      });
      await service.connect(reloaded.socket, projectId, adminUser, sessionId(adminCookie));
      expect(observedWarnings).toEqual([true]);

      // A reconnecting peer with ONLY stale texlite:meta (no source changes)
      // must be quarantined without arming a disk save or changing author metadata.
      const room = internals.rooms.get(projectId)!;
      room.lastModifiedUserId = null;
      if (room.saveTimer) clearTimeout(room.saveTimer);
      room.saveTimer = null;
      const stale = new Y.Doc();
      stale.clientID = 0xffff_fffd;
      stale.getMap("texlite:meta").set("filesEvent", { kind: "delete", path: "main.tex", revision: "stale-only" });
      Y.applyUpdate(staleMetaOnly.doc, Y.encodeStateAsUpdate(stale), REMOTE_ORIGIN);
      stale.destroy();

      await service.connect(staleMetaOnly.socket, projectId, adminUser, sessionId(adminCookie));
      expect(staleMetaOnly.doc.getMap("texlite:meta").get("filesEvent")).toBeUndefined();
      expect(room.lastModifiedUserId).toBeNull();
      expect(room.saveTimer).toBeNull();
    } finally {
      first.close();
      reloaded.close();
      staleMetaOnly.close();
      first.doc.destroy();
      reloaded.doc.destroy();
      staleMetaOnly.doc.destroy();
      service.destroy();
    }
  });

  it("does not treat a missing source root as an empty collaborative project", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Missing source root" }
    });
    const projectId = created.json().project.id as string;
    const rootPath = path.join(config.projectsDir, projectId, "source");
    const hiddenPath = `${rootPath}-temporarily-missing`;
    const recovered = new Y.Doc();
    recovered.getText("source:main.tex").insert(0, "recovered draft must remain durable");
    fs.mkdirSync(path.dirname(collaborationStatePath(config, projectId)), { recursive: true });
    const durableState = Buffer.from(Y.encodeStateAsUpdate(recovered));
    fs.writeFileSync(collaborationStatePath(config, projectId), durableState);
    fs.writeFileSync(collaborationEpochPath(config, projectId), randomUUID());
    recovered.destroy();
    const service = new CollaborationService(config, db);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    let closeCode: number | null = null;
    fs.renameSync(rootPath, hiddenPath);
    try {
      const socket = {
        readyState: WebSocket.OPEN,
        close: (code: number) => { closeCode = code; }
      } as unknown as WebSocket;
      await service.connect(socket, projectId, user, sessionId(adminCookie));
      expect(closeCode).toBe(1011);
      expect(service.stats()).toMatchObject({ rooms: 0, initializing: 0 });
      expect(fs.readFileSync(collaborationStatePath(config, projectId))).toEqual(durableState);
    } finally {
      fs.renameSync(hiddenPath, rootPath);
      service.destroy();
    }
  });

  it("fails cold initialization on a collaboration-state I/O error", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "State read failure" }
    });
    const projectId = created.json().project.id as string;
    const statePath = collaborationStatePath(config, projectId);
    const service = new CollaborationService(config, db);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, "readFile").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
      if (path.resolve(String(file)) === path.resolve(statePath)) {
        return Promise.reject(Object.assign(new Error("simulated state I/O failure"), { code: "EIO" }));
      }
      return (originalReadFile as (...parameters: unknown[]) => unknown)(file, ...args);
    }) as never);
    let closeCode: number | null = null;
    try {
      const socket = {
        readyState: WebSocket.OPEN,
        close: (code: number) => { closeCode = code; }
      } as unknown as WebSocket;
      await service.connect(socket, projectId, user, sessionId(adminCookie));
      expect(closeCode).toBe(1011);
      expect(service.stats()).toMatchObject({ rooms: 0, initializing: 0 });
    } finally {
      vi.restoreAllMocks();
      service.destroy();
    }
  });

  it.each(["project reset", "logout"])("rejects a cold collaboration connection that races with %s", async (operation) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Initialization race" }
    });
    const projectId = created.json().project.id as string;
    const cookie = await login(app, "admin", "administrator password");
    const service = new CollaborationService(config, db);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const loadStarted = new Promise<void>((resolve) => { started = resolve; });
    const originalLoad = (service as unknown as { loadRoomBootstrap: (id: string) => Promise<unknown> }).loadRoomBootstrap.bind(service);
    vi.spyOn(service as unknown as { loadRoomBootstrap: (id: string) => Promise<unknown> }, "loadRoomBootstrap")
      .mockImplementation(async (id) => {
        started();
        await gate;
        return originalLoad(id);
      });
    let closeCode: number | null = null;
    const socket = {
      readyState: WebSocket.OPEN,
      close: (code: number) => { closeCode = code; }
    } as unknown as WebSocket;
    try {
      const connecting = service.connect(socket, projectId, user, sessionId(cookie));
      await loadStarted;
      if (operation === "project reset") service.resetProject(projectId);
      else await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
      release();
      await connecting;
      expect(closeCode).toBe(operation === "project reset" ? 1013 : 1008);
      expect(service.stats()).toMatchObject({ sessions: 0, initializing: 0 });
      if (operation === "project reset") expect(service.stats().rooms).toBe(0);
    } finally {
      vi.restoreAllMocks();
      service.destroy();
    }
  });

  it("keeps active sessions connected when an exclusive move fails validation", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Invalid move" }
    });
    const projectId = created.json().project.id as string;
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const response = await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "missing.tex", destinationDirectory: "" }
      });
      expect(response.statusCode).toBe(404);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(peer.connected).toBe(true);
    } finally { peer.destroy(); }
  });

  it("keeps active sessions connected while moving a live collaborative file", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Live move" }
    });
    const projectId = created.json().project.id as string;
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      const content = "\\section{A live collaborative draft}";
      const source = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "draft.tex", content }
      });
      expect(source.statusCode).toBe(201);
      await waitFor(() => peer.doc.getText("source:draft.tex").toString() === content);
      const folder = await app.inject({
        method: "POST", url: `/api/projects/${projectId}/folders`, headers: { cookie: adminCookie }, payload: { path: "chapters" }
      });
      expect(folder.statusCode).toBe(201);

      const response = await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "draft.tex", destinationDirectory: "chapters" }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true, path: "chapters/draft.tex" });
      await waitFor(() => peer.doc.getText("source:chapters/draft.tex").toString() === content);
      expect(peer.doc.getText("source:draft.tex").toString()).toBe("");
      expect(peer.connected).toBe(true);
    } finally { peer.destroy(); }
  });
  it("copies the live collaborative text, not an older file on disk", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Live copy" } });
    const projectId = created.json().project.id as string;
    const user = { id: adminId, username: "admin", name: "Administrator" };
    const writer = await TestPeer.connect(app, projectId, adminCookie, user);
    const observer = await TestPeer.connect(app, projectId, adminCookie, user);
    try {
      expect((await app.inject({ method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "draft.tex", content: "Saved draft" } })).statusCode).toBe(201);
      await waitFor(() => writer.doc.getText("source:draft.tex").toString() === "Saved draft");
      writer.doc.getText("source:draft.tex").insert(0, "Unsaved ");
      // The server room has the edit once another peer receives it.
      await waitFor(() => observer.doc.getText("source:draft.tex").toString() === "Unsaved Saved draft");
      const copied = await app.inject({ method: "POST", url: `/api/projects/${projectId}/file/copy`, headers: { cookie: adminCookie },
        payload: { path: "draft.tex" } });
      expect(copied.statusCode, copied.body).toBe(201);
      expect(copied.json()).toMatchObject({ ok: true, path: "draft (copy).tex" });
      expect(fs.readFileSync(path.join(config.projectsDir, projectId, "source", "draft (copy).tex"), "utf8")).toBe("Unsaved Saved draft");
      await waitFor(() => observer.doc.getText("source:draft (copy).tex").toString() === "Unsaved Saved draft");
      expect(writer.connected && observer.connected).toBe(true);
    } finally { writer.destroy(); observer.destroy(); }
  });
  it("applies suggestions as a range delta to two live peers without disconnecting or replacing surrounding CRDT items", async () => {
    const created = await app.inject({ method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Live suggestion" } });
    const projectId = created.json().project.id as string;
    const author = await createUser(app, adminCookie, "suggestion-author", "Suggestion author");
    const authorCookie = await login(app, "suggestion-author", "reader-password");
    const shared = await app.inject({ method: "PUT", url: `/api/projects/${projectId}/members/${author.id}`, headers: { cookie: adminCookie }, payload: { permission: "edit" } });
    expect(shared.statusCode).toBe(200);
    const content = "Before.\nWe prove something.\nAfter.";
    await app.inject({ method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie }, payload: { path: "main.tex", content } });
    const start = content.indexOf("prove");
    const proposed = await app.inject({ method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: authorCookie }, payload: {
      path: "main.tex", content: "Be cautious", startOffset: start, endOffset: start + 5,
      sourceHash: createHash("sha256").update(content).digest("hex"), suggestion: { replacementText: "suggest", reviewerId: adminId }
    } });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const id = proposed.json().comment.id;
    const first = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const second = await TestPeer.connect(app, projectId, authorCookie, { id: author.id, username: "suggestion-author", name: "Suggestion author" });
    try {
      const firstMeta = first.doc.getMap("texlite:meta"), secondMeta = second.doc.getMap("texlite:meta");
      const firstRevision = firstMeta.get("commentsRevision"), secondRevision = secondMeta.get("commentsRevision");
      const revised = await app.inject({ method: "PATCH", url: `/api/projects/${projectId}/comments/${id}/suggestion`, headers: { cookie: authorCookie },
        payload: { replacementText: "indicate", expectedReplacementText: "suggest" } });
      expect(revised.statusCode, revised.body).toBe(200);
      await waitFor(() => firstMeta.get("commentsRevision") !== firstRevision && secondMeta.get("commentsRevision") !== secondRevision);
      expect(first.doc.getText("source:main.tex").toString()).toBe(content);
      expect(second.doc.getText("source:main.tex").toString()).toBe(content);
      second.doc.getText("source:main.tex").insert(0, "A new paragraph.\n");
      await second.flush();
      await waitFor(() => first.doc.getText("source:main.tex").toString().startsWith("A new paragraph."));
      const endpoint = `/api/projects/${projectId}/comments/${id}/suggestion/review`;
      const stale = await app.inject({ method: "POST", url: endpoint, headers: { cookie: adminCookie }, payload: { action: "accept", expectedReplacementText: "suggest" } });
      expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("SUGGESTION_UPDATED");
      const lease = await first.acquireFormatLease("main.tex");
      expect((await app.inject({ method: "POST", url: endpoint, headers: { cookie: adminCookie }, payload: { action: "accept", expectedReplacementText: "indicate" } })).statusCode).toBe(409);
      await first.releaseFormatLease("main.tex", lease.token);
      const text = first.doc.getText("source:main.tex");
      const relativeFooter = Y.createRelativePositionFromTypeIndex(text, text.length - 6);
      const deltas: Array<Y.YTextEvent["delta"]> = [];
      text.observe((event) => deltas.push(event.delta));
      const applied = await app.inject({ method: "POST", url: endpoint, headers: { cookie: adminCookie }, payload: { action: "accept", expectedReplacementText: "indicate" } });
      expect(applied.statusCode, applied.body).toBe(200);
      const expected = "A new paragraph.\n" + content.replace("prove", "indicate");
      await waitFor(() => text.toString() === expected && second.doc.getText("source:main.tex").toString() === expected);
      expect(deltas.flat().reduce((total, part) => total + (part.delete ?? 0), 0)).toBe(5);
      const footer = Y.createAbsolutePositionFromRelativePosition(relativeFooter, first.doc)!;
      expect(text.toString().slice(footer.index)).toBe("After.");
      expect(first.connected && second.connected).toBe(true);
    } finally { first.destroy(); second.destroy(); }
  });

  it("keeps cold HTTP edits, recreations, moves and deletes instead of reverting to stale collaboration.bin", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Cold HTTP state sync" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, "main.tex"), "v1");
    fs.writeFileSync(path.join(sourceDir, "other.tex"), "disk before crash");
    fs.writeFileSync(path.join(sourceDir, "old.tex"), "moved content");
    fs.mkdirSync(path.join(sourceDir, "dir"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "dir", "a.tex"), "folder content");

    // Seed collaboration.bin as if an earlier room edited, deleted `deleted.tex`,
    // and held an unsaved crash draft in `other.tex` before idling out.
    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, "v1");
    const tombstone = persisted.getText("source:deleted.tex");
    tombstone.insert(0, "deleted earlier");
    tombstone.delete(0, tombstone.length);
    persisted.getText("source:other.tex").insert(0, "unsaved crash draft");
    persisted.getText("source:old.tex").insert(0, "moved content");
    persisted.getText("source:dir/a.tex").insert(0, "folder content");
    const statePath = collaborationStatePath(config, projectId);
    const epochPath = collaborationEpochPath(config, projectId);
    const epoch = `${COLLABORATION_PROTOCOL_VERSION}:${randomUUID()}`;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(epochPath, epoch);
    persisted.destroy();

    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: "v2" }
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "deleted.tex", content: "recreated content" }
    })).statusCode).toBe(201);
    expect((await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source: "old.tex", destinationDirectory: "", destinationName: "renamed.tex" }
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: "DELETE", url: `/api/projects/${projectId}/file?path=dir`, headers: { cookie: adminCookie }
    })).statusCode).toBe(200);
    // Cold patching keeps the existing epoch intact for returning offline peers.
    expect(fs.readFileSync(epochPath, "utf8").trim()).toBe(epoch);

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:main.tex").toString() === "v2");
      expect(peer.doc.getText("source:deleted.tex").toString()).toBe("recreated content");
      expect(peer.doc.getText("source:renamed.tex").toString()).toBe("moved content");
      expect(peer.doc.getText("source:old.tex").toString()).toBe("");
      expect(peer.doc.getText("source:dir/a.tex").toString()).toBe("");
      expect(peer.doc.getText("source:other.tex").toString()).toBe("unsaved crash draft");

      expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe("v2");
      expect(fs.readFileSync(path.join(sourceDir, "deleted.tex"), "utf8")).toBe("recreated content");
      expect(fs.readFileSync(path.join(sourceDir, "renamed.tex"), "utf8")).toBe("moved content");
      expect(fs.existsSync(path.join(sourceDir, "old.tex"))).toBe(false);
      expect(fs.existsSync(path.join(sourceDir, "dir"))).toBe(false);
      await waitFor(() => fs.readFileSync(path.join(sourceDir, "other.tex"), "utf8") === "unsaved crash draft");
    } finally { peer.destroy(); }
  });

  it("syncs destination tombstones during cold movePath even when source was absent from collaboration.bin", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Cold move onto tombstone" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, "src.tex"), "fresh source");

    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8"));
    const dest = persisted.getText("source:dest.tex");
    dest.insert(0, "old");
    dest.delete(0, dest.length);
    const statePath = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), `${COLLABORATION_PROTOCOL_VERSION}:${randomUUID()}`);
    persisted.destroy();

    // A sharing violation while reading the renamed file must roll back
    // the filesystem rename along with the path transaction.
    const originalRead = fs.readFileSync;
    const read = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === path.join(sourceDir, "dest.tex")) throw Object.assign(new Error("busy"), { code: "EPERM" });
      return originalRead(file, options);
    });
    try {
      expect((await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "src.tex", destinationDirectory: "", destinationName: "dest.tex" }
      })).statusCode).toBe(500);
    } finally { read.mockRestore(); }
    expect(fs.readFileSync(path.join(sourceDir, "src.tex"), "utf8")).toBe("fresh source");
    expect(fs.existsSync(path.join(sourceDir, "dest.tex"))).toBe(false);

    expect((await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source: "src.tex", destinationDirectory: "", destinationName: "dest.tex" }
    })).statusCode).toBe(200);

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:dest.tex").toString() === "fresh source");
      expect(fs.readFileSync(path.join(sourceDir, "dest.tex"), "utf8")).toBe("fresh source");
    } finally { peer.destroy(); }
  });

  it("preserves an unsaved empty-file crash draft across cold rename to a brand-new path", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Cold rename empty crash draft" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, "old.tex"), "moved content");

    // Simulate a crash after the user cleared old.tex in Yjs and collaboration.bin
    // persisted, before the empty text was flushed to disk.
    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8"));
    const cleared = persisted.getText("source:old.tex");
    cleared.insert(0, "moved content");
    cleared.delete(0, cleared.length);
    const statePath = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), `${COLLABORATION_PROTOCOL_VERSION}:${randomUUID()}`);
    persisted.destroy();

    expect((await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source: "old.tex", destinationDirectory: "", destinationName: "renamed.tex" }
    })).statusCode).toBe(200);
    // Chained cold rename must also retain the empty crash draft.
    expect((await app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source: "renamed.tex", destinationDirectory: "", destinationName: "final.tex" }
    })).statusCode).toBe(200);

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => fs.readFileSync(path.join(sourceDir, "final.tex"), "utf8") === "");
      expect(peer.doc.getText("source:final.tex").toString()).toBe("");
      expect(fs.existsSync(path.join(sourceDir, "old.tex"))).toBe(false);
      expect(fs.existsSync(path.join(sourceDir, "renamed.tex"))).toBe(false);
    } finally { peer.destroy(); }
  });

  it.each(["rename", "journal cleanup"])("replays chained cold moves after repeated %s failures, including empty drafts and destination tombstones", async (failure) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Move recovery" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.mkdirSync(path.join(sourceDir, "old"));
    const doc = new Y.Doc();
    for (const file of ["draft.tex", "empty.tex"]) {
      fs.writeFileSync(path.join(sourceDir, "old", file), "disk");
      doc.getText("source:old/" + file).insert(0, "draft");
    }
    doc.getText("source:old/empty.tex").delete(0, 5);
    const tombstone = doc.getText("source:final/draft.tex");
    tombstone.insert(0, "old");
    tombstone.delete(0, 3);
    const target = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Y.encodeStateAsUpdate(doc));
    doc.destroy();

    if (failure === "journal cleanup") {
      db.exec(`CREATE TEMP TRIGGER fail_move_cleanup BEFORE DELETE ON collaboration_pending_moves
        BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`);
    }
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (failure === "rename" && to === target) throw Object.assign(new Error("busy"), { code: "EPERM" });
      rename(from, to);
    });
    try {
      for (const [source, destinationName] of [["old", "middle"], ["middle", "final"]]) {
        const response = await app.inject({
          method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
          payload: { source, destinationDirectory: "", destinationName }
        });
        expect(response.statusCode).toBe(500);
      }
    } finally {
      spy.mockRestore();
      db.exec("DROP TRIGGER IF EXISTS fail_move_cleanup");
    }
    const pending = () => db.prepare("SELECT move_update FROM collaboration_pending_moves WHERE project_id = ?").get(projectId);
    expect(pending()).toBeDefined();
    expect(fs.readFileSync(path.join(sourceDir, "final", "draft.tex"), "utf8")).toBe("disk");
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:final/draft.tex").toString() === "draft");
      expect(fs.readFileSync(path.join(sourceDir, "final", "draft.tex"), "utf8")).toBe("draft");
      expect(fs.readFileSync(path.join(sourceDir, "final", "empty.tex"), "utf8")).toBe("");
      expect(pending()).toBeUndefined();
      expect(fs.existsSync(path.join(sourceDir, "middle"))).toBe(false);
    } finally { peer.destroy(); }
  });

  it("does not wipe moved or updated files after collaboration.bin rename EPERM while keeping unrelated crash drafts", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "EPERM state failure recovery" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, "main.tex"), "v1");
    fs.writeFileSync(path.join(sourceDir, "src.tex"), "fresh source");
    fs.writeFileSync(path.join(sourceDir, "other.tex"), "disk before crash");
    fs.mkdirSync(path.join(sourceDir, "dir"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "dir", "a.tex"), "stale folder text");

    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, "v1");
    const tombstone = persisted.getText("source:dest.tex");
    tombstone.insert(0, "deleted earlier");
    tombstone.delete(0, tombstone.length);
    persisted.getText("source:other.tex").insert(0, "unsaved crash draft");
    persisted.getText("source:dir/a.tex").insert(0, "stale folder text");
    const statePath = collaborationStatePath(config, projectId);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, projectId), `${COLLABORATION_PROTOCOL_VERSION}:${randomUUID()}`);
    persisted.destroy();

    const originalRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(statePath)) {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      return originalRename(from, to);
    });
    try {
      expect((await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "src.tex", destinationDirectory: "", destinationName: "dest.tex" }
      })).statusCode).toBe(500);
      expect((await app.inject({
        method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "main.tex", content: "v2 after EPERM" }
      })).statusCode).toBe(500);
      expect((await app.inject({
        method: "DELETE", url: `/api/projects/${projectId}/file?path=dir`, headers: { cookie: adminCookie }
      })).statusCode).toBe(500);
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "dir/a.tex", content: "recreated after EPERM" }
      })).statusCode).toBe(500);
    } finally {
      renameSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(sourceDir, "dest.tex"), "utf8")).toBe("fresh source");
    expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe("v2 after EPERM");
    expect(fs.readFileSync(path.join(sourceDir, "dir", "a.tex"), "utf8")).toBe("recreated after EPERM");

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => peer.doc.getText("source:dest.tex").toString() === "fresh source");
      expect(peer.doc.getText("source:main.tex").toString()).toBe("v2 after EPERM");
      expect(peer.doc.getText("source:dir/a.tex").toString()).toBe("recreated after EPERM");
      expect(peer.doc.getText("source:other.tex").toString()).toBe("unsaved crash draft");
      expect(fs.readFileSync(path.join(sourceDir, "dest.tex"), "utf8")).toBe("fresh source");
      expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe("v2 after EPERM");
      expect(fs.readFileSync(path.join(sourceDir, "dir", "a.tex"), "utf8")).toBe("recreated after EPERM");
      await waitFor(() => fs.readFileSync(path.join(sourceDir, "other.tex"), "utf8") === "unsaved crash draft");

      // Live HTTP update failing to rename collaboration.bin must also survive crash restart.
      const liveRenameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (path.resolve(String(to)) === path.resolve(statePath)) {
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        }
        return originalRename(from, to);
      });
      try {
        expect((await app.inject({
          method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
          payload: { path: "main.tex", content: "v3 live EPERM" }
        })).statusCode).toBe(500);
      } finally {
        liveRenameSpy.mockRestore();
      }
    } finally { peer.destroy(); }

    const restarted = new CollaborationService(config, db);
    const internals = restarted as unknown as { initializeRoom: (id: string, generation: number) => Promise<{ doc: Y.Doc }> };
    try {
      const room = await internals.initializeRoom(projectId, 0);
      expect(room.doc.getText("source:main.tex").toString()).toBe("v3 live EPERM");
      expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe("v3 live EPERM");
    } finally { restarted.destroy(); }
  });

  it("persists collaboration.bin synchronously on live HTTP update, move and delete", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Live HTTP durability" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, "a.tex"), "alpha");
    fs.writeFileSync(path.join(sourceDir, "gone.tex"), "bye");

    const readPersistedText = (filePath: string): string => {
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, collaborationStateUpdate(fs.readFileSync(collaborationStatePath(config, projectId))));
        return doc.getText(`source:${filePath}`).toString();
      } finally { doc.destroy(); }
    };

    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      peer.doc.getText("source:main.tex").insert(0, "% v1\n");
      await waitFor(() => fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8").startsWith("% v1\n"));
      await peer.flush();

      expect((await app.inject({
        method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "main.tex", content: "v2 immediate" }
      })).statusCode).toBe(200);
      expect(readPersistedText("main.tex")).toBe("v2 immediate");

      expect((await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "a.tex", destinationDirectory: "", destinationName: "b.tex" }
      })).statusCode).toBe(200);
      expect(readPersistedText("b.tex")).toBe("alpha");
      expect(readPersistedText("a.tex")).toBe("");

      expect((await app.inject({
        method: "DELETE", url: `/api/projects/${projectId}/file?path=gone.tex`, headers: { cookie: adminCookie }
      })).statusCode).toBe(200);
      expect(readPersistedText("gone.tex")).toBe("");
    } finally { peer.destroy(); }

    // Hydrating a fresh service from the persisted state must retain all three HTTP mutations.
    const fresh = new CollaborationService(config, db);
    const internals = fresh as unknown as { initializeRoom: (id: string, generation: number) => Promise<{ doc: Y.Doc }> };
    try {
      const room = await internals.initializeRoom(projectId, 0);
      expect(room.doc.getText("source:main.tex").toString()).toBe("v2 immediate");
      expect(room.doc.getText("source:b.tex").toString()).toBe("alpha");
      expect(room.doc.getText("source:gone.tex").toString()).toBe("");
      expect(fs.readFileSync(path.join(sourceDir, "main.tex"), "utf8")).toBe("v2 immediate");
      expect(fs.readFileSync(path.join(sourceDir, "b.tex"), "utf8")).toBe("alpha");
      expect(fs.existsSync(path.join(sourceDir, "gone.tex"))).toBe(false);
    } finally { fresh.destroy(); }
  });

  it("handles legacy CRLF and corrupt collaboration.bin during cold HTTP updates", async () => {
    const legacyProject = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Legacy cold update" }
    })).json().project.id as string;
    const legacySourceDir = path.join(config.projectsDir, legacyProject, "source");
    fs.writeFileSync(path.join(legacySourceDir, "main.tex"), "old1\r\nold2\r\n");
    fs.writeFileSync(path.join(legacySourceDir, "untouched.tex"), "keep1\r\nkeep2\r\n");
    const persisted = new Y.Doc();
    persisted.getText("source:main.tex").insert(0, "old1\r\nold2\r\n");
    persisted.getText("source:untouched.tex").insert(0, "keep1\r\nkeep2\r\n");
    const legacyState = collaborationStatePath(config, legacyProject);
    fs.mkdirSync(path.dirname(legacyState), { recursive: true });
    fs.writeFileSync(legacyState, Y.encodeStateAsUpdate(persisted));
    fs.writeFileSync(collaborationEpochPath(config, legacyProject), `${COLLABORATION_PROTOCOL_VERSION}:${randomUUID()}`);
    persisted.destroy();

    expect((await app.inject({
      method: "PUT", url: `/api/projects/${legacyProject}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: "new1\r\nnew2\r\n" }
    })).statusCode).toBe(200);
    const legacyPeer = await TestPeer.connect(app, legacyProject, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => legacyPeer.doc.getText("source:main.tex").toString() === "new1\nnew2\n");
      expect(legacyPeer.doc.getText("source:untouched.tex").toString()).toBe("keep1\nkeep2\n");
      expect(fs.readFileSync(path.join(legacySourceDir, "main.tex"), "utf8")).toBe("new1\r\nnew2\r\n");
      expect(fs.readFileSync(path.join(legacySourceDir, "untouched.tex"), "utf8")).toBe("keep1\r\nkeep2\r\n");
    } finally { legacyPeer.destroy(); }

    const corruptProject = (await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Corrupt cold update" }
    })).json().project.id as string;
    const corruptState = collaborationStatePath(config, corruptProject);
    fs.mkdirSync(path.dirname(corruptState), { recursive: true });
    fs.writeFileSync(corruptState, Buffer.from("not-valid-yjs-state"));
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${corruptProject}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: "clean replacement" }
    })).statusCode).toBe(200);
    expect(fs.existsSync(corruptState)).toBe(false);
    const corruptPeer = await TestPeer.connect(app, corruptProject, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      await waitFor(() => corruptPeer.doc.getText("source:main.tex").toString() === "clean replacement");
      expect(fs.readFileSync(path.join(config.projectsDir, corruptProject, "source", "main.tex"), "utf8")).toBe("clean replacement");
    } finally { corruptPeer.destroy(); }
  });

  it("defers idle room eviction during single and nested snapshot barriers until edits, anchors, and history flush", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Barrier idle retention" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nWe use large models.\n\\end{document}\n";
    const start = source.indexOf("large models");
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const createdComment = await app.inject({
      method: "POST", url: `/api/projects/${projectId}/comments`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", startOffset: start, endOffset: start + 12, content: "Review the model" }
    });
    expect(createdComment.statusCode).toBe(201);
    const commentId = createdComment.json().comment.id as string;
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const persistedEvents: CollaborationPersistEvent[] = [];

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db, (event) => persistedEvents.push(event));
    const peer = createFakeSocketPeer();
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 1 });

      service.beginSnapshotBarrier(projectId);
      service.beginSnapshotBarrier(projectId);
      const text = peer.doc.getText("source:main.tex");
      peer.doc.transact(() => {
        text.insert(start + 5, " language");
        text.insert(0, "% barrier edit\n");
      });
      const expectedText = text.toString();
      peer.close();
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 0, dirtyFiles: 1 });

      // Stay idle well past ROOM_IDLE_MS (30s) while nested barriers are held.
      vi.advanceTimersByTime(45_000);
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 0, dirtyFiles: 1 });
      expect(fs.readFileSync(mainPath, "utf8")).toBe(source);

      // Defense-in-depth: even a direct destroyRoom() call during a barrier must not evict.
      const internals = service as unknown as {
        rooms: Map<string, unknown>;
        destroyRoom: (room: unknown) => void;
      };
      internals.destroyRoom(internals.rooms.get(projectId));
      expect(service.stats()).toMatchObject({ rooms: 1, dirtyFiles: 1 });

      // Releasing the inner barrier keeps depth=1; room still must stay alive and frozen on disk.
      service.endSnapshotBarrier(projectId);
      vi.advanceTimersByTime(45_000);
      expect(service.stats()).toMatchObject({ rooms: 1, dirtyFiles: 1 });
      expect(fs.readFileSync(mainPath, "utf8")).toBe(source);

      // Releasing the outermost barrier flushes edits, updates comment anchors, and records history.
      const receipt = service.endSnapshotBarrier(projectId);
      expect(receipt?.ok).toBe(true);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(expectedText);
      expect(db.prepare("SELECT selected_text, start_offset, end_offset, orphaned FROM comments WHERE id = ?").get(commentId))
        .toMatchObject({ selected_text: "large language models", start_offset: start + 15, end_offset: start + 15 + 21, orphaned: 0 });
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]).toMatchObject({ projectId, userId: adminId, paths: ["main.tex"] });
      expect(persistedEvents[0].edits.length).toBeGreaterThan(0);

      // Idle cleanup resumes normally once the barrier ends.
      vi.advanceTimersByTime(29_999);
      expect(service.stats().rooms).toBe(1);
      vi.advanceTimersByTime(1);
      expect(service.stats().rooms).toBe(0);
    } finally {
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("retains an idle room across transient source write failures until retries persist dirty edits", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Idle write retry" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nOriginal.\n\\end{document}\n";
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    const peer = createFakeSocketPeer();
    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(mainPath)) {
        const error = new Error("Simulated transient EPERM") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return origRename(from, to);
    });
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      peer.doc.getText("source:main.tex").insert(0, "% must survive EPERM\n");
      const expected = peer.doc.getText("source:main.tex").toString();
      peer.close();

      // Advance past both initial autosave (1s) and idle eviction (30s) while writes fail.
      vi.advanceTimersByTime(35_000);
      expect(service.stats()).toMatchObject({ rooms: 1, dirtyFiles: 1 });
      expect(fs.readFileSync(mainPath, "utf8")).toBe(source);

      // Once disk writes succeed again, the bounded retry persists the edit and idle eviction follows.
      renameSpy.mockRestore();
      vi.advanceTimersByTime(16_500);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(expected);
      expect(service.stats().dirtyFiles).toBe(0);

      vi.advanceTimersByTime(30_000);
      expect(service.stats().rooms).toBe(0);
    } finally {
      renameSpy.mockRestore();
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("persists collaboration.bin on shutdown while a snapshot barrier is active without mutating source files", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Shutdown under barrier" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nBefore shutdown.\n\\end{document}\n";
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    const peer = createFakeSocketPeer();
    let recovered: CollaborationService | null = null;
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      service.beginSnapshotBarrier(projectId);
      peer.doc.getText("source:main.tex").insert(0, "% shutdown draft\n");
      const expected = peer.doc.getText("source:main.tex").toString();

      // Shut down immediately before the 750ms stateSaveTimer fires and while barrier is held.
      service.destroy();
      expect(fs.readFileSync(mainPath, "utf8")).toBe(source);
      expect(fs.existsSync(collaborationStatePath(config, projectId))).toBe(true);

      // A restarted service must recover the draft from collaboration.bin onto disk.
      recovered = new CollaborationService(config, db);
      const internals = recovered as unknown as { initializeRoom: (id: string, generation: number) => Promise<unknown> };
      await internals.initializeRoom(projectId, 0);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(expected);
    } finally {
      peer.doc.destroy();
      service.destroy();
      recovered?.destroy();
      vi.useRealTimers();
    }
  });

  it("retries autosave with bounded backoff after repeated collaboration.bin rename failures while editor stays connected", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "State rename retry" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nInitial.\n\\end{document}\n";
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    const statePath = collaborationStatePath(config, projectId);
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    const peer = createFakeSocketPeer();
    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(statePath)) {
        const error = new Error("Simulated collaboration.bin EPERM") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return origRename(from, to);
    });
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      service.beginSnapshotBarrier(projectId);
      peer.doc.getText("source:main.tex").insert(0, "% survive repeated state EPERM\n");
      const expected = peer.doc.getText("source:main.tex").toString();

      // Releasing the barrier fails on collaboration.bin rename; subsequent retry also fails.
      expect(() => service.endSnapshotBarrier(projectId)).toThrow("Simulated collaboration.bin EPERM");
      vi.advanceTimersByTime(2_500);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(source);
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 1, dirtyFiles: 1 });

      // A filesystem read or compile can request another flush during backoff.
      // Its failure must not cancel the only remaining retry.
      expect(() => service.flushProject(projectId)).toThrow("Simulated collaboration.bin EPERM");
      // Restore write permissions while the editor remains connected without typing again.
      renameSpy.mockRestore();
      vi.advanceTimersByTime(10_000);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(expected);
      expect(service.stats().dirtyFiles).toBe(0);
    } finally {
      renameSpy.mockRestore();
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("retains and retries project metadata and edit-history persistence after a transient projects UPDATE failure without duplicating history", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Metadata failure history" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nBase text.\n\\end{document}\n";
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const persistedEvents: CollaborationPersistEvent[] = [];

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db, (event) => persistedEvents.push(event));
    const peer = createFakeSocketPeer();
    db.exec(`CREATE TEMP TRIGGER fail_project_metadata_update BEFORE UPDATE ON projects
      WHEN OLD.id = '${projectId}' BEGIN SELECT RAISE(ABORT, 'simulated project metadata failure'); END`);
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      peer.doc.getText("source:main.tex").insert(0, "% history must survive metadata failure\n");
      const expected = peer.doc.getText("source:main.tex").toString();
      peer.close();

      // Autosave writes the source file but metadata update fails; history is held for retry.
      vi.advanceTimersByTime(1_000);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(expected);
      expect(persistedEvents).toHaveLength(0);

      // Even past idle timeout while the DB trigger stays active, the room must not be evicted.
      vi.advanceTimersByTime(35_000);
      expect(service.stats().rooms).toBe(1);
      expect(persistedEvents).toHaveLength(0);

      // Dropping the trigger lets the bounded retry update metadata and emit onPersist exactly once.
      db.exec("DROP TRIGGER fail_project_metadata_update");
      vi.advanceTimersByTime(17_000);
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]).toMatchObject({ projectId, userId: adminId, paths: ["main.tex"] });
      expect(persistedEvents[0].edits.length).toBeGreaterThan(0);

      // A further flush must not duplicate history, and idle eviction now completes cleanly.
      expect(service.flushProject(projectId)?.ok).toBe(true);
      expect(persistedEvents).toHaveLength(1);
      vi.advanceTimersByTime(30_000);
      expect(service.stats().rooms).toBe(0);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_project_metadata_update");
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it.each(["delete", "demote"] as const)("preserves deferred history when an owner chooses to %s the last editor", async (action) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Deferred author " + action }
    });
    const projectId = created.json().project.id as string;
    const username = "deferred-" + action;
    const writer = await createUser(app, adminCookie, username, "Deferred writer");
    const cookie = await login(app, username, "reader-password");
    const membership = (permission: "read" | "edit") => app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${writer.id}`, headers: { cookie: adminCookie },
      payload: { permission }
    });
    expect((await membership("edit")).statusCode).toBe(200);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(writer.id) as UserRow;
    const metadata = () => db.prepare("SELECT updated_at, last_modified_by FROM projects WHERE id = ?").get(projectId);
    const edits = new ProjectEditHistoryService(db);
    const history = new ProjectHistoryService(config, db);
    const persist = vi.fn((event: CollaborationPersistEvent) => {
      edits.record(projectId, event.edits);
      history.record(projectId, event.userId, "autosave", event.paths);
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db, persist);
    const peer = createFakeSocketPeer();
    try {
      await service.connect(peer.socket, projectId, user, sessionId(cookie));
      service.beginSnapshotBarrier(projectId);
      peer.doc.getText("source:main.tex").insert(0, "% deferred author\n");
      peer.close();
      if (action === "delete") {
        const deleted = await app.inject({
          method: "DELETE", url: `/api/admin/users/${writer.id}`, headers: { cookie: adminCookie }
        });
        expect(deleted.statusCode).toBe(200);
        expect(service.endSnapshotBarrier(projectId)?.ok).toBe(true);
        expect(metadata()).toMatchObject({ last_modified_by: null });
      } else {
        db.exec(`CREATE TEMP TRIGGER fail_deferred_metadata BEFORE UPDATE OF updated_at ON projects
          BEGIN SELECT RAISE(ABORT, 'simulated metadata failure'); END`);
        expect(service.endSnapshotBarrier(projectId)?.ok).toBe(false);
        expect(persist).not.toHaveBeenCalled();
        db.exec("DROP TRIGGER fail_deferred_metadata");
        vi.advanceTimersByTime(1_000);
        expect((await membership("read")).statusCode).toBe(200);
        const newer = metadata();
        expect(newer).toMatchObject({ last_modified_by: adminId });
        vi.advanceTimersByTime(2_000);
        expect(metadata()).toEqual(newer);
      }
      expect(service.flushProject(projectId)?.ok).toBe(true);
      vi.advanceTimersByTime(65_000);
      expect(service.stats().rooms).toBe(0);
      expect(persist).toHaveBeenCalledTimes(1);
      const author = { author_id: action === "delete" ? null : writer.id };
      expect(db.prepare("SELECT author_id FROM project_edit_segments WHERE project_id = ?").all(projectId)).toEqual([author]);
      expect(db.prepare("SELECT author_id FROM project_history_versions WHERE project_id = ? AND reason = 'autosave'")
        .all(projectId)).toEqual([author]);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_deferred_metadata");
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("reports oversized-edit rejection after stateSaveTimer fires during a snapshot barrier without polluting the next normal edit", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Barrier oversized rejection" }
    });
    const projectId = created.json().project.id as string;
    const source = "\\documentclass{article}\n\\begin{document}\nClean.\n\\end{document}\n";
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const persistedEvents: CollaborationPersistEvent[] = [];

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db, (event) => persistedEvents.push(event));
    const peer = createFakeSocketPeer();
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      service.beginSnapshotBarrier(projectId);

      // Insert oversized content and request a flush while the barrier is active.
      const huge = "X".repeat(maxCollaborativeFileBytes(config) + 64);
      peer.doc.getText("source:main.tex").insert(0, huge);
      const deferredFlushId = peer.sendFlush();

      // Advance past STATE_SAVE_DELAY_MS (750ms) so persistRoomState rejects and reverts the edit.
      vi.advanceTimersByTime(1_000);
      expect(peer.doc.getText("source:main.tex").toString()).toBe(source);

      const room = (service as unknown as { rooms: Map<string, {
        pendingEditSegments: { filePath: string }[]; rejectedPaths: Set<string>;
      }> }).rooms.get(projectId)!;
      expect(room.rejectedPaths.has("main.tex")).toBe(true);
      expect(room.pendingEditSegments).toHaveLength(0);

      // Releasing the barrier must report ok: false for the rejected path both to caller and browser.
      const barrierReceipt = service.endSnapshotBarrier(projectId);
      expect(barrierReceipt).toMatchObject({ ok: false, failedPaths: ["main.tex"] });
      expect(peer.flushReceipts.get(deferredFlushId)).toMatchObject({ ok: false, failedPaths: ["main.tex"] });
      expect(persistedEvents).toHaveLength(0);

      // The next normal edit must succeed with ok: true and contain no rejected oversized spans.
      peer.doc.getText("source:main.tex").insert(0, "% normal edit\n");
      const nextFlushId = peer.sendFlush();
      expect(peer.flushReceipts.get(nextFlushId)).toMatchObject({ ok: true, failedPaths: [] });
      expect(fs.readFileSync(mainPath, "utf8")).toBe(`% normal edit\n${source}`);
      expect(persistedEvents).toHaveLength(1);
      const allInserted = persistedEvents[0].edits.flatMap((segment) =>
        segment.steps.flatMap((step) => step.spans.map((span) => span.insertedPreview))
      ).join("");
      expect(allInserted).toContain("% normal edit\n");
      expect(allInserted).not.toContain("XXXX");
    } finally {
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("retains an idle room with state-only CRDT updates across collaboration.bin EPERM failures until persisted", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "State-only idle retention" }
    });
    const projectId = created.json().project.id as string;
    const statePath = collaborationStatePath(config, projectId);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    const internals = service as unknown as {
      initializeRoom: (id: string, generation: number) => Promise<{ doc: Y.Doc }>;
      scheduleRoomCleanup: (room: { doc: Y.Doc }) => void;
    };
    const origRename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(statePath)) {
        const error = new Error("Simulated state-only EPERM") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return origRename(from, to);
    });
    try {
      const room = await internals.initializeRoom(projectId, 0);
      // Persist clean initial state before blocking collaboration.bin.
      renameSpy.mockImplementation(origRename);
      expect(service.flushProject(projectId)?.ok).toBe(true);

      // Re-enable EPERM, mutate a pure CRDT map (no text file dirty), and arm idle eviction.
      renameSpy.mockImplementation((from, to) => {
        if (path.resolve(String(to)) === path.resolve(statePath)) {
          const error = new Error("Simulated state-only EPERM") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        }
        return origRename(from, to);
      });
      room.doc.getMap("test:state-only").set("value", "state-only");
      internals.scheduleRoomCleanup(room);

      // Wait well past ROOM_IDLE_MS (30s): room must remain alive while stateDirty cannot persist.
      vi.advanceTimersByTime(45_000);
      expect(service.stats().rooms).toBe(1);

      // Restore writes: bounded state-save retry persists collaboration.bin, then idle eviction cleans up.
      renameSpy.mockRestore();
      vi.advanceTimersByTime(17_000);
      const decoded = new Y.Doc();
      try {
        Y.applyUpdate(decoded, collaborationStateUpdate(fs.readFileSync(statePath)));
        expect(decoded.getMap("test:state-only").get("value")).toBe("state-only");
      } finally { decoded.destroy(); }

      vi.advanceTimersByTime(30_000);
      expect(service.stats().rooms).toBe(0);
    } finally {
      renameSpy.mockRestore();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("records edit history and comment anchor edits on the first edit to newly created or moved empty files in a live room", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "New empty file history" }
    });
    const projectId = created.json().project.id as string;
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    try {
      // Case 1: Newly created empty file edited via WebSocket.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "blank.tex", content: "" }
      })).statusCode).toBe(201);
      const firstEdit = "First live edit.\n";
      peer.doc.getText("source:blank.tex").insert(0, firstEdit);
      expect((await peer.flush()).ok).toBe(true);
      const blankHistory = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/edit-history?path=blank.tex&start=0&end=${firstEdit.length}&sourceHash=${sha256(firstEdit)}`,
        headers: { cookie: adminCookie }
      });
      expect(blankHistory.statusCode).toBe(200);
      expect(blankHistory.json().entries).toHaveLength(1);
      expect(blankHistory.json().entries[0]).toMatchObject({
        content: firstEdit,
        hasAgent: false,
        authors: [expect.objectContaining({ id: adminId })]
      });

      // Case 2: Newly created empty file moved to a new path, then edited via WebSocket.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "move-src.tex", content: "" }
      })).statusCode).toBe(201);
      expect((await app.inject({
        method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
        payload: { source: "move-src.tex", destinationDirectory: "", destinationName: "move-dst.tex" }
      })).statusCode).toBe(200);
      const movedEdit = "Edited after move.\n";
      peer.doc.getText("source:move-dst.tex").insert(0, movedEdit);
      expect((await peer.flush()).ok).toBe(true);
      const movedHistory = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/edit-history?path=move-dst.tex&start=0&end=${movedEdit.length}&sourceHash=${sha256(movedEdit)}`,
        headers: { cookie: adminCookie }
      });
      expect(movedHistory.statusCode).toBe(200);
      expect(movedHistory.json().entries).toHaveLength(1);
      expect(movedHistory.json().entries[0]).toMatchObject({
        content: movedEdit,
        hasAgent: false,
        authors: [expect.objectContaining({ id: adminId })]
      });

      // Case 3: Newly tracked file imported externally records both edit step and pendingCommentEdits.
      const standalone = new CollaborationService(config, db);
      try {
        const internals = standalone as unknown as {
          initializeRoom: (id: string, generation: number) => Promise<{
            pendingEditSegments: Array<{ filePath: string; hasAgent?: boolean }>;
            pendingCommentEdits: Map<string, unknown[]>;
          }>;
        };
        const room = await internals.initializeRoom(projectId, 0);
        expect(standalone.importExternalText(projectId, "agent-new.tex", "\\section{New}\nBody.\n", adminId, { agent: true })).toBe(true);
        expect(room.pendingEditSegments).toEqual([expect.objectContaining({ filePath: "agent-new.tex", hasAgent: true })]);
        expect(room.pendingCommentEdits.get("agent-new.tex")?.length).toBe(1);
      } finally {
        standalone.destroy();
      }
    } finally {
      peer.destroy();
    }
  });

  it.each([
    { source: "draft.tex", destination: "draft.tmp", snapshot: "New\nDraft\n", expected: "New\r\nDraft\r\n" },
    { source: "draft.tex", destination: "draft.tmp", snapshot: "", expected: "" },
    { source: "draft.tex", destination: "draft.tmp", snapshot: "Retry", expected: "Retry", failWrite: true },
    { source: "draft.tmp", destination: "draft.tex", snapshot: "", expected: "Original\r\n" },
    { source: "draft.tmp", destination: "draft.tex", snapshot: "Stale", expected: "Original\r\n" }
  ])("preserves cold $source -> $destination with snapshot '$snapshot'", async ({ source, destination, snapshot, expected, failWrite }) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Cold rename" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    fs.writeFileSync(path.join(sourceDir, source), "Original\r\n");
    const statePath = collaborationStatePath(config, projectId);
    const persisted = new Y.Doc();
    try {
      for (const file of [source, destination]) {
        const text = persisted.getText(`source:${file}`);
        text.insert(0, "old");
        text.delete(0, text.length);
        if (file === source && snapshot) text.insert(0, snapshot);
      }
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    } finally { persisted.destroy(); }
    const rename = (from: string, to: string) => app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source: from, destinationDirectory: "", destinationName: to }
    });
    if (failWrite) {
      const originalRename = fs.renameSync;
      const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === path.join(sourceDir, source)) throw Object.assign(new Error("busy"), { code: "EPERM" });
        originalRename(from, to);
      });
      try {
        expect((await rename(source, destination)).statusCode).toBe(409);
        expect(fs.readFileSync(path.join(sourceDir, source), "utf8")).toBe("Original\r\n");
        expect(fs.existsSync(path.join(sourceDir, destination))).toBe(false);
      } finally { spy.mockRestore(); }
    }
    expect((await rename(source, destination)).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(sourceDir, destination), "utf8")).toBe(expected);
    if (destination === "draft.tmp") {
      expect((await rename(destination, "draft.tex")).statusCode).toBe(200);
    }
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    try {
      expect(peer.doc.getText("source:draft.tex").toString()).toBe(expected.replaceAll("\r\n", "\n"));
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(sourceDir, "draft.tex"), "utf8")).toBe(expected);
    } finally { peer.destroy(); }
  });

  it("re-evaluates collaborative eligibility when renaming between non-collaborative and collaborative paths", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Move eligibility" }
    });
    const projectId = created.json().project.id as string;
    const sourceDir = path.join(config.projectsDir, projectId, "source");
    const peer = await TestPeer.connect(app, projectId, adminCookie, { id: adminId, username: "admin", name: "Administrator" });
    const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
    const rename = (source: string, destinationName: string) => app.inject({
      method: "PATCH", url: `/api/projects/${projectId}/path`, headers: { cookie: adminCookie },
      payload: { source, destinationDirectory: "", destinationName }
    });
    try {
      // 1. Non-collaborative text file -> .tex preserves original content, flushes edits, records history, and survives restart.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "draft.tmp", content: "ORIGINAL" }
      })).statusCode).toBe(201);
      const projectTimestamp = () => db.prepare("SELECT updated_at FROM projects WHERE id = ?").get(projectId);
      const before = projectTimestamp();
      const originalRead = fs.readFileSync;
      const read = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
        if (file === path.join(sourceDir, "draft.tex")) throw Object.assign(new Error("busy"), { code: "EPERM" });
        return originalRead(file, options);
      });
      try {
        expect((await rename("draft.tmp", "draft.tex")).statusCode).toBe(500);
      } finally { read.mockRestore(); }
      expect(projectTimestamp()).toEqual(before);
      expect(db.prepare("SELECT 1 FROM collaboration_disk_overrides WHERE project_id = ?").get(projectId)).toBeUndefined();
      expect(fs.readFileSync(path.join(sourceDir, "draft.tmp"), "utf8")).toBe("ORIGINAL");
      expect(fs.existsSync(path.join(sourceDir, "draft.tex"))).toBe(false);
      expect((await rename("draft.tmp", "draft.tex")).statusCode).toBe(200);
      await waitFor(() => peer.doc.getText("source:draft.tex").toString() === "ORIGINAL");
      peer.doc.getText("source:draft.tex").insert("ORIGINAL".length, "\nEDITED\n");
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(sourceDir, "draft.tex"), "utf8")).toBe("ORIGINAL\nEDITED\n");
      const draftHistory = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/edit-history?path=draft.tex&start=9&end=15&sourceHash=${sha256("ORIGINAL\nEDITED\n")}`,
        headers: { cookie: adminCookie }
      });
      expect(draftHistory.statusCode).toBe(200);
      expect(draftHistory.json().entries).toHaveLength(1);

      // 2. Empty non-collaborative file -> .tex saves edits and records first edit history.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "empty.tmp", content: "" }
      })).statusCode).toBe(201);
      expect((await rename("empty.tmp", "empty.tex")).statusCode).toBe(200);
      const emptyEdit = "From empty tmp.\n";
      peer.doc.getText("source:empty.tex").insert(0, emptyEdit);
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(sourceDir, "empty.tex"), "utf8")).toBe(emptyEdit);
      const emptyHistory = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/edit-history?path=empty.tex&start=0&end=${emptyEdit.length}&sourceHash=${sha256(emptyEdit)}`,
        headers: { cookie: adminCookie }
      });
      expect(emptyHistory.statusCode).toBe(200);
      expect(emptyHistory.json().entries).toHaveLength(1);

      // 3. Non-collaborative CRLF file -> previously deleted .tex clears tombstone and keeps CRLF.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "revived.tex", content: "OLD\n" }
      })).statusCode).toBe(201);
      expect((await app.inject({
        method: "DELETE", url: `/api/projects/${projectId}/file?path=revived.tex`, headers: { cookie: adminCookie }
      })).statusCode).toBe(200);
      fs.writeFileSync(path.join(sourceDir, "crlf.tmp"), "Line1\r\nLine2\r\n");
      expect((await rename("crlf.tmp", "revived.tex")).statusCode).toBe(200);
      await waitFor(() => peer.doc.getText("source:revived.tex").toString() === "Line1\nLine2\n");
      peer.doc.getText("source:revived.tex").insert("Line1\nLine2\n".length, "Line3\n");
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(sourceDir, "revived.tex"), "utf8")).toBe("Line1\r\nLine2\r\nLine3\r\n");

      // 4. Binary and oversized non-collaborative files -> .tex must not enter collaborative editing.
      const binaryBytes = Buffer.from([0x00, 0x01, 0x02, 0x61, 0x62]);
      const oversizedText = "B".repeat(maxCollaborativeFileBytes(config) + 32);
      fs.writeFileSync(path.join(sourceDir, "bin.tmp"), binaryBytes);
      fs.writeFileSync(path.join(sourceDir, "big.tmp"), oversizedText);
      expect((await rename("bin.tmp", "bin.tex")).statusCode).toBe(200);
      expect((await rename("big.tmp", "big.tex")).statusCode).toBe(200);
      peer.doc.getText("source:bin.tex").insert(0, "should not overwrite binary");
      peer.doc.getText("source:big.tex").insert(0, "should not overwrite oversized");
      expect((await peer.flush()).ok).toBe(true);
      expect(fs.readFileSync(path.join(sourceDir, "bin.tex"))).toEqual(binaryBytes);
      expect(fs.readFileSync(path.join(sourceDir, "big.tex"), "utf8")).toBe(oversizedText);

      // 5. Collaborative file -> non-collaborative removes collaborative status; renaming back restores it.
      expect((await app.inject({
        method: "POST", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
        payload: { path: "retire.tex", content: "KEEP ME\n" }
      })).statusCode).toBe(201);
      await waitFor(() => peer.doc.getText("source:retire.tex").toString() === "KEEP ME\n");
      expect((await rename("retire.tex", "retire.tmp")).statusCode).toBe(200);
      await waitFor(() => peer.doc.getText("source:retire.tex").toString() === "");
      peer.doc.getText("source:retire.tex").insert(0, "late stray write");
      await waitFor(() => peer.doc.getText("source:retire.tex").toString() === "");
      expect(fs.readFileSync(path.join(sourceDir, "retire.tmp"), "utf8")).toBe("KEEP ME\n");
      expect((await rename("retire.tmp", "retire.tex")).statusCode).toBe(200);
      await waitFor(() => peer.doc.getText("source:retire.tex").toString() === "KEEP ME\n");

      // Simulate restart recovery from collaboration.bin: no promoted or retired file loses content.
      const restarted = new CollaborationService(config, db);
      try {
        const internals = restarted as unknown as { initializeRoom: (id: string, generation: number) => Promise<unknown> };
        await internals.initializeRoom(projectId, 0);
        expect(fs.readFileSync(path.join(sourceDir, "draft.tex"), "utf8")).toBe("ORIGINAL\nEDITED\n");
        expect(fs.readFileSync(path.join(sourceDir, "empty.tex"), "utf8")).toBe(emptyEdit);
        expect(fs.readFileSync(path.join(sourceDir, "revived.tex"), "utf8")).toBe("Line1\r\nLine2\r\nLine3\r\n");
        expect(fs.readFileSync(path.join(sourceDir, "retire.tex"), "utf8")).toBe("KEEP ME\n");
        expect(fs.readFileSync(path.join(sourceDir, "bin.tex"))).toEqual(binaryBytes);
        expect(fs.readFileSync(path.join(sourceDir, "big.tex"), "utf8")).toBe(oversizedText);
      } finally {
        restarted.destroy();
      }
    } finally {
      peer.destroy();
    }

    // 6. Cold room: moving a collaborative file to a non-collaborative extension does not copy it into collaboration.bin.
    const cold = new CollaborationService(config, db);
    try {
      const statePath = collaborationStatePath(config, projectId);
      fs.renameSync(path.join(sourceDir, "retire.tex"), path.join(sourceDir, "retire.tmp"));
      cold.movePath(projectId, "retire.tex", "retire.tmp", adminId);
      const decoded = new Y.Doc();
      try {
        Y.applyUpdate(decoded, collaborationStateUpdate(fs.readFileSync(statePath)));
        expect(decoded.getText("source:retire.tex").toString()).toBe("");
        expect(decoded.share.has("source:retire.tmp")).toBe(false);
      } finally {
        decoded.destroy();
      }
    } finally {
      cold.destroy();
    }
  });

  it("flushes source and CRDT state at the max-wait deadline during continuous editing", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Max wait flush" }
    });
    const projectId = created.json().project.id as string;
    const mainPath = path.join(config.projectsDir, projectId, "source", "main.tex");
    const statePath = collaborationStatePath(config, projectId);
    const initial = "\\documentclass{article}\n\\begin{document}\nBase.\n\\end{document}\n";
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: initial }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    const peer = createFakeSocketPeer();
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      const internals = service as unknown as {
        rooms: Map<string, { pendingCommentEdits: Map<string, unknown[]>; stateDirty: boolean }>;
      };
      const room = internals.rooms.get(projectId)!;

      // Type every 400ms (always shorter than the 750ms debounce) for 5.2s.
      let typed = "";
      for (let step = 0; step < 13; step += 1) {
        const ch = String.fromCharCode(65 + (step % 26));
        peer.doc.getText("source:main.tex").insert(step, ch);
        typed += ch;
        vi.advanceTimersByTime(400);
      }

      // Max-wait (5s) must have forced a flush even though typing never paused.
      const diskAfterBurst = fs.readFileSync(mainPath, "utf8");
      expect(diskAfterBurst).not.toBe(initial);
      expect(diskAfterBurst.startsWith(typed.slice(0, 12))).toBe(true);
      expect(fs.existsSync(statePath)).toBe(true);
      // Pending comment batches must have been drained by the max-wait flush.
      expect(room.pendingCommentEdits.get("main.tex")?.length ?? 0).toBeLessThanOrEqual(1);

      // Pause 1s so the trailing character flushes via the normal 750ms debounce.
      vi.advanceTimersByTime(1_000);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(`${typed}${initial}`);
      expect(room.stateDirty).toBe(false);

      // Continuous edits behind a snapshot barrier must also persist collaboration.bin at max-wait.
      service.beginSnapshotBarrier(projectId);
      const beforeBarrierDisk = fs.readFileSync(mainPath, "utf8");
      for (let step = 0; step < 13; step += 1) {
        peer.doc.getText("source:main.tex").insert(0, "!");
        vi.advanceTimersByTime(400);
      }
      expect(fs.readFileSync(mainPath, "utf8")).toBe(beforeBarrierDisk);
      const decoded = new Y.Doc();
      try {
        Y.applyUpdate(decoded, collaborationStateUpdate(fs.readFileSync(statePath)));
        expect(decoded.getText("source:main.tex").toString().startsWith("!".repeat(12))).toBe(true);
      } finally {
        decoded.destroy();
      }
      expect(service.endSnapshotBarrier(projectId)?.ok).toBe(true);
      expect(fs.readFileSync(mainPath, "utf8")).toBe(`${"!".repeat(13)}${typed}${initial}`);
    } finally {
      peer.doc.destroy();
      service.destroy();
      vi.useRealTimers();
    }
  });

  it("reuses observed SHA-256 hashes across keystrokes and avoids redundant diskText/toString work on flush", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Hash and flush reuse" }
    });
    const projectId = created.json().project.id as string;
    const source = "Line 1\r\nLine 2\r\n";
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/file`, headers: { cookie: adminCookie },
      payload: { path: "main.tex", content: source }
    })).statusCode).toBe(200);
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const persistedEvents: CollaborationPersistEvent[] = [];
    const service = new CollaborationService(config, db, (event) => persistedEvents.push(event));
    const peer = createFakeSocketPeer();
    const hashSpy = vi.spyOn(editHistoryModule, "hashText");
    const diskTextSpy = vi.spyOn(sourceLinesModule, "diskText");
    try {
      await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
      hashSpy.mockClear();

      // 5 consecutive keystrokes should compute 6 full-document hashes (1 initial before + 5 after), not 10.
      const text = peer.doc.getText("source:main.tex");
      for (const ch of ["a", "b", "c", "d", "e"]) text.insert(0, ch);
      expect(hashSpy).toHaveBeenCalledTimes(6);

      // Flushing a CRLF file must render diskText once (not 3x across rejectOversizedTexts/persistRoomState/write)
      // and avoid redundant Y.Text.toString() calls.
      diskTextSpy.mockClear();
      const toStringSpy = vi.spyOn(Y.Text.prototype as { toString(): string }, "toString");
      try {
        expect(service.flushProject(projectId)?.ok).toBe(true);
        expect(diskTextSpy).toHaveBeenCalledTimes(1);
        expect(toStringSpy).toHaveBeenCalledTimes(0);
      } finally {
        toStringSpy.mockRestore();
      }

      // Edit history hash chain must remain exact across all 5 steps.
      const steps = persistedEvents[0]?.edits[0]?.steps ?? [];
      expect(steps).toHaveLength(5);
      expect(steps[0].beforeHash).toBe(editHistoryModule.hashText("Line 1\nLine 2\n"));
      for (let i = 1; i < steps.length; i += 1) {
        expect(steps[i].beforeHash).toBe(steps[i - 1].afterHash);
      }
      expect(steps[4].afterHash).toBe(editHistoryModule.hashText("edcbaLine 1\nLine 2\n"));

      // Next edit after flush still reuses the cached observedHash (only 1 hashText call).
      hashSpy.mockClear();
      text.insert(0, "f");
      expect(hashSpy).toHaveBeenCalledTimes(1);
      expect(service.flushProject(projectId)?.ok).toBe(true);

      // An HTTP update invalidates observedHash so the next edit hashes the new baseline cleanly.
      const replaced = "Replaced\r\n";
      service.updateFile(projectId, "main.tex", replaced, adminId);
      hashSpy.mockClear();
      text.insert(0, "!");
      expect(hashSpy).toHaveBeenCalledTimes(2);
      expect(service.flushProject(projectId)?.ok).toBe(true);
      const lastSteps = persistedEvents.at(-1)?.edits[0]?.steps ?? [];
      expect(lastSteps[0]?.beforeHash).toBe(editHistoryModule.hashText("Replaced\n"));
      expect(lastSteps[0]?.afterHash).toBe(editHistoryModule.hashText("!Replaced\n"));
    } finally {
      hashSpy.mockRestore();
      diskTextSpy.mockRestore();
      peer.doc.destroy();
      service.destroy();
    }
  });

  it("disposes a partially hydrated room when reading recovery records fails", async () => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Recovery failure" }
    });
    const projectId = created.json().project.id as string;
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const statePath = collaborationStatePath(config, projectId);
    const persisted = new Y.Doc();
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, Y.encodeStateAsUpdate(persisted));
    persisted.destroy();

    const service = new CollaborationService(config, db);
    const internals = service as unknown as {
      loadDiskOverrides: (id: string) => unknown[];
      loadRoomBootstrap: (id: string) => Promise<{ doc: Y.Doc }>;
    };
    const load = vi.spyOn(internals, "loadRoomBootstrap");
    const overrides = vi.spyOn(internals, "loadDiskOverrides").mockImplementationOnce(() => { throw new Error("database busy"); });
    const failed = createFakeSocketPeer();
    const retry = createFakeSocketPeer();
    const close = vi.spyOn(failed.socket, "close");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const timers = vi.getTimerCount();
      await service.connect(failed.socket, projectId, user, sessionId(adminCookie));
      expect(overrides).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledWith(1011, expect.any(String));
      expect(service.stats()).toMatchObject({ rooms: 0, sessions: 0, initializing: 0 });
      expect((await load.mock.results[0].value).doc.isDestroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(timers);
      await service.connect(retry.socket, projectId, user, sessionId(adminCookie));
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 1 });
    } finally {
      retry.close();
      service.destroy();
      failed.doc.destroy();
      retry.doc.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it.each(["cold", "hot"])("rolls back a failed protocol send in a %s room before the socket closes", async (mode) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: "Handshake failure " + mode }
    });
    const projectId = created.json().project.id as string;
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;
    const service = new CollaborationService(config, db);
    const failed = createFakeSocketPeer();
    const retry = createFakeSocketPeer();
    // A real close handshake does not synchronously emit the close event.
    const close = vi.spyOn(failed.socket, "close").mockImplementation(() => {});
    vi.spyOn(failed.socket, "send").mockImplementationOnce(() => { throw new Error("send failed"); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (mode === "hot") await service.prepareSourceEditRoom(projectId);
      await service.connect(failed.socket, projectId, user, sessionId(adminCookie));
      expect(close).toHaveBeenCalledWith(1011, expect.any(String));
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 0, initializing: 0 });
      expect(failed.socket.listenerCount("message")).toBe(0);
      vi.advanceTimersByTime(30_000);
      expect(close).toHaveBeenCalledOnce();
      expect(service.stats().rooms).toBe(0);
      await service.connect(retry.socket, projectId, user, sessionId(adminCookie));
      failed.socket.emit("close");
      expect(service.stats()).toMatchObject({ rooms: 1, sessions: 1 });
      retry.doc.getText("source:main.tex").insert(0, "% retry\n");
      expect(service.flushProject(projectId)?.ok).toBe(true);
    } finally {
      retry.close();
      service.destroy();
      failed.doc.destroy();
      retry.doc.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it.each([
    "socket-closed",
    "access-revoked",
    "generation-changed",
    "generation-during-load",
    "maintenance-during-load",
    "maintenance-after-create"
  ] as const)("cleans up or removes empty rooms when connect() aborts on %s", async (scenario) => {
    const created = await app.inject({
      method: "POST", url: "/api/projects", headers: { cookie: adminCookie }, payload: { name: `Connect race ${scenario}` }
    });
    const projectId = created.json().project.id as string;
    const member = await createUser(app, adminCookie, `race-${scenario}-${randomUUID().slice(0, 6)}`, "Race Member");
    expect((await app.inject({
      method: "PUT", url: `/api/projects/${projectId}/members/${member.id}`, headers: { cookie: adminCookie },
      payload: { permission: "edit" }
    })).statusCode).toBe(200);
    const memberCookie = await login(app, (db.prepare("SELECT username FROM users WHERE id = ?").get(member.id) as { username: string }).username, "reader-password");
    const memberUser = db.prepare("SELECT * FROM users WHERE id = ?").get(member.id) as UserRow;
    const adminUser = db.prepare("SELECT * FROM users WHERE id = ?").get(adminId) as UserRow;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const service = new CollaborationService(config, db);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const loadStarted = new Promise<void>((resolve) => { started = resolve; });
    const internals = service as unknown as {
      loadRoomBootstrap: (id: string) => Promise<unknown>;
      createRoom: (id: string, bootstrap: unknown) => unknown;
      rooms: Map<string, { doc: Y.Doc }>;
    };
    const originalLoad = internals.loadRoomBootstrap.bind(service);
    vi.spyOn(internals, "loadRoomBootstrap").mockImplementation(async (id) => {
      started();
      await gate;
      return originalLoad(id);
    });
    const originalCreate = internals.createRoom.bind(service);
    if (scenario === "generation-changed" || scenario === "maintenance-after-create") {
      vi.spyOn(internals, "createRoom").mockImplementation((id, bootstrap) => {
        const room = originalCreate(id, bootstrap);
        if (scenario === "generation-changed") service.invalidateSourceTree(id, "figure.png");
        else service.beginMaintenance(id, "restore");
        return room;
      });
    }

    let readyState: number = WebSocket.OPEN;
    let closeCode: number | null = null;
    const socket = {
      get readyState() { return readyState; },
      close: (code: number) => {
        closeCode = code;
        readyState = WebSocket.CLOSED;
      }
    } as unknown as WebSocket;

    try {
      const connecting = service.connect(socket, projectId, memberUser, sessionId(memberCookie));
      await loadStarted;

      if (scenario === "socket-closed") {
        readyState = WebSocket.CLOSED;
      } else if (scenario === "access-revoked") {
        db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?").run(projectId, member.id);
      } else if (scenario === "generation-during-load") {
        service.invalidateSourceTree(projectId, "figure.png");
      } else if (scenario === "maintenance-during-load") {
        service.beginMaintenance(projectId, "restore");
      }

      release();
      await connecting;

      const expectedClose = scenario === "socket-closed"
        ? 1000
        : scenario === "access-revoked"
          ? 1008
          : 1013;
      expect(closeCode).toBe(expectedClose);
      expect(service.stats()).toMatchObject({ sessions: 0, initializing: 0 });

      if (scenario === "generation-during-load" || scenario === "maintenance-during-load" || scenario === "maintenance-after-create") {
        // Never leave a disposed zombie room registered in this.rooms during maintenance.
        expect(service.stats().rooms).toBe(0);
        expect(internals.rooms.has(projectId)).toBe(false);
        if (scenario !== "generation-during-load") service.endMaintenance(projectId);

        // A subsequent connection after invalidation must hydrate a healthy room cleanly.
        vi.restoreAllMocks();
        const peer = createFakeSocketPeer();
        try {
          await service.connect(peer.socket, projectId, adminUser, sessionId(adminCookie));
          expect(service.stats()).toMatchObject({ rooms: 1, sessions: 1 });
          peer.doc.getText("source:main.tex").insert(0, "% after maintenance\n");
          expect(service.flushProject(projectId)?.ok).toBe(true);
        } finally {
          peer.close();
          peer.doc.destroy();
        }
      } else {
        // An empty room left behind by a failed attach/connect must be evicted on idle timeout.
        expect(service.stats().rooms).toBe(1);
        vi.advanceTimersByTime(30_000);
        expect(service.stats().rooms).toBe(0);
      }
    } finally {
      vi.restoreAllMocks();
      service.destroy();
      vi.useRealTimers();
    }
  });
});

function createFakeSocketPeer(metadata?: Record<string, unknown>, undoRevision?: string): {
  socket: WebSocket;
  doc: Y.Doc;
  close: () => void;
  sendFlush: () => string;
  flushReceipts: Map<string, { ok: boolean; revision: number; failedPaths: string[] }>;
} {
  const emitter = new EventEmitter();
  const doc = new Y.Doc();
  const flushReceipts = new Map<string, { ok: boolean; revision: number; failedPaths: string[] }>();
  let readyState: number = WebSocket.OPEN;
  const socket = Object.assign(emitter, {
    get readyState() { return readyState; },
    binaryType: "arraybuffer",
    send(payload: Uint8Array) {
      const decoder = decoding.createDecoder(payload);
      const messageType = decoding.readVarUint(decoder);
      if (messageType === MESSAGE_PROTOCOL) {
        const epoch = decoding.readVarString(decoder);
        const ack = encoding.createEncoder();
        encoding.writeVarUint(ack, MESSAGE_PROTOCOL);
        encoding.writeVarString(ack, epoch);
        encoding.writeVarUint(ack, COLLABORATION_PROTOCOL_VERSION);
        if (metadata) {
          encoding.writeVarUint(ack, 0);
          encoding.writeVarUint(ack, 1);
          if (undoRevision !== undefined) encoding.writeVarString(ack, undoRevision);
        }
        emitter.emit("message", encoding.toUint8Array(ack));
        const sync = encoding.createEncoder();
        encoding.writeVarUint(sync, MESSAGE_SYNC);
        syncProtocol.writeSyncStep1(sync, doc);
        emitter.emit("message", encoding.toUint8Array(sync));
      } else if (messageType === CollaborationMessageType.Metadata && metadata) {
        Object.assign(metadata, JSON.parse(decoding.readVarString(decoder)));
      } else if (messageType === MESSAGE_SYNC) {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, reply, doc, REMOTE_ORIGIN);
        if (encoding.length(reply) > 1) emitter.emit("message", encoding.toUint8Array(reply));
      } else if (messageType === MESSAGE_FLUSH) {
        const requestId = decoding.readVarString(decoder);
        const ok = decoding.readVarUint(decoder) === 1;
        const revision = decoding.readVarUint(decoder);
        decoding.readVarString(decoder); // persistedAt
        const failedCount = decoding.readVarUint(decoder);
        const failedPaths: string[] = [];
        for (let i = 0; i < failedCount; i += 1) failedPaths.push(decoding.readVarString(decoder));
        flushReceipts.set(requestId, { ok, revision, failedPaths });
      }
    },
    close() {
      if (readyState === WebSocket.CLOSED) return;
      readyState = WebSocket.CLOSED;
      emitter.emit("close");
    }
  }) as unknown as WebSocket;
  doc.on("update", (update, origin) => {
    if (origin !== REMOTE_ORIGIN && readyState === WebSocket.OPEN) {
      emitter.emit("message", syncUpdate(update));
    }
  });
  return {
    socket,
    doc,
    close: () => socket.close(),
    flushReceipts,
    sendFlush: () => {
      const requestId = randomUUID();
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_FLUSH);
      encoding.writeVarString(encoder, requestId);
      emitter.emit("message", encoding.toUint8Array(encoder));
      return requestId;
    }
  };
}

interface PeerUser { id: string; username: string; name: string }

class TestPeer {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  authoritativeCompileStates: Record<string, unknown> | null = null;
  pauseUpdates = false;
  readonly permissionChanges: string[] = [];
  readonly formatLeaseDurations = new Map<string, number>();
  private socket: WebSocket | null = null;
  private readonly queuedUpdates: Uint8Array[] = [];
  private syncResolve: (() => void) | null = null;
  private readonly synced = new Promise<void>((resolve) => { this.syncResolve = resolve; });
  private readonly flushRequests = new Map<string, { resolve: (receipt: { revision: number; persistedAt: string; ok: boolean; failedPaths: string[] }) => void; reject: (err: Error) => void }>();
  private readonly formatLeaseRequests = new Map<string, { resolve: (lease: { token: string; expiresAt: number }) => void; reject: (err: Error) => void }>();

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private constructor(private readonly user: PeerUser) {
    this.doc.on("update", (update, origin) => {
      if (origin === REMOTE_ORIGIN) return;
      if (this.pauseUpdates) this.queuedUpdates.push(update);
      else this.send(syncUpdate(update));
    });
    this.awareness.on("update", ({ added, updated, removed }: {
      added: number[]; updated: number[]; removed: number[];
    }, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) return;
      const changed = [...added, ...updated, ...removed];
      if (changed.length) this.send(awarenessMessage(encodeAwarenessUpdate(this.awareness, changed)));
    });
  }

  static async connect(
    app: FastifyInstance,
    projectId: string,
    cookie: string,
    user: PeerUser,
    seed?: (doc: Y.Doc) => void
  ): Promise<TestPeer> {
    const peer = new TestPeer(user);
    seed?.(peer.doc);
    const socket = await app.injectWS(
      `/api/collaboration/${projectId}`,
      { headers: { cookie, host: "localhost", origin: "http://localhost" }, socket: new Socket() },
      {
        onInit: (created) => peer.attach(created),
        onOpen: () => peer.start()
      }
    );
    peer.socket = socket;
    await peer.synced;
    return peer;
  }

  resumeUpdates(): void {
    this.pauseUpdates = false;
    for (const update of this.queuedUpdates.splice(0)) this.send(syncUpdate(update));
  }

  flush(): Promise<{ revision: number; persistedAt: string; ok: boolean; failedPaths: string[] }> {
    const requestId = randomUUID();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FLUSH);
    encoding.writeVarString(encoder, requestId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("flush timeout")), 2000);
      this.flushRequests.set(requestId, {
        resolve: (receipt) => { clearTimeout(timer); resolve(receipt); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      this.send(encoding.toUint8Array(encoder));
    });
  }

  acquireFormatLease(filePath: string): Promise<{ token: string; expiresAt: number }> {
    const requestId = randomUUID();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FORMAT_LEASE);
    encoding.writeVarString(encoder, "acquire");
    encoding.writeVarString(encoder, requestId);
    encoding.writeVarString(encoder, filePath);
    encoding.writeVarString(encoder, "");
    return new Promise((resolve, reject) => {
      this.formatLeaseRequests.set(requestId, { resolve, reject });
      this.send(encoding.toUint8Array(encoder));
    });
  }

  releaseFormatLease(filePath: string, token: string): Promise<void> {
    const requestId = randomUUID();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FORMAT_LEASE);
    encoding.writeVarString(encoder, "release");
    encoding.writeVarString(encoder, requestId);
    encoding.writeVarString(encoder, filePath);
    encoding.writeVarString(encoder, token);
    return new Promise((resolve, reject) => {
      this.formatLeaseRequests.set(requestId, {
        resolve: () => resolve(), reject
      });
      this.send(encoding.toUint8Array(encoder));
    });
  }

  destroy(): void {
    this.awareness.destroy();
    this.socket?.terminate();
    this.doc.destroy();
  }

  private attach(socket: WebSocket): void {
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.on("message", (data) => this.receive(rawData(data)));
  }

  private start(): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    this.send(encoding.toUint8Array(encoder));
    this.awareness.setLocalState({
      filePath: "main.tex", cursor: null,
      user: { id: this.user.id, username: this.user.username, name: this.user.name }
    });
  }

  private receive(bytes: Uint8Array): void {
    const decoder = decoding.createDecoder(bytes);
    const messageType = decoding.readVarUint(decoder);
    if (messageType === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      const syncType = syncProtocol.readSyncMessage(decoder, encoder, this.doc, REMOTE_ORIGIN);
      if (encoding.length(encoder) > 1) this.send(encoding.toUint8Array(encoder));
      if (syncType === syncProtocol.messageYjsSyncStep2) this.syncResolve?.();
    } else if (messageType === MESSAGE_AWARENESS) {
      applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), REMOTE_ORIGIN);
    } else if (messageType === MESSAGE_FLUSH) {
      const requestId = decoding.readVarString(decoder);
      const ok = decoding.hasContent(decoder) ? decoding.readVarUint(decoder) === 1 : true;
      const revision = decoding.hasContent(decoder) ? decoding.readVarUint(decoder) : 0;
      const persistedAt = decoding.hasContent(decoder) ? decoding.readVarString(decoder) : new Date(0).toISOString();
      const failedCount = decoding.hasContent(decoder) ? decoding.readVarUint(decoder) : 0;
      const failedPaths: string[] = [];
      for (let i = 0; i < failedCount; i++) {
        failedPaths.push(decoding.readVarString(decoder));
      }
      const pending = this.flushRequests.get(requestId);
      if (pending) {
        this.flushRequests.delete(requestId);
        if (!ok) {
          pending.reject(Object.assign(new Error(failedPaths.length ? `Failed to persist: ${failedPaths.join(", ")}` : "Save failed"), { failedPaths }));
        } else {
          pending.resolve({ revision, persistedAt, ok: true, failedPaths: [] });
        }
      }
    } else if (messageType === MESSAGE_PROTOCOL) {
      const epoch = decoding.readVarString(decoder);
      const acknowledgement = encoding.createEncoder();
      encoding.writeVarUint(acknowledgement, MESSAGE_PROTOCOL);
      encoding.writeVarString(acknowledgement, epoch);
      encoding.writeVarUint(acknowledgement, COLLABORATION_PROTOCOL_VERSION);
      this.send(encoding.toUint8Array(acknowledgement));
      const sync = encoding.createEncoder();
      encoding.writeVarUint(sync, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(sync, this.doc);
      this.send(encoding.toUint8Array(sync));
      this.send(awarenessMessage(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])));
    } else if (messageType === MESSAGE_PERMISSION) {
      const userId = decoding.readVarString(decoder);
      const permission = decoding.readVarString(decoder);
      if (userId === this.user.id) this.permissionChanges.push(permission);
    } else if (messageType === MESSAGE_COMPILE_STATES) {
      try { this.authoritativeCompileStates = JSON.parse(decoding.readVarString(decoder)) as Record<string, unknown>; }
      catch { this.authoritativeCompileStates = {}; }
    } else if (messageType === MESSAGE_FORMAT_LEASE) {
      const status = decoding.readVarString(decoder);
      const requestId = decoding.readVarString(decoder);
      const filePath = decoding.readVarString(decoder);
      const token = decoding.readVarString(decoder);
      const expiresAt = Number(decoding.readVarString(decoder));
      const reason = decoding.readVarString(decoder);
      if (status === "state") {
        decoding.readVarString(decoder); // holder ID
        decoding.readVarString(decoder); // holder name
        const remainingMs = decoding.readVarUint(decoder);
        if (remainingMs > 0) this.formatLeaseDurations.set(filePath, remainingMs);
        else this.formatLeaseDurations.delete(filePath);
        return;
      }
      const pending = this.formatLeaseRequests.get(requestId);
      if (!pending) return;
      this.formatLeaseRequests.delete(requestId);
      if (status === "denied") pending.reject(new Error(reason || "lease denied"));
      else pending.resolve({ token, expiresAt });
    }
  }

  private send(message: Uint8Array): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(message);
  }
}

async function createUser(app: FastifyInstance, cookie: string, username: string, displayName: string) {
  const response = await app.inject({
    method: "POST", url: "/api/admin/users", headers: { cookie },
    payload: { username, displayName, password: username === "collab-editor" ? "editor-password" : "reader-password" }
  });
  expect(response.statusCode).toBe(201);
  return response.json().user as { id: string };
}

async function login(app: FastifyInstance, username: string, password: string): Promise<string> {
  const response = await loginEstablishedUser(app, { method: "POST", url: "/api/auth/login", payload: { username, password } });
  expect(response.statusCode).toBe(200);
  return sessionCookie(response.headers);
}

function sessionCookie(headers: OutgoingHttpHeaders): string {
  const value = headers["set-cookie"];
  const cookie = Array.isArray(value) ? value[0] : value;
  if (typeof cookie !== "string" || !cookie) throw new Error("Expected a Set-Cookie response header");
  return cookie.split(";")[0];
}

const sessionId = (cookie: string) => digestToken(cookie.slice("texlite_session=".length));

function syncUpdate(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function awarenessMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

function rawData(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for collaboration state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
import { loginEstablishedUser } from "./establishedUser";
