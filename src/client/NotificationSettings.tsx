import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, ExternalLink, LoaderCircle, Send, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { discordWebhookGuide, feishuWebhookGuide, notificationChannels, notificationPaths, type NotificationChannel,
  type CommentNotificationSettings, type NotificationPreferences, type NotificationScope } from "../shared/commentNotifications";
import { api } from "./api";
import { errorMessage } from "./errors";
import { InlineDeleteConfirmation } from "./InlineDeleteConfirmation";
import { NotificationChannelIcon } from "./NotificationChannelIcon";
import { ProjectIconAvatar } from "./projectIcons";
import { SaveButton } from "./SaveButton";
import { useSuccessNotice } from "./SuccessNotice";
import "./notificationDialog.css";

function ScopeField({ label, settings, projects, disabled, onChange, headerAction }: {
  label: string; settings: NotificationScope; projects: CommentNotificationSettings["projects"]; disabled: boolean;
  onChange: (next: NotificationScope) => void; headerAction?: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const selected = projects.filter(project => settings.projectIds.includes(project.id)).length;
  return <fieldset className="notification-scope" data-mode={settings.mode} aria-labelledby={id} disabled={disabled}>
    <div className="notification-scope-header">
      <span id={id} className="notification-scope-title">{label}</span>
      {headerAction}
    </div>
    <select aria-labelledby={id} value={settings.mode} onChange={event => {
      const mode = event.target.value as NotificationScope["mode"];
      setExpanded(mode === "selected");
      onChange({ ...settings, mode });
    }}>
      <option value="off">{t("notification.off")}</option>
      <option value="all">{t("notification.all")}</option>
      <option value="selected">{t("notification.selected")}</option>
    </select>
    {settings.mode === "selected" && (projects.length ? <>
      <button type="button" className="dialog-action-button notification-project-toggle" aria-expanded={expanded}
        aria-controls={id + "-projects"} onClick={() => setExpanded(!expanded)}>
        {expanded ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
        {t("notification.chooseProjects", { count: selected })}
      </button>
      <div id={id + "-projects"} className="notification-projects" role="group" aria-labelledby={id} hidden={!expanded}>
      {projects.map(project => {
        const checked = settings.projectIds.includes(project.id);
        return <label key={project.id}>
          <input type="checkbox" checked={checked} disabled={!checked && selected >= 250}
            onChange={() => onChange({ ...settings, projectIds: checked ? settings.projectIds.filter(id => id !== project.id) : [...settings.projectIds, project.id] })} />
          <ProjectIconAvatar projectName={project.name} icon={project.icon} color={project.iconColor} className="notification-project-icon" />
          <span className="notification-project-name" title={project.name}>{project.name}</span>
        </label>;
      })}
      </div>
    </> : <small>{t("notification.noProjects")}</small>)}
  </fieldset>;
}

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
  const removeButton = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const feedback = useSuccessNotice();
  const busy = operation !== null;
  const endpoint = notificationPaths[channel];
  const isFeishu = channel === "feishu";

  const setFromServer = (value: CommentNotificationSettings) => {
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
    }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [endpoint]);

  const savedWebhook = settings?.webhook ?? "";
  const address = webhook.trim();
  const webhookChanged = address !== savedWebhook;
  const signingSecret = secret.trim();
  const browserOrigin = typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin) ? window.location.origin : "";
  const dirty = Boolean(draft && settings && (!settings.configured || !settings.shareDetails || (browserOrigin && !settings.preferences.linkOrigin) || webhookChanged || signingSecret ||
    useSignature !== settings.signsRequests || JSON.stringify(draft) !== JSON.stringify(settings.preferences)));
  const needSecret = useSignature && (!settings?.signsRequests || webhookChanged);
  const hasWebhook = Boolean(address || (settings?.configured && !settings.webhook));
  const canSave = Boolean(settings && draft && dirty && hasWebhook && (!needSecret || signingSecret));
  const cancelRemove = () => {
    if (pending.current) return;
    setRemoveOpen(false);
    setError("");
    requestAnimationFrame(() => removeButton.current?.focus({ preventScroll: true }));
  };
  const run = async (kind: NonNullable<typeof operation>) => {
    if (pending.current || (kind === "save" && !canSave) || (kind !== "save" && !settings?.configured)) return;
    pending.current = true;
    setOperation(kind);
    setError("");
    feedback.clear();
    try {
      const result = await api<CommentNotificationSettings>(endpoint + (kind === "test" ? "/test" : ""), kind === "save" ? {
        method: "PUT", body: JSON.stringify({ mentions: draft!.mentions, comments: draft!.comments, includeReplies: draft!.includeReplies,
          shareDetails: true, ...(browserOrigin ? { linkOrigin: browserOrigin } : {}), ...(webhookChanged || !settings?.configured ? { webhook: address } : {}),
          ...(!useSignature ? { secret: null } : signingSecret ? { secret: signingSecret } : {}) })
      } : { method: kind === "test" ? "POST" : "DELETE" });
      if (kind === "test") setSettings(result);
      else setFromServer(result);
      setRemoveOpen(false);
      feedback.show(kind);
    } catch (reason) {
      if (kind === "save" && (webhookChanged || signingSecret || useSignature !== settings?.signsRequests)) setWebhookOpen(true);
      setError(errorMessage(reason));
    }
    finally { pending.current = false; setOperation(null); }
  };
  const onSave = (event: FormEvent) => { event.preventDefault(); void run("save"); };

  const saveButton = <SaveButton className="dialog-action-button primary" type="submit" form={formId} saving={operation === "save"}
    disabled={busy || removeOpen || (!canSave && feedback.message !== "save")}
    feedback={feedback.message === "save" && !dirty ? t("editor.saved") : ""}>{t("common.save")}</SaveButton>;
  const content = <div onKeyDown={event => {
    if (event.key === "Escape" && removeOpen && !event.defaultPrevented) { event.preventDefault(); cancelRemove(); }
  }}>
    {!settings && !error && <p role="status">{t("common.loading")}</p>}
    {error && !removeOpen && <p className="error dialog-error" role="alert">{error}</p>}
    {settings && draft && <form className="notification-settings" id={formId} noValidate onSubmit={onSave}>
      <div className="notification-status">
        <strong data-configured={settings.configured}>
          <NotificationChannelIcon channel={channel} size={16} />
          {t(settings.configured ? "notification.connected" : "notification.disconnected")}
        </strong>
        <a href={isFeishu ? feishuWebhookGuide : discordWebhookGuide} target="_blank" rel="noreferrer">{t("notification.guide")}<ExternalLink size={13} aria-hidden /></a>
      </div>
      <div className="notification-webhook-section">
        {settings.configured && <button type="button" className="notification-disclosure" aria-expanded={webhookOpen}
          aria-controls={formId + "-webhook"} disabled={busy || removeOpen} onClick={() => setWebhookOpen(open => !open)}>
          {webhookOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          {t("notification.manageWebhook")}
        </button>}
        <div id={formId + "-webhook"} className="notification-connection" hidden={settings.configured && !webhookOpen}>
          <fieldset className="notification-connection-fields" disabled={busy || removeOpen}>
            <label className="form-field">{t("notification.webhook")}
              <input type="url" autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off" value={webhook} maxLength={220}
                placeholder={settings.configured && !settings.webhook ? t("notification.savedSecret") : isFeishu ? "https://open.feishu.cn/open-apis/bot/v2/hook/…" : "https://discord.com/api/webhooks/…"}
                onChange={event => setWebhook(event.target.value)} />
            </label>
            {isFeishu && <label className="notification-checkbox"><input type="checkbox" checked={useSignature} onChange={event => setUseSignature(event.target.checked)} />{t("notification.signing")}</label>}
            {isFeishu && useSignature && <label className="form-field">{t("notification.secret")}
              <input type="password" autoComplete="new-password" value={secret} maxLength={256}
                placeholder={!needSecret ? t("notification.savedSecret") : undefined} onChange={event => setSecret(event.target.value)} />
            </label>}
          </fieldset>
          {settings.configured && <>
            <div className="notification-actions">
              <button type="button" className="dialog-action-button notification-test-button"
                data-tested={feedback.message === "test" ? "true" : undefined}
                disabled={busy || removeOpen || webhookChanged} onClick={() => void run("test")}>
                {operation === "test" ? <LoaderCircle size={14} aria-hidden className="spin" />
                  : feedback.message === "test" ? <CheckCircle2 size={14} aria-hidden className="save-button-confirmation" />
                    : <Send size={14} aria-hidden />}
                <span role="status">{t(feedback.message === "test" ? "notification.tested" : "notification.test")}</span>
              </button>
              <button ref={removeButton} className="notification-remove danger-text" type="button" disabled={busy || removeOpen}
                onClick={() => { setError(""); setRemoveOpen(true); }}><Trash2 size={14} aria-hidden />{t("notification.disconnect")}</button>
            </div>
            {removeOpen && <InlineDeleteConfirmation description={t("notification.disconnectConfirm")} error={error} pending={operation === "remove"}
              busy={busy} onCancel={cancelRemove} onConfirm={() => void run("remove")} />}
          </>}
        </div>
      </div>
      <div className="notification-scopes">
        <ScopeField label={t("notification.mentions")} settings={draft.mentions} projects={settings.projects} disabled={busy || removeOpen}
          onChange={mentions => setDraft({ ...draft, mentions })} />
        <ScopeField label={t("notification.comments")} settings={draft.comments} projects={settings.projects} disabled={busy || removeOpen}
          onChange={comments => setDraft({ ...draft, comments })}
          headerAction={<label className="notification-checkbox notification-replies" data-disabled={draft.comments.mode === "off" || undefined}>
            <input type="checkbox" checked={draft.includeReplies} disabled={busy || removeOpen || draft.comments.mode === "off"}
              onChange={event => setDraft({ ...draft, includeReplies: event.target.checked })} />
            {t("notification.replies")}
          </label>} />
      </div>
    </form>}
  </div>;
  return { content, busy, pending, saveButton, configured: Boolean(settings?.configured) };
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
    <div className="integration-actions">{panel.saveButton}</div>
  </>;
}
