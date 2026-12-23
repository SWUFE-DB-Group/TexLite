import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowUpRight, BookOpen, Check, ChevronDown, Copy, EyeOff, Folder, Folders, KeyRound, Plus, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MCP_GUIDE_URL, mcpExpiryDays, type McpProjectChoice, type McpTokenInfo, type McpTokenSettings } from "../shared/mcp";
import { api, ApiError } from "./api";
import { copyTextToClipboard } from "./clipboard";
import { ConfirmDialog, Modal } from "./Dialog";
import { errorMessage } from "./errors";
import { InfoPopover } from "./InfoPopover";
import { McpIcon } from "./McpIcon";
import { McpTokenList } from "./McpTokenList";
import { ScrollablePickerMenu } from "./ScrollablePickerMenu";
import { useSuccessNotice } from "./SuccessNotice";
import "./mcpTokens.css";

type Issued = { info: McpTokenInfo; token: string; endpointPath: string };
const tokensUrl = "/api/me/mcp-tokens";

function McpProjectSelect({ projects, selected, onChange, disabled, open, onOpenChange }: {
  projects: readonly McpProjectChoice[]; selected?: McpProjectChoice; onChange: (id: string) => void; disabled: boolean;
  open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const unavailable = disabled || projects.length === 0;
  const selectedName = selected?.name ?? t(projects.length ? "mcp.chooseProject" : "mcp.noProjects");
  const selectedPermission = selected && t(selected.permission === "read" ? "mcp.readOnly" : "mcp.readWrite");
  useEffect(() => { if (unavailable) onOpenChange(false); }, [unavailable, onOpenChange]);
  return <div className="mcp-project-choice form-field">
    <div className="mcp-project-label"><span>{t("mcp.project")}</span>
      <InfoPopover label={t("mcp.projectInfo")} content={t("mcp.activeProjectsHint") + "\n" + t("mcp.inheritedAccess")} />
    </div>
    <DropdownMenu.Root modal={false} open={open && !unavailable} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button ref={setTrigger} type="button" className="mcp-project-select" disabled={unavailable}
          aria-label={`${t("mcp.project")}: ${selectedName}${selectedPermission ? " · " + selectedPermission : ""}`}>
          <span className="mcp-project-name" title={selectedName}>{selectedName}</span>
          {selectedPermission && <small>{selectedPermission}</small>}
          <ChevronDown aria-hidden size={15} />
        </button>
      </DropdownMenu.Trigger>
      <ScrollablePickerMenu trigger={trigger} className="mcp-project-options">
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
      </ScrollablePickerMenu>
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
  const [revocation, setRevocation] = useState<McpTokenInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const copySource = useRef<HTMLElement>(null);
  const tokenActionTrigger = useRef<HTMLButtonElement | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const deleteReturnFocus = useRef<HTMLElement>(null);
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

  useLayoutEffect(() => {
    if (deleteTarget !== null || !deleteReturnFocus.current) return;
    const target = deleteReturnFocus.current;
    deleteReturnFocus.current = null;
    (target.isConnected ? target : tokenListHeading.current)?.focus({ preventScroll: true });
  }, [deleteTarget]);

  const action = async (fn: () => Promise<void>, onError: (reason: unknown) => void = reason => setError(errorMessage(reason))) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { await fn(); }
    catch (reason) { onError(reason); }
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
    }, reason => {
      if (scope === "project" && reason instanceof ApiError && reason.code === "MCP_PROJECT_ARCHIVED") {
        // A stale dialog can outlive an archive action from another tab.
        // Don't silently substitute another project for the one the user chose.
        setData(value => value && { ...value, projects: value.projects.filter(project => project.id !== projectId) });
        setProjectId("");
      }
      setError(errorMessage(reason));
    });
  };

  const confirmRevocation = () => action(async () => {
    if (!revocation) return;
    const { id } = revocation;
    await api(tokensUrl + "/" + encodeURIComponent(id) + "/revoke", { method: "POST" });
    if (issued?.info.id === id) setIssued(null);
    setData(value => value && { ...value, tokens: value.tokens.map(token => token.id === id ? { ...token, state: "revoked" } : token) });
    setRevocation(null);
  });

  const cancelDelete = () => {
    if (pending.current) return;
    deleteReturnFocus.current = deleteTrigger.current;
    deleteTrigger.current = null;
    setDeleteTarget(null);
    setDeleteError("");
  };

  const confirmDelete = () => action(async () => {
    if (!deleteTarget) return;
    const id = deleteTarget;
    setDeleting(true);
    setDeleteError("");
    try {
      await api(tokensUrl + "/" + encodeURIComponent(id), { method: "DELETE" });
      if (issued?.info.id === id) setIssued(null);
      deleteReturnFocus.current = tokenListHeading.current;
      deleteTrigger.current = null;
      setData(value => value && { ...value, tokens: value.tokens.filter(token => token.id !== id) });
      setDeleteTarget(null);
    } finally { setDeleting(false); }
  }, reason => setDeleteError(errorMessage(reason)));

  const copy = async (value: string, field: string) => {
    setError("");
    try { await copyTextToClipboard(value, () => copySource.current); copyFeedback.show(field); }
    catch { setError(t("mcp.copyFailed")); }
  };

  return <Modal open wide title={t("mcp.title")} description={t("mcp.description")} onCloseAutoFocus={onCloseAutoFocus}
    onEscapeKeyDown={event => {
      // Escape dismisses the nested picker or inline confirmation first.
      if (projectPickerOpen) {
        event.preventDefault();
        setProjectPickerOpen(false);
      } else if (deleteTarget) {
        event.preventDefault();
        cancelDelete();
      }
    }}
    onOpenChange={open => { if (!open && !pending.current) onClose(); }} dismissOnOutsideClick={!issued}
    footer={<button type="button" disabled={busy} onClick={onClose}>{t("common.close")}</button>}>
    <div className="mcp-settings">
      {error && !revocation && <p className="error dialog-error" role="alert">{error}</p>}
      {!data && !error && <p className="mcp-muted" role="status">{t("mcp.loading")}</p>}
      {data && status && <>
        <section className="mcp-service">
          <div className="mcp-service-heading">
            <h3><McpIcon />{t("mcp.connection")}</h3>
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
            <label className="form-field">{t("mcp.name")}<input required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
            <label className="form-field">{t("mcp.expiresIn")}<select value={expiresInDays ?? "never"} disabled={busy}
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
            {scope === "all" && <p className="mcp-muted mcp-scope-hint">{t("mcp.allProjectsHint")}</p>}
            <button className="dialog-action-button primary mcp-create-token" type="submit" disabled={busy || !name.trim() || (scope === "project" && !selectProject)}>
              <Plus aria-hidden size={15} />{t("mcp.create")}
            </button>
          </form>
        </section>}
        <section><h3 ref={tokenListHeading} tabIndex={-1}>{t("mcp.myTokens")}</h3><McpTokenList tokens={data.tokens} busy={busy}
          deletion={deleteTarget ? { id: deleteTarget, pending: deleting, error: deleteError } : null}
          onCancelDelete={cancelDelete} onConfirmDelete={() => void confirmDelete()}
          onAction={(action, token, trigger) => {
            setError("");
            setDeleteError("");
            if (action === "delete") {
              deleteTrigger.current = trigger;
              setDeleteTarget(token.id);
            } else {
              deleteTrigger.current = null;
              setDeleteTarget(null);
              tokenActionTrigger.current = trigger;
              setRevocation(token);
            }
          }} /></section>
      </>}
    </div>
    {revocation && <ConfirmDialog open title={t("mcp.revoke")}
      description={t("mcp.revokeConfirm", { name: revocation.name })}
      confirmLabel={t("mcp.revoke")} danger busy={busy} error={error}
      onCloseAutoFocus={event => {
        const target = tokenActionTrigger.current?.isConnected ? tokenActionTrigger.current : tokenListHeading.current;
        if (target?.isConnected) { event.preventDefault(); target.focus({ preventScroll: true }); }
      }}
      onCancel={() => { if (!pending.current) { setRevocation(null); setError(""); } }}
      onConfirm={() => void confirmRevocation()} />}
  </Modal>;
}
