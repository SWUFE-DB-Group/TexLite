import type { ProjectIconColor } from "./projectIcons.js";

export const notificationOverrideLimit = 250;
export const notificationTestCooldownMs = 5000;
export const feishuNotificationsPath = "/api/me/feishu-notifications";
export const feishuWebhookGuide = "https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot";
export const notificationChannels = ["discord", "feishu"] as const;
export type NotificationChannel = typeof notificationChannels[number];
export const notificationPaths = { discord: "/api/me/discord-notifications", feishu: feishuNotificationsPath } as const;
export const discordWebhookGuide = "https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks";

export const notificationLevels = ["off", "mentions", "comments"] as const;
export type NotificationLevel = typeof notificationLevels[number];

export interface NotificationPreferences {
  defaultLevel: NotificationLevel;
  projectLevels: Record<string, NotificationLevel>;
  includeReplies: boolean;
  linkOrigin: string;
}

export function isNotificationLevel(value: unknown): value is NotificationLevel {
  return value === "off" || value === "mentions" || value === "comments";
}

export function defaultNotificationPreferences(): NotificationPreferences {
  return { defaultLevel: "mentions", projectLevels: {}, includeReplies: false, linkOrigin: "" };
}

export function hasCommentNotifications(preferences: Pick<NotificationPreferences, "defaultLevel" | "projectLevels">): boolean {
  return preferences.defaultLevel === "comments" || Object.values(preferences.projectLevels).includes("comments");
}

export function effectiveNotificationLevel(preferences: Pick<NotificationPreferences, "defaultLevel" | "projectLevels">, projectId: string): NotificationLevel {
  return Object.hasOwn(preferences.projectLevels, projectId) ? preferences.projectLevels[projectId] : preferences.defaultLevel;
}

export function normalizeNotificationPreferences(preferences: NotificationPreferences): NotificationPreferences {
  const defaultLevel: NotificationLevel = isNotificationLevel(preferences.defaultLevel) ? preferences.defaultLevel : "mentions";
  const entries = Object.entries(preferences.projectLevels ?? {})
    .filter(([projectId, level]) => projectId && isNotificationLevel(level) && level !== defaultLevel)
    .sort(([a], [b]) => a.localeCompare(b));
  const projectLevels = Object.fromEntries(entries) as Record<string, NotificationLevel>;
  return {
    defaultLevel,
    projectLevels,
    includeReplies: hasCommentNotifications({ defaultLevel, projectLevels }) && Boolean(preferences.includeReplies),
    linkOrigin: typeof preferences.linkOrigin === "string" ? preferences.linkOrigin : ""
  };
}

/** Upgrade stored legacy `{ mentions, comments }` scope preferences into per-project levels. */
export function parseStoredNotificationPreferences(raw: unknown): NotificationPreferences {
  const data = raw as Partial<NotificationPreferences> & {
    mentions?: { mode?: unknown; projectIds?: unknown };
    comments?: { mode?: unknown; projectIds?: unknown };
  } | null;
  if (!data || typeof data !== "object") return defaultNotificationPreferences();
  if (isNotificationLevel(data.defaultLevel)) {
    const projectLevels = data.projectLevels && typeof data.projectLevels === "object" && !Array.isArray(data.projectLevels)
      ? data.projectLevels : {};
    return normalizeNotificationPreferences({
      defaultLevel: data.defaultLevel,
      projectLevels,
      includeReplies: Boolean(data.includeReplies),
      linkOrigin: typeof data.linkOrigin === "string" ? data.linkOrigin : ""
    });
  }
  const mentions = data.mentions;
  const comments = data.comments;
  const defaultLevel: NotificationLevel = comments?.mode === "all" ? "comments" : mentions?.mode === "all" ? "mentions" : "off";
  const levels = new Map<string, NotificationLevel>();
  // A mention subscription cannot narrow an existing all-comments subscription.
  if (defaultLevel !== "comments" && mentions?.mode === "selected" && Array.isArray(mentions.projectIds)) {
    for (const id of mentions.projectIds) if (typeof id === "string" && id) levels.set(id, "mentions");
  }
  if (comments?.mode === "selected" && Array.isArray(comments.projectIds)) {
    for (const id of comments.projectIds) if (typeof id === "string" && id) levels.set(id, "comments");
  }
  return normalizeNotificationPreferences({
    defaultLevel,
    projectLevels: Object.fromEntries(levels),
    includeReplies: Boolean(data.includeReplies),
    linkOrigin: typeof data.linkOrigin === "string" ? data.linkOrigin : ""
  });
}

export function sameNotificationPreferences(left: NotificationPreferences, right: NotificationPreferences): boolean {
  const a = normalizeNotificationPreferences(left);
  const b = normalizeNotificationPreferences(right);
  const aEntries = Object.entries(a.projectLevels);
  const bEntries = Object.entries(b.projectLevels);
  if (a.defaultLevel !== b.defaultLevel || a.includeReplies !== b.includeReplies || a.linkOrigin !== b.linkOrigin || aEntries.length !== bEntries.length) {
    return false;
  }
  return aEntries.every(([id, level]) => Object.hasOwn(b.projectLevels, id) && b.projectLevels[id] === level);
}

export type NotificationDeliveryError =
  | "FEISHU_WEBHOOK_REJECTED"
  | "FEISHU_SIGNATURE_REJECTED"
  | "FEISHU_QUEUED_RETRY"
  | "FEISHU_CONNECTION_FAILED"
  | "DISCORD_WEBHOOK_REJECTED"
  | "DISCORD_QUEUED_RETRY"
  | "DISCORD_CONNECTION_FAILED";

export interface NotificationProjectChoice {
  id: string;
  name: string;
  icon: string | null;
  iconColor: ProjectIconColor;
}

export interface CommentNotificationSettings {
  revision?: string;
  configured: boolean;
  webhook: string | null;
  signsRequests: boolean;
  shareDetails: boolean;
  preferences: NotificationPreferences;
  projects: NotificationProjectChoice[];
}
