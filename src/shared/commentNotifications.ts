import type { ProjectIconColor } from "./projectIcons.js";

export const feishuNotificationsPath = "/api/me/feishu-notifications";
export const feishuWebhookGuide = "https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot";
export const notificationChannels = ["discord", "feishu"] as const;
export type NotificationChannel = typeof notificationChannels[number];
export const notificationPaths = { discord: "/api/me/discord-notifications", feishu: feishuNotificationsPath } as const;
export const discordWebhookGuide = "https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks";

export interface NotificationScope {
  mode: "off" | "all" | "selected";
  projectIds: string[];
}

export interface NotificationPreferences {
  mentions: NotificationScope;
  comments: NotificationScope;
  includeReplies: boolean;
  linkOrigin: string;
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
  configured: boolean;
  webhook: string | null;
  signsRequests: boolean;
  shareDetails: boolean;
  preferences: NotificationPreferences;
  projects: NotificationProjectChoice[];
}
