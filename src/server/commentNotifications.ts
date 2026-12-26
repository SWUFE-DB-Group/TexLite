import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withBasePath } from "../shared/basePath.js";
import { defaultNotificationPreferences, effectiveNotificationLevel, hasCommentNotifications, isNotificationLevel, normalizeNotificationPreferences,
  notificationOverrideLimit, notificationTestCooldownMs, parseStoredNotificationPreferences, type NotificationChannel, type NotificationDeliveryError, type CommentNotificationSettings,
  type NotificationLevel, type NotificationPreferences, type NotificationProjectChoice } from "../shared/commentNotifications.js";
import type { CreatedCommentMention } from "./commentMentions.js";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { httpError } from "./http.js";

interface Connection { webhook: string; secret: string | null }
interface SettingsRow {
  connection: string;
  signs_requests: number;
  share_details: number;
  preferences: string;
}
// The encrypted connection changes when a signing secret changes, even if the URL does not.
function revision(row: SettingsRow | undefined) {
  return createHash("sha256").update(JSON.stringify(row ?? null)).digest("hex");
}

interface RecipientRow extends SettingsRow {
  user_id: string;
  channel: NotificationChannel;
  project: string;
  author: string | null;
  content: string;
}
export interface CommentNotificationEvent {
  projectId: string;
  commentId: string;
  replyId?: string | null;
  authorId: string;
  mentions: readonly CreatedCommentMention[];
}
type NotificationKind = "mention" | "comment" | "reply";

const projectAccessSql = `
  (p.owner_id = u.id OR EXISTS (
    SELECT 1 FROM project_members member WHERE member.project_id = p.id AND member.user_id = u.id
  ))`;
const activeProjectSql = `
  NOT EXISTS (
    SELECT 1 FROM user_project_archives archive WHERE archive.project_id = p.id AND archive.user_id = u.id
  )`;
const webhookPatterns: Record<NotificationChannel, RegExp> = {
  feishu: /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[a-z\d-]{12,128}$/i,
  discord: /^https:\/\/discord\.com\/api\/(?:v10\/)?webhooks\/\d{16,20}\/[\w-]{30,128}$/
};
const maxInFlight = 64;
const maxPending = 4096;
interface PendingDelivery {
  event: CommentNotificationEvent;
  includeActivity: boolean;
  recipient: Pick<RecipientRow, "user_id" | "channel" | "connection">;
}
const text: Record<NotificationKind | NotificationChannel | "project" | "author" | "unknown" | "excerpt", string> = {
  mention: "You were mentioned in a TexLite comment.",
  comment: "A project you follow has a new TexLite comment.",
  reply: "A project you follow has a new TexLite reply.",
  feishu: "TexLite · Feishu notifications are connected.",
  discord: "TexLite · Discord notifications are connected.",
  project: "Project",
  author: "From",
  unknown: "Unknown author",
  excerpt: "Preview"
};

const segmenter = new Intl.Segmenter();

