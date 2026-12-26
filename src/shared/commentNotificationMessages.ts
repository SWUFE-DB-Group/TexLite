const enErrors = {
  NOTIFICATION_SETTINGS_CHANGED: "These settings changed elsewhere. Your changes have not been saved.",
  FEISHU_WEBHOOK_INVALID: "Enter a valid Feishu custom bot webhook and, if enabled, its signing secret.",
  FEISHU_LINK_ORIGIN_INVALID: "Enter a site origin such as http://localhost:3009 or https://texlite.example.com, without a path.",
  FEISHU_WEBHOOK_REJECTED: "Feishu rejected the message. Check the webhook and the bot’s security settings.",
  FEISHU_SIGNATURE_REJECTED: "Feishu rejected the signature. Check the signing secret and the server clock.",
  FEISHU_QUEUED_RETRY: "Feishu is rate limiting messages. Try again later.",
  FEISHU_CONNECTION_FAILED: "TexLite could not reach Feishu. Check the server’s network and try again.",
  FEISHU_TEST_RATE_LIMIT: "Wait a few seconds before sending another test message.",
  DISCORD_WEBHOOK_INVALID: "Enter a valid Discord channel webhook URL.",
  DISCORD_WEBHOOK_REJECTED: "Discord rejected the message. Check that the webhook still exists and points to a text channel.",
  DISCORD_QUEUED_RETRY: "Discord is rate limiting messages. Try again later.",
  DISCORD_CONNECTION_FAILED: "TexLite could not reach Discord. Check the server’s network and try again."
};
const zhErrors: Record<keyof typeof enErrors, string> = {
  NOTIFICATION_SETTINGS_CHANGED: "其他页面已更新通知设置，当前修改尚未保存。",
  FEISHU_WEBHOOK_INVALID: "请输入有效的飞书自定义机器人 Webhook，并在启用签名校验时填入密钥。",
  FEISHU_LINK_ORIGIN_INVALID: "请输入站点地址，如 http://localhost:3009 或 https://texlite.example.com，不要带路径。",
  FEISHU_WEBHOOK_REJECTED: "飞书拒绝了消息。请检查 Webhook 和机器人的安全设置。",
  FEISHU_SIGNATURE_REJECTED: "飞书拒绝了签名。请检查签名密钥和服务器时间。",
  FEISHU_QUEUED_RETRY: "飞书限制了发送频率，请稍后重试。",
  FEISHU_CONNECTION_FAILED: "TexLite 无法连接飞书，请检查服务器网络后重试。",
  FEISHU_TEST_RATE_LIMIT: "请等待几秒再发送测试消息。",
  DISCORD_WEBHOOK_INVALID: "请输入有效的 Discord 频道 Webhook 地址。",
  DISCORD_WEBHOOK_REJECTED: "Discord 拒绝了消息。请检查 Webhook 是否仍然有效，以及它是否指向文字频道。",
  DISCORD_QUEUED_RETRY: "Discord 限制了发送频率，请稍后重试。",
  DISCORD_CONNECTION_FAILED: "TexLite 无法连接 Discord，请检查服务器网络后重试。"
};
const zhHantErrors: Record<keyof typeof enErrors, string> = {
  NOTIFICATION_SETTINGS_CHANGED: "其他頁面已更新通知設定，目前的變更尚未儲存。",
  FEISHU_WEBHOOK_INVALID: "請輸入有效的飛書自訂機器人 Webhook；若已啟用簽章驗證，也請輸入金鑰。",
  FEISHU_LINK_ORIGIN_INVALID: "請輸入網站位址，例如 http://localhost:3009 或 https://texlite.example.com，不含路徑。",
  FEISHU_WEBHOOK_REJECTED: "飛書拒絕了訊息。請檢查 Webhook 和機器人的安全性設定。",
  FEISHU_SIGNATURE_REJECTED: "飛書拒絕了簽章。請檢查簽章金鑰與伺服器時間。",
  FEISHU_QUEUED_RETRY: "飛書限制了傳送頻率，請稍後再試。",
  FEISHU_CONNECTION_FAILED: "TexLite 無法連線至飛書，請檢查伺服器的網路後再試。",
  FEISHU_TEST_RATE_LIMIT: "請等幾秒再傳送測試訊息。",
  DISCORD_WEBHOOK_INVALID: "請輸入有效的 Discord 頻道 Webhook 位址。",
  DISCORD_WEBHOOK_REJECTED: "Discord 拒絕了訊息。請確認 Webhook 仍有效，且指向文字頻道。",
  DISCORD_QUEUED_RETRY: "Discord 限制了傳送頻率，請稍後再試。",
  DISCORD_CONNECTION_FAILED: "TexLite 無法連線至 Discord，請檢查伺服器的網路後再試。"
};
const en = {
  reloadSettings: "Discard edits and load latest settings",
  search: "Search projects",
  bulkScope: "Bulk actions apply to all active projects.",
  overrideUsage: "Custom rules in use {{used}} / {{limit}}. Reset a project to the default to free a slot.",
  noMatches: "No matching projects.",
  title: "Notification", description: "Send TexLite mentions and comments to Discord or Feishu.",
  reconnect: "The saved connection could not be read. Re-enter the webhook URL and, if signing is enabled, the signing secret.",
  discordTab: "Discord", feishuTab: "Feishu", guide: "Setup guide", webhook: "Webhook URL", manageWebhook: "View or edit webhook", savedSecret: "Saved · leave blank to keep it",
  signing: "Use signature verification", secret: "Signing secret",
  activeProjects: "Active projects", resetDefault: "Reset to default", muteAll: "Mute all",
  off: "Off", levelMentions: "Only @mentions me", levelComments: "All comments",
  replies: "Include replies", noProjects: "No active projects available.",
  test: "Send test message", tested: "Test sent",
  disconnected: "Not connected", connected: "Webhook saved",
  disconnect: "Remove connection", disconnectConfirm: "Remove the saved webhook and stop sending notifications to this destination?"
};
const zh: Record<keyof typeof en, string> = {
  reloadSettings: "放弃修改并加载最新设置",
  search: "搜索项目",
  bulkScope: "批量操作适用于所有活跃项目。",
  overrideUsage: "已使用 {{used}} / {{limit}} 条自定义规则。将项目恢复为默认设置可释放名额。",
  noMatches: "没有匹配的项目。",
  title: "通知", description: "将 TexLite 的提及和批注通知发送到 Discord 或飞书。",
  reconnect: "无法读取已保存的连接。请重新填写 Webhook 地址。如已启用签名校验，请同时填写密钥。",
  discordTab: "Discord", feishuTab: "飞书", guide: "配置指南", webhook: "Webhook 地址", manageWebhook: "查看或修改 Webhook", savedSecret: "已保存 · 留空则保留",
  signing: "使用签名校验", secret: "签名密钥",
  activeProjects: "活跃项目", resetDefault: "恢复默认", muteAll: "全部静音",
  off: "关闭", levelMentions: "仅 @我", levelComments: "全部新批注",
  replies: "包括回复", noProjects: "没有可选的活跃项目。",
  test: "发送测试消息", tested: "测试消息已发送",
  disconnected: "未连接", connected: "Webhook 已保存",
  disconnect: "移除连接", disconnectConfirm: "删除已保存的 Webhook，并停止向该频道或群发送通知？"
};
const zhHant: Record<keyof typeof en, string> = {
  reloadSettings: "捨棄變更並載入最新設定",
  search: "搜尋專案",
  bulkScope: "批次操作適用於所有使用中的專案。",
  overrideUsage: "已使用 {{used}} / {{limit}} 條自訂規則。將專案還原為預設設定可釋出名額。",
  noMatches: "沒有符合的專案。",
  title: "通知", description: "將 TexLite 的提及與批註通知傳送到 Discord 或飛書。",
  reconnect: "無法讀取已儲存的連線。請重新填寫 Webhook 位址。若已啟用簽章驗證，請一併填寫金鑰。",
  discordTab: "Discord", feishuTab: "飛書", guide: "設定指南", webhook: "Webhook 位址", manageWebhook: "檢視或修改 Webhook", savedSecret: "已儲存 · 留空可保留",
  signing: "使用簽章驗證", secret: "簽章金鑰",
  activeProjects: "進行中的專案", resetDefault: "恢復預設", muteAll: "全部靜音",
  off: "關閉", levelMentions: "僅 @我", levelComments: "全部新批註",
  replies: "包含回覆", noProjects: "沒有可選的進行中專案。",
  test: "傳送測試訊息", tested: "已傳送測試訊息",
  disconnected: "未連線", connected: "已儲存 Webhook",
  disconnect: "移除連線", disconnectConfirm: "刪除已儲存的 Webhook，並停止向此頻道或群組傳送通知？"
};
export const notificationErrors = { en: enErrors, zh: zhErrors, "zh-Hant": zhHantErrors };
export const notificationUi = { en, zh, "zh-Hant": zhHant };
