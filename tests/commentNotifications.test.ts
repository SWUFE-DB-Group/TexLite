import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feishuNotificationsPath as endpoint, notificationPaths, type CommentNotificationSettings } from "../src/shared/commentNotifications.js";
import { buildApp } from "../src/server/app.js";
import type { Config } from "../src/server/config.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { CommentNotifications } from "../src/server/commentNotifications.js";
import { createSessionToken } from "../src/server/security.js";
import { createTestConfig } from "./helpers/testConfig";

const basePath = "/texlite";
const webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/fixture-webhook-12345678";
const discordWebhook = "https://discord.com/api/webhooks/123456789012345678/fixture-123456789012345678901234567890";
const secret = "fake-secret-for-tests";
const preferences = { linkOrigin: "http://localhost:3009", includeReplies: false,
  mentions: { mode: "off", projectIds: [] }, comments: { mode: "off", projectIds: [] } };

describe("comment notifications", () => {
  let root: string, config: Config, db: DatabaseConnection, app: FastifyInstance, worker: CommentNotifications;
  const cookies = new Map<string, string>();
  const feishu = vi.fn<typeof fetch>();
  const discord = vi.fn<typeof fetch>();
  const web = (method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", url: string, user = "author", payload?: object,
    headers: Record<string, string> = {}) => app.inject({ method, url: basePath + url,
      headers: { ...(cookies.has(user) ? { cookie: cookies.get(user) } : {}), ...headers }, ...(payload ? { payload } : {}) });
  const save = (payload = {}) => web("PUT", endpoint, "reader", { ...preferences, webhook, secret, shareDetails: true, ...payload });
  const requestText = () => feishu.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).content.text as string);
  const notificationColumns = (database: DatabaseConnection) =>
    database.prepare("PRAGMA table_info(notification_settings)").all().map(column => (column as { name: string }).name);
  const hasJobsTable = (database: DatabaseConnection) =>
    Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_jobs'").get());

  async function project(name: string) {
    const response = await web("POST", "/api/projects", "author", { name });
    expect(response.statusCode, response.body).toBe(201);
    const id: string = response.json().project.id;
    db.prepare("INSERT INTO project_members (project_id, user_id, permission, created_at) VALUES (?, 'reader', 'edit', '2026-01-01')").run(id);
    return id;
  }
  async function comment(id: string, content: string, user = "author"): Promise<string> {
    const response = await web("POST", `/api/projects/${id}/comments`, user, { path: "main.tex", startOffset: 0, endOffset: 4, content });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().comment.id;
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-feishu-test-"));
    config = createTestConfig(root, { basePath });
    db = openDatabase(config);
    for (const id of ["author", "reader"]) {
      db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, can_create_projects, created_at) VALUES (?, ?, ?, 'unused', 'user', 1, '2026-01-01')")
        .run(id, id, id);
      const session = createSessionToken();
      cookies.set(id, "texlite_session=" + session.token);
      db.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,'2099-01-01','2026-01-01')").run(session.digest, id);
    }
    feishu.mockReset().mockImplementation(async () => Response.json({ code: 0 }));
    discord.mockReset().mockImplementation(async () => Response.json({ id: "discord-message" }));
    worker = new CommentNotifications(config, db, feishu, undefined, discord);
    app = await buildApp(config, db, { logger: false, notifications: worker });
  });
  afterEach(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("sends a signed localhost test without persisting delivery records or leaking credentials", async () => {
    expect(hasJobsTable(db)).toBe(false);
    expect(notificationColumns(db)).toEqual(["user_id", "channel", "connection", "preferences", "signs_requests", "share_details"]);
    expect((await web("GET", endpoint, "anonymous")).statusCode).toBe(401);
    expect((await web("PUT", endpoint, "reader", { ...preferences, webhook }, { origin: "https://foreign.example" })).statusCode).toBe(403);
    for (const invalid of ["http://localhost:3009/mcp", webhook + "?redirect=x", webhook.replace("open.feishu.cn", "open.feishu.cn.example")]) {
      expect((await save({ webhook: invalid })).json().code).toBe("FEISHU_WEBHOOK_INVALID");
    }
    const projectId = await project("Paper");
    db.prepare("UPDATE projects SET icon = ?, icon_color = ? WHERE id = ?").run("book-open", "teal", projectId);
    const saved = await save();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<CommentNotificationSettings>()).toMatchObject({
      configured: true, webhook, signsRequests: true, preferences,
      projects: [{ id: projectId, name: "Paper", icon: "book-open", iconColor: "teal" }]
    });
    expect((await web("GET", endpoint)).json()).toMatchObject({
      configured: false, webhook: null,
      preferences: { mentions: { mode: "all", projectIds: [] }, comments: { mode: "off", projectIds: [] }, includeReplies: false, linkOrigin: "" }
    });
    const rawSettings = JSON.stringify(db.prepare("SELECT * FROM notification_settings").all());
    expect(rawSettings).not.toContain(webhook);
    expect(rawSettings).not.toContain(secret);
    expect(saved.body).not.toContain(secret);
    const tested = await web("POST", endpoint + "/test", "reader", undefined, { "accept-language": "zh" });
    expect(tested.statusCode, tested.body).toBe(200);
    // Saving from a browser origin without an explicit linkOrigin captures the validated request origin.
    const fromBrowser = await web("PUT", notificationPaths.discord, "reader",
      { mentions: { mode: "all", projectIds: [] }, comments: { mode: "off", projectIds: [] }, includeReplies: false, shareDetails: true, webhook: discordWebhook },
      { host: "tex.example.com", "x-forwarded-proto": "https", origin: "https://tex.example.com", "accept-language": "zh" });
    expect(fromBrowser.statusCode, fromBrowser.body).toBe(200);
    expect(fromBrowser.json<CommentNotificationSettings>().preferences.linkOrigin).toBe("https://tex.example.com");
    await web("DELETE", notificationPaths.discord, "reader");
    const [[url, options]] = feishu.mock.calls;
    const body = JSON.parse(String(options?.body));
    expect(url).toBe(webhook);
    expect(options?.redirect).toBe("error");
    expect(body.sign).toBe(createHmac("sha256", body.timestamp + "\n" + secret).digest("base64"));
    expect(body.content.text).toBe("TexLite · Feishu notifications are connected.");
    expect((await web("POST", endpoint + "/test", "reader")).statusCode).toBe(429);
  });

  it("honors multiple projects, gives mentions priority, and sends the reply author's own text", async () => {
    const [a, b, c] = [await project("A"), await project("B"), await project("C")];
    const saved = await save({ mentions: { mode: "all", projectIds: [] }, comments: { mode: "selected", projectIds: [a, b] } });
    expect(saved.statusCode, saved.body).toBe(200);
    await comment(a, "Private manuscript note @reader");
    const thread = await comment(b, "Private normal comment");
    await comment(c, "Unsubscribed notification");
    await comment(b, "My own comment", "reader");
    const replyPath = `/api/projects/${b}/comments/${thread}/replies`;
    expect((await web("POST", replyPath, "author", { content: "Normal private reply" })).statusCode).toBe(201);
    expect((await web("POST", replyPath, "author", { content: "Another private reply @reader" })).statusCode).toBe(201);
    await worker.flush();
    const messages = requestText();
    expect(messages).toHaveLength(3);
    expect(messages.filter(message => message.includes("mentioned"))).toHaveLength(2);
    expect(messages.find(message => message.includes("new TexLite comment"))).toContain("http://localhost:3009/texlite/project/" + b);
    expect(messages.find(message => message.includes(a))).toContain("?mention=");
    expect(messages.find(message => message.includes("Another private reply"))).toContain("Project: B\nFrom: author\nPreview: Another private reply @reader");
    expect(messages.find(message => message.includes("new TexLite comment"))).toContain("Preview: Private normal comment");
    expect(messages.join()).not.toContain("Normal private reply");
  });

  it("hides archived projects from the picker, includes them under all-project mode, and enforces current membership", async () => {
    const id = await project("Archived");
    expect((await web("PUT", `/api/projects/${id}/archive`, "reader")).statusCode).toBe(200);
    const saved = await save({ comments: { mode: "all", projectIds: [] } });
    expect(saved.json<CommentNotificationSettings>().projects).toEqual([]);
    await comment(id, "Event for all projects");
    await worker.flush();
    expect(feishu).toHaveBeenCalledTimes(1);
    db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = 'reader'").run(id);
    await comment(id, "Event after removal");
    await worker.flush();
    expect(feishu).toHaveBeenCalledTimes(1);
  });

  it("notifies edits only for newly added mentions and drops failed deliveries without retrying or persisting jobs", async () => {
    const id = await project("Paper");
    await save({ mentions: { mode: "selected", projectIds: [id] } });
    const thread = await comment(id, "Original");
    await worker.flush();
    expect(feishu).not.toHaveBeenCalled();
    const url = `/api/projects/${id}/comments/${thread}`;
    feishu.mockResolvedValueOnce(Response.json({ code: 11232 }));
    expect((await web("PATCH", url, "author", { expectedContent: "Original", content: "Updated @reader" })).statusCode).toBe(200);
    expect((await web("PATCH", url, "author", { expectedContent: "Updated @reader", content: "Polished @reader" })).statusCode).toBe(200);
    await worker.flush();
    expect(feishu).toHaveBeenCalledTimes(1);
    expect(hasJobsTable(db)).toBe(false);
    expect((await web("DELETE", endpoint, "reader")).json()).toMatchObject({ configured: false });
    await comment(id, "Another @reader");
    await worker.flush();
    expect(feishu).toHaveBeenCalledTimes(1);
  });

  it("delivers independent Discord subscriptions and safely clips Unicode previews", async () => {
    const id = await project("New paper");
    const other = await project("Other paper");
    const route = notificationPaths.discord;
    const scope = { mode: "selected", projectIds: [id] };
    const discordSettings = { ...preferences, linkOrigin: "", shareDetails: true, comments: scope, mentions: scope, webhook: discordWebhook };
    for (const url of [webhook, discordWebhook.replace("discord.com", "discord.com.example"), discordWebhook + "?thread_id=1", discordWebhook.replace("https://", "https://user@")]) {
      expect((await web("PUT", route, "reader", { ...discordSettings, webhook: url })).json().code).toBe("DISCORD_WEBHOOK_INVALID");
    }
    expect((await web("PUT", route, "reader", { ...discordSettings, secret })).json().code).toBe("DISCORD_WEBHOOK_INVALID");
    const saved = await web("PUT", route, "reader", discordSettings);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<CommentNotificationSettings>().webhook).toBe(discordWebhook);
    expect(JSON.stringify(db.prepare("SELECT * FROM notification_settings").all())).not.toContain(discordWebhook);
    expect((await web("POST", route + "/test", "reader")).statusCode).toBe(200);
    await save({ comments: { mode: "all", projectIds: [] } });
    discord.mockClear();
    await comment(other, "Feishu only");
    const prefix = "@reader @everyone " + "👍🏽".repeat(32);
    await comment(id, prefix + "hidden text beyond the limit");
    await worker.flush();
    expect(discord).toHaveBeenCalledTimes(1);
    expect(feishu).toHaveBeenCalledTimes(2);
    const [[url, options]] = discord.mock.calls;
    expect(url).toBe(discordWebhook + "?wait=true");
    expect(options?.redirect).toBe("error");
    expect(JSON.parse(String(options?.body))).toEqual({
      allowed_mentions: { parse: [] }, flags: 4,
      content: "You were mentioned in a TexLite comment.\nProject: New paper\nFrom: author\nPreview: " + prefix + "…"
    });
    await web("DELETE", route, "reader");
    discord.mockClear();
    feishu.mockClear();
    await comment(id, "Feishu only after Discord disconnect");
    await worker.flush();
    expect(discord).not.toHaveBeenCalled();
    expect(feishu).toHaveBeenCalledTimes(1);
    expect((await web("GET", endpoint, "reader")).json()).toMatchObject({ configured: true });
  });

  it("keeps existing Feishu messages minimal until detail sharing is confirmed", async () => {
    const id = await project("Private paper");
    const comments = { mode: "all", projectIds: [] };
    await save({ shareDetails: false, comments });
    await comment(id, "No preview yet");
    await worker.flush();
    expect(requestText()[0]).not.toMatch(/Private paper|No preview yet/);
    expect((await web("PUT", endpoint, "reader", { ...preferences, shareDetails: true, comments })).statusCode).toBe(200);
    await comment(id, 'Preview with <at user_id="all">');
    await worker.flush();
    expect(requestText()[1]).toContain('Project: Private paper\nFrom: author\nPreview: Preview with ＜at user_id="all"＞');
  });

  it("preserves encrypted Feishu settings and drops legacy delivery tables when opening a v44 database", async () => {
    await save({ shareDetails: false, comments: { mode: "all", projectIds: [] } });
    db.exec(`
      CREATE TABLE feishu_notification_settings AS
        SELECT user_id, connection, preferences, 'zh' AS locale, signs_requests, NULL AS last_sent_at, NULL AS last_error FROM notification_settings;
      CREATE TABLE feishu_notification_jobs (
        user_id TEXT NOT NULL, event_key TEXT NOT NULL, project_id TEXT NOT NULL, comment_id TEXT NOT NULL,
        reply_id TEXT, mention_id TEXT, kind TEXT NOT NULL, attempts INTEGER NOT NULL, created_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL
      );
      DROP TABLE notification_settings;
      DELETE FROM texlite_schema_migrations WHERE version >= 45;
    `);
    const migrated = openDatabase(config);
    const migratedWorker = new CommentNotifications(config, migrated, feishu);
    try {
      expect(hasJobsTable(migrated)).toBe(false);
      expect(notificationColumns(migrated)).toEqual(["user_id", "channel", "connection", "preferences", "signs_requests", "share_details"]);
      expect(migratedWorker.settings("reader", "feishu")).toMatchObject({ configured: true, webhook, signsRequests: true, shareDetails: false });
      expect(migratedWorker.settings("reader", "discord")).toMatchObject({ configured: false, webhook: null });
    } finally { await migratedWorker.close(); migrated.close(); }
  });

  it("upgrades a v45 database by adding share_details and dropping locale, jobs, and delivery history columns", async () => {
    await save({ shareDetails: false, comments: { mode: "all", projectIds: [] } });
    db.exec(`
      CREATE TABLE legacy_v45_settings AS
        SELECT user_id, channel, connection, preferences, 'zh' AS locale, signs_requests, '2026-01-01' AS last_sent_at, 'FEISHU_CONNECTION_FAILED' AS last_error FROM notification_settings;
      DROP TABLE notification_settings;
      CREATE TABLE notification_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('discord', 'feishu')),
        connection TEXT NOT NULL,
        preferences TEXT NOT NULL,
        locale TEXT NOT NULL,
        signs_requests INTEGER NOT NULL DEFAULT 0,
        last_sent_at TEXT,
        last_error TEXT,
        PRIMARY KEY (user_id, channel)
      ) WITHOUT ROWID;
      CREATE TABLE notification_jobs (
        user_id TEXT NOT NULL, channel TEXT NOT NULL, event_key TEXT NOT NULL,
        PRIMARY KEY (user_id, channel, event_key)
      ) WITHOUT ROWID;
      INSERT INTO notification_settings SELECT * FROM legacy_v45_settings;
      DROP TABLE legacy_v45_settings;
      DELETE FROM texlite_schema_migrations WHERE version >= 46;
    `);
    const upgraded = openDatabase(config);
    const upgradedWorker = new CommentNotifications(config, upgraded, feishu);
    try {
      expect(hasJobsTable(upgraded)).toBe(false);
      expect(notificationColumns(upgraded)).toEqual(["user_id", "channel", "connection", "preferences", "signs_requests", "share_details"]);
      expect(upgradedWorker.settings("reader", "feishu")).toMatchObject({ configured: true, webhook, shareDetails: false });
      const updated = upgradedWorker.save("reader", { ...preferences, shareDetails: true, comments: { mode: "all", projectIds: [] } }, "feishu");
      expect(updated).toMatchObject({ configured: true, webhook, shareDetails: true });
    } finally { await upgradedWorker.close(); upgraded.close(); }
    const reopened = openDatabase(config);
    try {
      expect(hasJobsTable(reopened)).toBe(false);
      expect(notificationColumns(reopened)).toEqual(["user_id", "channel", "connection", "preferences", "signs_requests", "share_details"]);
    } finally { reopened.close(); }
  });
});
