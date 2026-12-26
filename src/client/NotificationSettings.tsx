import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { BellOff, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, LoaderCircle, RotateCcw, Send, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { discordWebhookGuide, effectiveNotificationLevel, feishuWebhookGuide, hasCommentNotifications, normalizeNotificationPreferences,
  notificationOverrideLimit, notificationTestCooldownMs, notificationChannels, notificationPaths, sameNotificationPreferences,
  type NotificationChannel, type CommentNotificationSettings, type NotificationLevel, type NotificationPreferences } from "../shared/commentNotifications";
import { api, ApiError } from "./api";
import { errorMessage } from "./errors";
import { InlineDeleteConfirmation } from "./InlineDeleteConfirmation";
import { NotificationChannelIcon } from "./NotificationChannelIcon";
import { ProjectIconAvatar } from "./projectIcons";
import { SaveButton } from "./SaveButton";
import { useSuccessNotice } from "./SuccessNotice";
import "./notificationDialog.css";

function useChannelPanel(channel: NotificationChannel) {
  const { t } = useTranslation();
  const formId = useId();
  const [settings, setSettings] = useState<CommentNotificationSettings | null>(null);
  const [draft, setDraft] = useState<NotificationPreferences | null>(null);
  const [webhook, setWebhook] = useState("");
  const [secret, setSecret] = useState("");
  const [useSignature, setUseSignature] = useState(false);
  const [webhookOpen, setWebhookOpen] = useState(false);
  const [operation, setOperation] = useState<"save" | "test" | "remove" | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [search, setSearch] = useState("");
  const [cooldownUntil, setCooldownUntil] = useState(0);
  useEffect(() => {
    if (!cooldownUntil) return;
    const timer = window.setTimeout(() => setCooldownUntil(0), Math.max(0, cooldownUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [cooldownUntil]);
  const [reloading, setReloading] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const webhookInput = useRef<HTMLInputElement>(null);
  const focusAfterRemoval = useRef(false);
  const removeButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const feedback = useSuccessNotice();
  const busy = operation !== null || reloading;
  const endpoint = notificationPaths[channel];
  const isFeishu = channel === "feishu";

  const setFromServer = (value: CommentNotificationSettings) => {
    setReloading(false);
    setConflict(false);
    setError("");
    setSettings(value);
    setDraft(value.preferences);
    setUseSignature(value.signsRequests);
    setWebhook(value.webhook ?? "");
    setSecret("");
    setWebhookOpen(false);
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<CommentNotificationSettings>(endpoint, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setFromServer(value);
    }, reason => { if (!controller.signal.aborted) { setReloading(false); setError(errorMessage(reason)); } });
    return () => controller.abort();
  }, [endpoint, loadAttempt]);

  useLayoutEffect(() => {
    if (!focusAfterRemoval.current || busy) return;
    focusAfterRemoval.current = false;
    if (document.activeElement === document.body) webhookInput.current?.focus();
  }, [busy, settings]);

  const savedWebhook = settings?.webhook ?? "";
  const address = webhook.trim();
  const webhookChanged = address !== savedWebhook;
  const signingSecret = useSignature ? secret.trim() : "";
  const connected = Boolean(settings?.configured && savedWebhook);
  const needsReconnect = settings?.configured && !savedWebhook;
  const connectionChanged = webhookChanged || Boolean(signingSecret) || useSignature !== settings?.signsRequests;
  const canTest = connected && !connectionChanged && !conflict && !cooldownUntil;
  const browserOrigin = typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin) ? window.location.origin : "";
  const nextPreferences = draft ? normalizeNotificationPreferences(draft) : null;
  const dirty = Boolean(nextPreferences && settings && (!settings.configured || !settings.shareDetails || (browserOrigin && !settings.preferences.linkOrigin) || connectionChanged || !sameNotificationPreferences(nextPreferences, settings.preferences)));
  const needSecret = useSignature && (!settings?.signsRequests || webhookChanged || needsReconnect);
  const canSave = Boolean(!conflict && settings && nextPreferences && dirty && address && (!needSecret || signingSecret));
  const cancelRemove = () => {
    if (pending.current) return;
    setRemoveOpen(false);
    setError("");
    requestAnimationFrame(() => removeButton.current?.focus({ preventScroll: true }));
  };
  const run = async (kind: NonNullable<typeof operation>) => {
    if (pending.current || conflict || (kind === "save" && !canSave) || (kind === "test" && !canTest) || (kind === "remove" && !settings?.configured)) return;
    pending.current = true;
    setOperation(kind);
    setError("");
    feedback.clear();
    try {
      if (kind === "test") setCooldownUntil(Date.now() + notificationTestCooldownMs);
      const guard = settings?.revision ? { headers: { "If-Match": '"' + settings.revision + '"' } } : {};
      const result = await api<CommentNotificationSettings>(endpoint + (kind === "test" ? "/test" : ""), kind === "save" ? {
        ...guard, method: "PUT", body: JSON.stringify({
          defaultLevel: nextPreferences!.defaultLevel, projectLevels: nextPreferences!.projectLevels,
          includeReplies: nextPreferences!.includeReplies, shareDetails: true,
          ...(browserOrigin ? { linkOrigin: browserOrigin } : {}),
          ...(webhookChanged || !settings?.configured ? { webhook: address } : {}),
          ...(!useSignature && settings?.signsRequests ? { secret: null } : signingSecret ? { secret: signingSecret } : {})
        })
      } : { ...guard, method: kind === "test" ? "POST" : "DELETE" });
      if (kind === "remove") focusAfterRemoval.current = true;
      if (kind !== "test") setFromServer(result);
      setRemoveOpen(false);
      feedback.show(kind);
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "NOTIFICATION_SETTINGS_CHANGED") {
        setConflict(true);
        setRemoveOpen(false);
      }
      const invalidConnection = reason instanceof ApiError &&
        (reason.code === "FEISHU_WEBHOOK_INVALID" || reason.code === "DISCORD_WEBHOOK_INVALID");
      if (invalidConnection && reason.status === 409 && !webhookChanged) {
        // The saved connection became unavailable after the panel loaded. Keep the draft rules.
        setSettings(value => value && { ...value, webhook: null });
        setWebhook("");
      } else {
        if (invalidConnection || (kind === "save" && connectionChanged)) setWebhookOpen(true);
        setError(errorMessage(reason));
      }
    }
    finally { pending.current = false; setOperation(null); }
  };
  const onSave = (event: FormEvent) => { event.preventDefault(); void run("save"); };

  const overrideCount = draft && settings
    ? settings.projects.filter(project => Object.hasOwn(draft.projectLevels, project.id) && draft.projectLevels[project.id] !== draft.defaultLevel).length
    : 0;
  const projects = settings?.projects ?? [];
  const searchable = projects.length > 8;
  const query = searchable ? search.trim().toLowerCase() : "";
  const visibleProjects = query ? projects.filter(project => project.name.toLowerCase().includes(query)) : projects;
  const showReplies = draft && hasCommentNotifications(draft);
  const allMuted = draft?.defaultLevel === "off" && overrideCount === 0;
  const allDefault = draft?.defaultLevel === "mentions" && overrideCount === 0;

  const saveButton = settings && <SaveButton className="dialog-action-button primary" type="submit" form={formId} saving={operation === "save"}
    disabled={busy || removeOpen || !canSave}
    feedback={feedback.message === "save" && !dirty ? t("editor.saved") : ""}>{t("common.save")}</SaveButton>;
  const content = <div onKeyDown={event => {
    if (event.key === "Escape" && removeOpen && !event.defaultPrevented) { event.preventDefault(); cancelRemove(); }
  }}>
    {!settings && !error && <p role="status">{t("common.loading")}</p>}
    {error && !removeOpen && <p className="error dialog-error" role="alert">{error}</p>}
    {conflict && <button type="button" className="dialog-action-button" disabled={reloading} aria-busy={reloading} onClick={() => {
      setReloading(true);
      setLoadAttempt(value => value + 1);
    }}>{t("notification.reloadSettings")}</button>}
    {!settings && error && <button type="button" className="dialog-action-button"
      onClick={() => { setError(""); setLoadAttempt(value => value + 1); }}>{t("common.retry")}</button>}
    {settings && draft && <form onChange={feedback.clear} className="notification-settings" id={formId} noValidate onSubmit={onSave}>
      <div className="notification-status">
        <strong data-configured={connected}>
          <NotificationChannelIcon channel={channel} size={16} />
          {t(connected ? "notification.connected" : "notification.disconnected")}
        </strong>
        <a href={isFeishu ? feishuWebhookGuide : discordWebhookGuide} target="_blank" rel="noreferrer">{t("notification.guide")}<ExternalLink size={13} aria-hidden /></a>
      </div>
      <div className="notification-webhook-section">
        {needsReconnect && <p className="error" role="alert">{t("notification.reconnect")}</p>}
        {connected && <button type="button" className="notification-disclosure" aria-expanded={webhookOpen}
          aria-controls={formId + "-webhook"} disabled={busy || removeOpen} onClick={() => setWebhookOpen(open => !open)}>
          {webhookOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          {t("notification.manageWebhook")}
        </button>}
        <div id={formId + "-webhook"} className="notification-connection" hidden={connected && !webhookOpen}>
          <fieldset className="notification-connection-fields" disabled={busy || removeOpen}>
            <label className="form-field">{t("notification.webhook")}
              <input ref={webhookInput} type="url" autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" value={webhook} maxLength={220}
                placeholder={isFeishu ? "https://open.feishu.cn/open-apis/bot/v2/hook/…" : "https://discord.com/api/webhooks/…"}
                onChange={event => setWebhook(event.target.value)} />
            </label>
            {isFeishu && <label className="notification-checkbox"><input type="checkbox" checked={useSignature} onChange={event => {
              setUseSignature(event.target.checked);
              if (!event.target.checked) setSecret("");
            }} />{t("notification.signing")}</label>}
            {isFeishu && useSignature && <label className="form-field">{t("notification.secret")}
              <input type="password" autoComplete="new-password" value={secret} maxLength={256}
                placeholder={!needSecret ? t("notification.savedSecret") : undefined} onChange={event => setSecret(event.target.value)} />
            </label>}
          </fieldset>
          {settings.configured && <>
            <div className="notification-actions">
              <button type="button" className="dialog-action-button notification-test-button"
                aria-busy={operation === "test"} data-tested={feedback.message === "test" ? "true" : undefined}
                disabled={busy || removeOpen || !canTest} onClick={() => void run("test")}>
                {operation === "test" ? <LoaderCircle size={14} aria-hidden className="spin" />
                  : feedback.message === "test" ? <CheckCircle2 size={14} aria-hidden className="save-button-confirmation" />
                    : <Send size={14} aria-hidden />}
                <span role="status">{t(feedback.message === "test" ? "notification.tested" : "notification.test")}</span>
              </button>
              <button ref={removeButton} className="notification-remove danger-text" type="button" disabled={busy || removeOpen || conflict}
                onClick={() => { setError(""); setRemoveOpen(true); }}><Trash2 size={14} aria-hidden />{t("notification.disconnect")}</button>
            </div>
            {removeOpen && <InlineDeleteConfirmation description={t("notification.disconnectConfirm")} error={error} pending={operation === "remove"}
              busy={busy} onCancel={cancelRemove} onConfirm={() => void run("remove")} />}
          </>}
        </div>
      </div>
      <fieldset className="notification-rules" disabled={busy || removeOpen}>
        <div className="notification-rules-header" data-empty={settings.projects.length === 0 ? "true" : undefined}>
          <div className="notification-rules-title">
            <span className="notification-scope-title">{t("notification.activeProjects")}</span>
            {showReplies && <label className="notification-checkbox notification-replies">
              <input type="checkbox" checked={draft.includeReplies}
                onChange={event => setDraft({ ...draft, includeReplies: event.target.checked })} />
              {t("notification.replies")}
            </label>}
          </div>
          <div className="notification-bulk-actions">
            <button type="button" className="notification-bulk-button notification-reset-default" disabled={busy || removeOpen || allDefault}
              onClick={() => { feedback.clear(); setDraft({ ...draft, defaultLevel: "mentions", projectLevels: {}, includeReplies: false }); }}>
              <RotateCcw size={13} aria-hidden />{t("notification.resetDefault")}
            </button>
            <button type="button" className="notification-bulk-button notification-mute-all" disabled={busy || removeOpen || allMuted}
              onClick={() => { feedback.clear(); setDraft({ ...draft, defaultLevel: "off", projectLevels: {}, includeReplies: false }); }}>
              <BellOff size={13} aria-hidden />{t("notification.muteAll")}
            </button>
          </div>
        </div>
        {searchable && <label className="form-field">
          <input type="search" aria-label={t("notification.search")} placeholder={t("notification.search")}
            value={search} onChange={event => setSearch(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
        </label>}
        {query && <small>{t("notification.bulkScope")}</small>}
        {overrideCount >= notificationOverrideLimit * 0.9 && <small role="status">
          {t("notification.overrideUsage", { used: overrideCount, limit: notificationOverrideLimit })}
        </small>}
        {visibleProjects.length ? <div className="notification-project-list">
          {visibleProjects.map(project => {
            const level = effectiveNotificationLevel(draft, project.id);
            const hasOverride = Object.hasOwn(draft.projectLevels, project.id) && draft.projectLevels[project.id] !== draft.defaultLevel;
            const atLimit = !hasOverride && overrideCount >= notificationOverrideLimit;
            const rowId = `${formId}-project-${project.id}`;
            return <div key={project.id} className="notification-project-row">
              <label htmlFor={rowId} className="notification-project-label">
                <ProjectIconAvatar projectName={project.name} icon={project.icon} color={project.iconColor} className="notification-project-icon" />
                <span className="notification-project-name" title={project.name}>{project.name}</span>
              </label>
              <select id={rowId} className="notification-level-select" data-level={level} value={level}
                onChange={event => {
                  const next = event.target.value as NotificationLevel;
                  const projectLevels = { ...draft.projectLevels };
                  if (next === draft.defaultLevel) delete projectLevels[project.id];
                  else projectLevels[project.id] = next;
                  setDraft({ ...draft, projectLevels });
                }}>
                <option value="off" disabled={atLimit && draft.defaultLevel !== "off"}>{t("notification.off")}</option>
                <option value="mentions" disabled={atLimit && draft.defaultLevel !== "mentions"}>{t("notification.levelMentions")}</option>
                <option value="comments" disabled={atLimit && draft.defaultLevel !== "comments"}>{t("notification.levelComments")}</option>
              </select>
            </div>;
          })}
        </div> : <small className="notification-empty-projects">{t(query ? "notification.noMatches" : "notification.noProjects")}</small>}
      </fieldset>
    </form>}
  </div>;
  return { content, busy, pending, saveButton, configured: connected };
}

export function NotificationSettings() {
  const { t } = useTranslation();
  const id = useId();
  const [channel, setChannel] = useState<NotificationChannel>("feishu");
  const tabs = useRef<HTMLDivElement>(null);
  const feishu = useChannelPanel("feishu");
  const discord = useChannelPanel("discord");
  const panels = { feishu, discord };
  const panel = panels[channel];
  const selectChannel = (next: NotificationChannel) => {
    if (panel.pending.current) return;
    setChannel(next);
  };
  return <>
    <div ref={tabs} role="tablist" aria-label={t("notification.title")} className="share-scope-tabs notification-tabs"
      onKeyDown={event => {
        if (panel.busy || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? "discord" : event.key === "End" ? "feishu" : channel === "feishu" ? "discord" : "feishu";
        selectChannel(next);
        tabs.current?.querySelector<HTMLButtonElement>(`[data-channel="${next}"]`)?.focus();
      }}>
      {notificationChannels.map(value => <button type="button" key={value} role="tab" id={id + "-" + value + "-tab"}
        aria-selected={channel === value} aria-controls={id + "-" + value} tabIndex={channel === value ? 0 : -1} data-channel={value}
        disabled={panel.busy && value !== channel} onClick={() => selectChannel(value)}>
        {t(value === "feishu" ? "notification.feishuTab" : "notification.discordTab")}
        {panels[value].configured && <CheckCircle2 size={13} className="notification-tab-connected" aria-hidden />}
      </button>)}
    </div>
    {notificationChannels.map(value => <div key={value} id={id + "-" + value} role="tabpanel" className="notification-panel"
      aria-labelledby={id + "-" + value + "-tab"} hidden={value !== channel}>{panels[value].content}</div>)}
    {panel.saveButton && <div className="integration-actions">{panel.saveButton}</div>}
  </>;
}