function plainText(value: string, limit: number, channel: NotificationChannel): string {
  const input = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  let output = "";
  let count = 0;
  for (const { segment } of segmenter.segment(input)) {
    if (count++ === limit || output.length + segment.length > 240) { output += "…"; break; }
    output += segment;
  }
  return channel === "discord"
    ? output.replace(/[\\*`_~|<>\[\]]/g, "\\$&")
    // Do not let user text become a Feishu custom-bot <at> element.
    : output.replace(/[<>]/g, character => character === "<" ? "＜" : "＞");
}

function connectionKey(config: Pick<Config, "dataDir">, channel: NotificationChannel, create: boolean): Buffer {
  const target = path.join(config.dataDir, `${channel}-notification.key`);
  if (create && !fs.existsSync(target)) {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(target, randomBytes(32), { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const key = fs.readFileSync(target);
  if (key.length !== 32) throw new Error("Invalid notification key");
  return key;
}

function seal(config: Pick<Config, "dataDir">, userId: string, channel: NotificationChannel, connection: Connection): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", connectionKey(config, channel, true), iv);
  cipher.setAAD(Buffer.from(userId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(connection), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString("base64url")).join(".");
}

function unseal(config: Pick<Config, "dataDir">, userId: string, channel: NotificationChannel, value: string): Connection {
  const [iv, tag, encrypted] = value.split(".").map(part => Buffer.from(part, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", connectionKey(config, channel, false), iv);
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")) as Connection;
}

function origin(value: unknown): string {
  if (typeof value !== "string" || value.length > 300) throw httpError(400, "REQUEST_INVALID");
  if (!value.trim()) return "";
  try {
    const url = new URL(value.trim());
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      && url.pathname === "/" && !url.search && !url.hash) return url.origin;
  } catch { /* Invalid origins fail below. */ }
  throw httpError(400, "FEISHU_LINK_ORIGIN_INVALID");
}

function parseProjectLevels(value: unknown, accessible: Set<string>): Record<string, NotificationLevel> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpError(400, "REQUEST_INVALID");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > notificationOverrideLimit) throw httpError(400, "REQUEST_INVALID");
  const filtered: [string, NotificationLevel][] = [];
  for (const [projectId, level] of entries) {
    if (projectId.length === 0 || projectId.length > 128 || !isNotificationLevel(level)) throw httpError(400, "REQUEST_INVALID");
    if (accessible.has(projectId)) filtered.push([projectId, level]);
  }
  return Object.fromEntries(filtered);
}

/** Use only the public Feishu custom-bot endpoint, and never forward redirects. */
export async function postFeishuNotification(fetcher: typeof fetch, connection: Connection, message: string, signal?: AbortSignal): Promise<NotificationDeliveryError | null> {
  if (!webhookPatterns.feishu.test(connection.webhook)) return "FEISHU_WEBHOOK_REJECTED";
  const timeout = AbortSignal.timeout(5_000);
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = connection.secret ? { timestamp, sign: createHmac("sha256", `${timestamp}\n${connection.secret}`).digest("base64") } : {};
  try {
    const response = await fetcher(connection.webhook, { method: "POST", redirect: "error",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...signature, msg_type: "text", content: { text: message } }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return "FEISHU_QUEUED_RETRY";
      return response.status >= 500 ? "FEISHU_CONNECTION_FAILED" : "FEISHU_WEBHOOK_REJECTED";
    }
    const body = await response.json() as { code?: number; StatusCode?: number } | null;
    const code = body?.code ?? body?.StatusCode;
    if (code === 0) return null;
    if (code === 19021) return "FEISHU_SIGNATURE_REJECTED";
    if (code === 11232 || code === 99991400) return "FEISHU_QUEUED_RETRY";
    return "FEISHU_WEBHOOK_REJECTED";
  } catch { return "FEISHU_CONNECTION_FAILED"; }
}

async function postDiscordNotification(fetcher: typeof fetch, connection: Connection, message: string, signal: AbortSignal): Promise<NotificationDeliveryError | null> {
  if (!webhookPatterns.discord.test(connection.webhook)) return "DISCORD_WEBHOOK_REJECTED";
  try {
    const response = await fetcher(connection.webhook + "?wait=true", { method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: message, allowed_mentions: { parse: [] }, flags: 4 }), // SUPPRESS_EMBEDS
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) });
    await response.body?.cancel();
    if (response.ok) return null;
    if (response.status === 429) return "DISCORD_QUEUED_RETRY";
    if (response.status < 500) return "DISCORD_WEBHOOK_REJECTED";
  } catch { /* Never expose the webhook URL from fetch errors. */ }
  return "DISCORD_CONNECTION_FAILED";
}

const invalidWebhook = { feishu: "FEISHU_WEBHOOK_INVALID", discord: "DISCORD_WEBHOOK_INVALID" } as const;

export class CommentNotifications {
  private readonly shutdown = new AbortController();
  private readonly tests = new Map<string, number>();
  private readonly pending: PendingDelivery[] = [];
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly config: Pick<Config, "dataDir" | "basePath">, private readonly db: DatabaseConnection,
    private readonly fetcher: typeof fetch = fetch, private readonly warn: () => void = () => {},
    private readonly discordFetcher: typeof fetch = fetch) {}

  private row(userId: string, channel: NotificationChannel): SettingsRow | undefined {
    return this.db.prepare<[string, NotificationChannel], SettingsRow>("SELECT connection, signs_requests, share_details, preferences FROM notification_settings WHERE user_id = ? AND channel = ?")
      .get(userId, channel);
  }

  settings(userId: string, channel: NotificationChannel): CommentNotificationSettings {
    const row = this.row(userId, channel);
    const projects = this.db.prepare<[string], NotificationProjectChoice>(`SELECT p.id, p.name, p.icon, p.icon_color AS iconColor
      FROM projects p JOIN users u ON u.id = ? WHERE ${projectAccessSql} AND ${activeProjectSql} ORDER BY p.name COLLATE NOCASE, p.id`).all(userId);
    const accessible = new Set(projects.map(project => project.id));
    const stored = row ? parseStoredNotificationPreferences(JSON.parse(row.preferences)) : defaultNotificationPreferences();
    const preferences = normalizeNotificationPreferences({
      ...stored,
      projectLevels: Object.fromEntries(Object.entries(stored.projectLevels).filter(([projectId]) => accessible.has(projectId)))
    });
    let webhook: string | null = null;
    if (row) {
      try { webhook = unseal(this.config, userId, channel, row.connection).webhook; }
      catch { webhook = null; }
    }
    return { revision: revision(row), configured: Boolean(row), webhook, signsRequests: Boolean(row?.signs_requests), shareDetails: Boolean(row?.share_details), preferences, projects };
  }

  checkRevision(userId: string, channel: NotificationChannel, expected?: string) {
    if (expected !== undefined && expected !== '"' + revision(this.row(userId, channel)) + '"') {
      throw httpError(409, "NOTIFICATION_SETTINGS_CHANGED");
    }
  }

  save(userId: string, input: unknown, channel: NotificationChannel, defaultOrigin?: string): CommentNotificationSettings {
    const data = input as Partial<NotificationPreferences> & { webhook?: unknown; secret?: unknown; shareDetails?: unknown } | null;
    if (!data || !isNotificationLevel(data.defaultLevel) || typeof data.includeReplies !== "boolean" ||
      (data.shareDetails !== undefined && typeof data.shareDetails !== "boolean")) {
      throw httpError(400, "REQUEST_INVALID");
    }
    const current = this.settings(userId, channel);
    const accessible = new Set(current.projects.map(project => project.id));
    const projectLevels = parseProjectLevels(data.projectLevels, accessible);
    let includeReplies = data.includeReplies;
    const old = this.row(userId, channel);
    // The editor only submits active projects. Keep archived subscriptions private
    // and unchanged while the user still has access to the project.
    if (old) {
      const stored = parseStoredNotificationPreferences(JSON.parse(old.preferences));
      const archived = this.db.prepare<[string], { id: string }>(`SELECT p.id FROM user_project_archives archive
        JOIN users u ON u.id = archive.user_id JOIN projects p ON p.id = archive.project_id
        WHERE u.id = ? AND ${projectAccessSql}`).all(userId);
      // The UI cannot edit the reply setting when only archived projects follow comments.
      if (archived.some(({ id }) => effectiveNotificationLevel(stored, id) === "comments")
        && !hasCommentNotifications({ defaultLevel: data.defaultLevel, projectLevels })) {
        includeReplies = stored.includeReplies;
      }
      for (const { id } of archived) {
        const level = effectiveNotificationLevel(stored, id);
        if (level !== data.defaultLevel) projectLevels[id] = level;
      }
    }
    const preferences = normalizeNotificationPreferences({
      defaultLevel: data.defaultLevel,
      projectLevels,
      includeReplies,
      linkOrigin: data.linkOrigin === undefined
        ? (current.preferences.linkOrigin || (defaultOrigin ? origin(defaultOrigin) : ""))
        : origin(data.linkOrigin)
    });
    if ((data.webhook !== undefined && (typeof data.webhook !== "string" || !webhookPatterns[channel].test(data.webhook))) ||
      (data.secret !== undefined && data.secret !== null && (channel !== "feishu" || typeof data.secret !== "string" || !data.secret || data.secret.length > 256 || /[\p{Cc}\p{Cs}]/u.test(data.secret)))) {
      throw httpError(400, invalidWebhook[channel]);
    }
    let prior: Connection | null = null;
    try { if (old) prior = unseal(this.config, userId, channel, old.connection); }
    catch { if (data.webhook === undefined) throw httpError(409, invalidWebhook[channel]); }
    const webhook = (data.webhook as string | undefined) ?? prior?.webhook;
    if (!webhook) throw httpError(400, invalidWebhook[channel]);
    const secret = data.secret === undefined ? (webhook === prior?.webhook ? prior.secret : null) : data.secret as string | null;
    const unchanged = Boolean(old && prior?.webhook === webhook && prior.secret === secret);
    const encrypted = unchanged ? old!.connection : seal(this.config, userId, channel, { webhook, secret });
    this.db.prepare(`INSERT INTO notification_settings (user_id, channel, connection, preferences, signs_requests, share_details)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, channel) DO UPDATE SET connection = excluded.connection, preferences = excluded.preferences,
      signs_requests = excluded.signs_requests, share_details = excluded.share_details`)
      .run(userId, channel, encrypted, JSON.stringify(preferences), secret ? 1 : 0, Number(data.shareDetails ?? current.shareDetails));
    return this.settings(userId, channel);
  }

  remove(userId: string, channel: NotificationChannel): void {
    this.db.prepare("DELETE FROM notification_settings WHERE user_id = ? AND channel = ?").run(userId, channel);
  }

  async test(userId: string, channel: NotificationChannel): Promise<CommentNotificationSettings> {
    const row = this.row(userId, channel);
    if (!row) throw httpError(409, invalidWebhook[channel]);
    const now = Date.now();
    for (const [id, until] of this.tests) if (until <= now) this.tests.delete(id);
    const key = `${userId}:${channel}`;
    if (this.tests.has(key)) throw httpError(429, "FEISHU_TEST_RATE_LIMIT");
    this.tests.set(key, now + notificationTestCooldownMs);
    let connection: Connection;
    try { connection = unseal(this.config, userId, channel, row.connection); }
    catch { throw httpError(409, invalidWebhook[channel]); }
    const error = await this.post(channel, connection, text[channel]);
    if (error) throw httpError(424, error);
    return this.settings(userId, channel);
  }

  notifyComment(event: CommentNotificationEvent): void {
    this.notify(event, true);
  }

  notifyMentions(event: CommentNotificationEvent): void {
    if (event.mentions.length) this.notify(event, false);
  }

  async flush(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  async close(): Promise<void> {
    this.pending.length = 0;
    this.shutdown.abort();
    await this.flush();
  }

  private post(channel: NotificationChannel, connection: Connection, message: string): Promise<NotificationDeliveryError | null> {
    return channel === "discord" ? postDiscordNotification(this.discordFetcher, connection, message, this.shutdown.signal)
      : postFeishuNotification(this.fetcher, connection, message, this.shutdown.signal);
  }

  private notify(event: CommentNotificationEvent, includeActivity: boolean, target?: PendingDelivery["recipient"]): void {
    if (this.shutdown.signal.aborted) return;
    const replyId = event.replyId ?? null;
    const mentionByUser = new Map(event.mentions.map(mention => [mention.userId, mention.id]));
    let recipients: RecipientRow[];
    try {
      recipients = this.db.prepare<(string | null)[], RecipientRow>(`
        SELECT s.user_id, s.channel, s.connection, s.preferences, s.share_details,
          p.name AS project,
          COALESCE(NULLIF(a.display_name, ''), a.username) AS author,
          COALESCE(r.content, c.content) AS content
        FROM notification_settings s
        JOIN users u ON u.id = s.user_id
        JOIN projects p ON p.id = ?
        JOIN comments c ON c.id = ? AND c.project_id = p.id
        LEFT JOIN comment_replies r ON r.id = ? AND r.comment_id = c.id
        LEFT JOIN users a ON a.id = CASE WHEN r.id IS NULL THEN c.author_id ELSE r.author_id END
        WHERE (? IS NULL OR r.id IS NOT NULL)
          AND u.id <> ? AND u.disabled = 0 AND u.must_change_password = 0 AND ${projectAccessSql} AND ${activeProjectSql}
          ${target ? "AND s.user_id = ? AND s.channel = ? AND s.connection = ?" : ""}
      `).all(event.projectId, event.commentId, replyId, replyId, event.authorId,
        ...(target ? [target.user_id, target.channel, target.connection] : []));
    } catch {
      this.warn();
      return;
    }

    for (const row of recipients) {
      if (this.shutdown.signal.aborted) break;
      const mentionId = mentionByUser.get(row.user_id);
      if (!includeActivity && !mentionId) continue;
      let preferences: NotificationPreferences;
      try { preferences = parseStoredNotificationPreferences(JSON.parse(row.preferences)); }
      catch { continue; }
      const level = effectiveNotificationLevel(preferences, event.projectId);
      if (level === "off") continue;
      let kind: NotificationKind | null = null;
      let targetMentionId: string | undefined;
      if (mentionId) {
        kind = "mention";
        targetMentionId = mentionId;
      } else if (includeActivity && level === "comments" && (!replyId || preferences.includeReplies)) {
        kind = replyId ? "reply" : "comment";
      }
      if (!kind) continue;
      if (this.inFlight.size >= maxInFlight) {
        if (this.pending.length >= maxPending) { this.warn(); break; }
        // Keep IDs and the sealed destination only. Recheck membership, subscription,
        // comment existence and the destination when a delivery slot opens.
        const { user_id, channel, connection } = row;
        this.pending.push({ event, includeActivity, recipient: { user_id, channel, connection } });
        continue;
      }

      let connection: Connection;
      try { connection = unseal(this.config, row.user_id, row.channel, row.connection); }
      catch { continue; }
      let message = text[kind];
      if (row.share_details) message += "\n" + [
        `${text.project}: ${plainText(row.project, 120, row.channel)}`,
        `${text.author}: ${plainText(row.author ?? text.unknown, 80, row.channel)}`,
        `${text.excerpt}: ${plainText(row.content, 50, row.channel)}`
      ].join("\n");
      if (preferences.linkOrigin) {
        try {
          const destination = new URL(withBasePath(this.config.basePath, "/project/" + encodeURIComponent(event.projectId)), preferences.linkOrigin);
          if (targetMentionId) destination.searchParams.set("mention", targetMentionId);
          message += "\n" + destination.href;
        } catch { /* Ignore malformed stored origins. */ }
      }
      this.dispatch(row.channel, connection, message);
    }
  }

  private dispatch(channel: NotificationChannel, connection: Connection, message: string): void {
    const task = this.post(channel, connection, message).then(() => undefined, () => { this.warn(); })
      .finally(() => {
        this.inFlight.delete(task);
        while (this.pending.length && this.inFlight.size < maxInFlight) {
          const next = this.pending.shift()!;
          this.notify(next.event, next.includeActivity, next.recipient);
        }
      });
    this.inFlight.add(task);
  }
}
