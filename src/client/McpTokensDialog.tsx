import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowUpRight, BookOpen, Check, ChevronDown, Copy, EyeOff, Folder, Folders, KeyRound, Link2, Plus, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MCP_GUIDE_URL, mcpExpiryDays, type McpProjectChoice, type McpTokenInfo, type McpTokenSettings } from "../shared/mcp";
import { api } from "./api";
import { copyTextToClipboard } from "./clipboard";
import { ConfirmDialog, Modal } from "./Dialog";
import { errorMessage } from "./errors";
import { McpTokenList, type McpTokenAction } from "./McpTokenList";
import { useSuccessNotice } from "./SuccessNotice";
import "./mcpTokens.css";

type Issued = { info: McpTokenInfo; token: string; endpointPath: string };
const tokensUrl = "/api/me/mcp-tokens";

function McpProjectSelect({ projects, selected, onChange, disabled, open, onOpenChange }: {
  projects: readonly McpProjectChoice[]; selected?: McpProjectChoice; onChange: (id: string) => void; disabled: boolean;
  open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const unavailable = disabled || projects.length === 0;
  const selectedName = selected?.name ?? t("mcp.noProjects");
  const selectedPermission = selected && t(selected.permission === "read" ? "mcp.readOnly" : "mcp.readWrite");
  useEffect(() => { if (unavailable) onOpenChange(false); }, [unavailable, onOpenChange]);
  return <div className="mcp-project-choice">
    <span>{t("mcp.project")}</span>
    <DropdownMenu.Root modal={false} open={open && !unavailable} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button ref={trigger} type="button" className="mcp-project-select" disabled={unavailable}
          aria-label={`${t("mcp.project")}: ${selectedName}${selectedPermission ? " · " + selectedPermission : ""}`}>
          <span className="mcp-project-name" title={selectedName}>{selectedName}</span>
          {selectedPermission && <small>{selectedPermission}</small>}
          <ChevronDown aria-hidden size={15} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={trigger.current?.closest<HTMLElement>('[role="dialog"]')}>
        <DropdownMenu.Content className="mcp-project-options" align="start" sideOffset={4} collisionPadding={8}>
          <DropdownMenu.RadioGroup value={selected?.id ?? ""} aria-label={t("mcp.project")}
            onValueChange={id => { if (!unavailable) onChange(id); }}>
            {projects.map(project => <DropdownMenu.RadioItem key={project.id} value={project.id}
              textValue={project.name} className="mcp-project-option" disabled={unavailable}>
              <span className="mcp-project-name" title={project.name}>{project.name}</span>
              <small>{t(project.permission === "read" ? "mcp.readOnly" : "mcp.readWrite")}</small>
              <span className="mcp-project-option-check">
                <DropdownMenu.ItemIndicator><Check aria-hidden size={14} /></DropdownMenu.ItemIndicator>
              </span>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </div>;
}

export function McpTokensDialog({ onClose, onCloseAutoFocus }: {
  onClose: () => void; onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<McpTokenSettings | null>(null);
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [scope, setScope] = useState<"project" | "all">("project");
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [expiresInDays, setExpiresInDays] = useState<number | null>(30);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [confirmation, setConfirmation] = useState<{ action: McpTokenAction; token: McpTokenInfo } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const copySource = useRef<HTMLElement>(null);
  const tokenActionTrigger = useRef<HTMLButtonElement | null>(null);
  const tokenListHeading = useRef<HTMLHeadingElement>(null);
  const copyFeedback = useSuccessNotice();
  const titleId = useId();
  const scopeId = useId();
  const selectProject = data?.projects.find(project => project.id === projectId);
  const status = data?.status;
  const available = status?.enabled ?? false;

  useEffect(() => {
    const controller = new AbortController();
    void api<McpTokenSettings>(tokensUrl, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) {
        setData(value);
        setProjectId(value.projects[0]?.id ?? "");
      }
    }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, []);

  const action = async (fn: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { await fn(); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { pending.current = false; setBusy(false); }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (!available || (scope === "project" && !selectProject) || !name.trim() || issued) return;
    void action(async () => {
      const result = await api<Issued>(tokensUrl, { method: "POST", body: JSON.stringify({
        name: name.trim(), projectId: scope === "all" ? null : projectId, expiresInDays
      }) });
      setIssued(result);
      setName("");
      setData(value => value && { ...value, tokens: [result.info, ...value.tokens] });
    });
  };

  const confirmTokenAction = () => action(async () => {
    if (!confirmation) return;
    const { id } = confirmation.token;
    const deleting = confirmation.action === "delete";
    const tokenUrl = tokensUrl + "/" + encodeURIComponent(id);
    if (deleting) await api(tokenUrl, { method: "DELETE" });
    else await api(tokenUrl + "/revoke", { method: "POST" });
    if (issued?.info.id === id) setIssued(null);
    setData(value => value && { ...value, tokens: deleting
      ? value.tokens.filter(token => token.id !== id)
      : value.tokens.map(token => token.id === id ? { ...token, state: "revoked" } : token) });
    setConfirmation(null);
  });

  const copy = async (value: string, field: string) => {
    setError("");
    try { await copyTextToClipboard(value, () => copySource.current); copyFeedback.show(field); }
    catch { setError(t("mcp.copyFailed")); }
  };

  return <Modal open wide title={t("mcp.title")} description={t("mcp.description")} onCloseAutoFocus={onCloseAutoFocus}
    onEscapeKeyDown={event => {
      if (!projectPickerOpen) return;
      // Escape dismisses the nested picker before it dismisses this dialog.
      event.preventDefault();
      setProjectPickerOpen(false);
    }}
    onOpenChange={open => { if (!open && !pending.current) onClose(); }} dismissOnOutsideClick={!issued}
    footer={<button type="button" disabled={busy} onClick={onClose}>{t("common.close")}</button>}>
    <div className="mcp-settings">
      {error && !confirmation && <p className="error dialog-error" role="alert">{error}</p>}
      {!data && !error && <p className="mcp-muted" role="status">{t("mcp.loading")}</p>}
      {data && status && <>
        <section className="mcp-service">
          <div className="mcp-service-heading">
            <h3><Link2 aria-hidden size={16} />{t("mcp.connection")}</h3>
            <span className="mcp-token-status" data-state={available ? "active" : "disabled"}>
              {t(available ? "common.enabled" : "common.disabled")}
            </span>
            <a className="mcp-help-link" href={MCP_GUIDE_URL} target="_blank" rel="noreferrer">
              <BookOpen aria-hidden size={15} />{t("mcp.guide")}<ArrowUpRight aria-hidden size={12} />
            </a>
          </div>
          {available ? <code className="mcp-endpoint">{new URL(status.endpointPath, window.location.origin).href}</code>
            : <p className="mcp-muted" role="status">{t("mcp.off")}</p>}
        </section>
        {issued ? <section className="mcp-issued" ref={copySource}>
          <h3><ShieldCheck aria-hidden size={16} />{t("mcp.created")}</h3>
          <p>{t("mcp.oneTime")}</p>
          <code className="mcp-secret">{issued.token}</code>
          <div className="mcp-actions">
            <button type="button" className="dialog-action-button primary" onClick={() => void copy(issued.token, "token")}>
              {copyFeedback.message === "token" ? <Check aria-hidden size={14} /> : <Copy aria-hidden size={14} />}
              <span role="status">{t(copyFeedback.message === "token" ? "mcp.copied" : "mcp.copyToken")}</span>
            </button>
            <button type="button" className="dialog-action-button" onClick={() => void copy(JSON.stringify({ mcpServers: { texlite: {
              type: "http", url: new URL(issued.endpointPath, window.location.origin).href, headers: { Authorization: "Bearer " + issued.token }
            } } }, null, 2), "config")}>
              {copyFeedback.message === "config" ? <Check aria-hidden size={14} /> : <Copy aria-hidden size={14} />}
              <span role="status">{t(copyFeedback.message === "config" ? "mcp.copied" : "mcp.copyConfig")}</span>
            </button>
            <button type="button" className="dialog-action-button mcp-hide-token" onClick={() => { setIssued(null); copyFeedback.clear(); }}>
              <EyeOff aria-hidden size={14} />{t("mcp.hideToken")}
            </button>
          </div>
        </section> : available && <section aria-labelledby={titleId}>
          <h3 id={titleId}><KeyRound aria-hidden size={16} />{t("mcp.create")}</h3>
          <form className="mcp-form" onSubmit={create}>
            <label>{t("mcp.name")}<input required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
            <label>{t("mcp.expiresIn")}<select value={expiresInDays ?? "never"} disabled={busy}
              onChange={event => setExpiresInDays(event.target.value === "never" ? null : Number(event.target.value))}>
              {mcpExpiryDays.map(days => <option key={days ?? "never"} value={days ?? "never"}>
                {days === null ? t("mcp.never") : t("mcp.days", { count: days })}
              </option>)}
            </select></label>
            <fieldset className="mcp-scope">
              <legend>{t("mcp.projectAccess")}</legend>
              <div className="mcp-scope-options">
                {(["project", "all"] as const).map(value => {
                  const Icon = value === "project" ? Folder : Folders;
                  return <label className="mcp-scope-option" data-selected={scope === value} key={value}>
                    <input type="radio" name={scopeId} value={value} checked={scope === value} disabled={busy}
                      onChange={() => { setProjectPickerOpen(false); setScope(value); }} />
                    <Icon aria-hidden size={16} /><span>{t(value === "project" ? "mcp.oneProject" : "mcp.allProjects")}</span>
                  </label>;
                })}
              </div>
            </fieldset>
            {scope === "project" && <McpProjectSelect projects={data.projects} selected={selectProject} onChange={setProjectId}
              disabled={busy} open={projectPickerOpen} onOpenChange={setProjectPickerOpen} />}
            <p className="mcp-muted mcp-scope-hint">{t(scope === "all" ? "mcp.allProjectsHint" : "mcp.inheritedAccess")}</p>
            <button className="dialog-action-button primary mcp-create-token" type="submit" disabled={busy || !name.trim() || (scope === "project" && !selectProject)}>
              <Plus aria-hidden size={15} />{t("mcp.create")}
            </button>
          </form>
        </section>}
        <section><h3 ref={tokenListHeading} tabIndex={-1}>{t("mcp.myTokens")}</h3><McpTokenList tokens={data.tokens} busy={busy}
          onAction={(action, token, trigger) => { setError(""); tokenActionTrigger.current = trigger; setConfirmation({ action, token }); }} /></section>
      </>}
    </div>
    {confirmation && <ConfirmDialog open title={t(confirmation.action === "delete" ? "mcp.deleteTitle" : "mcp.revoke")}
      description={t(confirmation.action === "delete" ? "mcp.deleteConfirm" : "mcp.revokeConfirm", { name: confirmation.token.name })}
      confirmLabel={t(confirmation.action === "delete" ? "mcp.delete" : "mcp.revoke")} danger busy={busy} error={error}
      onCloseAutoFocus={event => {
        const target = tokenActionTrigger.current?.isConnected ? tokenActionTrigger.current : tokenListHeading.current;
        if (target?.isConnected) { event.preventDefault(); target.focus({ preventScroll: true }); }
      }}
      onCancel={() => { if (!pending.current) { setConfirmation(null); setError(""); } }}
      onConfirm={() => void confirmTokenAction()} />}
  </Modal>;
}
