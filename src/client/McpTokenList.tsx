import { useId, useLayoutEffect, useRef } from "react";
import { CircleOff, Folder, Folders, KeyRound, LoaderCircle, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { appLocale } from "../shared/locales";
import type { McpAdminTokenInfo, McpTokenInfo } from "../shared/mcp";
import "./mcpTokens.css";

export type McpTokenAction = "revoke" | "delete";

export function McpTokenList({ tokens, busy, deletion, onAction, onCancelDelete, onConfirmDelete }: {
  tokens: readonly (McpTokenInfo | McpAdminTokenInfo)[]; busy: boolean;
  deletion: { id: string; pending: boolean; error: string } | null;
  onAction: (action: McpTokenAction, token: McpTokenInfo, trigger: HTMLButtonElement) => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const deletePromptId = useId();
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const pendingDeleteId = deletion?.id;
  useLayoutEffect(() => {
    // Start on the safe action. On a narrow screen, also reveal the prompt.
    if (pendingDeleteId) cancelDeleteButton.current?.focus();
  }, [pendingDeleteId]);
  const locale = appLocale(i18n.resolvedLanguage);
  const formatDate = (value: string) => new Date(value).toLocaleDateString(locale, { dateStyle: "medium" });
  if (!tokens.length) return <div className="mcp-empty"><KeyRound size={19} aria-hidden /><p>{t("mcp.noTokens")}</p></div>;
  return <ul className="mcp-token-list">{tokens.map(token => {
    const projectName = token.scope === "all" ? t("mcp.allProjects") : token.projectName ?? t("mcp.hiddenProject");
    const projectLabel = ("username" in token ? "@" + token.username + " · " : "") + projectName;
    const inactive = token.state === "revoked" || token.state === "expired";
    const action = inactive ? "delete" : "revoke";
    const Icon = inactive ? Trash2 : CircleOff;
    const confirmation = inactive && deletion?.id === token.id ? deletion : null;
    return <li key={token.id} className="mcp-token-row" data-confirming={confirmation ? "true" : undefined}>
      <span className="mcp-token-icon" aria-hidden>{token.scope === "all" ? <Folders size={16} /> : <Folder size={16} />}</span>
      <div className="mcp-token-meta">
        <div className="mcp-token-title"><strong>{token.name}</strong>
          <span className="mcp-token-status" data-state={token.state}>{t("mcp.state." + token.state)}</span>
        </div>
        <small className="mcp-token-project"><span className="mcp-project-name" title={projectLabel}>{projectLabel}</span>
          {token.permission && <>{" · "}{t(token.permission === "read" ? "mcp.readOnly" : "mcp.readWrite")}</>}</small>
        <small>{t("mcp.createdOn", { date: formatDate(token.createdAt) })}{" · "}
          {token.expiresAt ? t("mcp.expiresOn", { date: formatDate(token.expiresAt) }) : t("mcp.neverExpires")}</small>
      </div>
      <button type="button" className="dialog-action-button mcp-token-action" disabled={busy} hidden={Boolean(confirmation)}
        onClick={event => onAction(action, token, event.currentTarget)}>
        <Icon aria-hidden size={14} />{t(inactive ? "mcp.delete" : "mcp.revoke")}
      </button>
      {confirmation && <div className="mcp-token-delete" role="group" aria-labelledby={deletePromptId}>
        <p id={deletePromptId}>{t("mcp.deleteConfirm", { name: token.name })}</p>
        <div className="mcp-token-delete-actions">
          <button type="button" className="dialog-action-button" ref={cancelDeleteButton} disabled={busy}
            onClick={onCancelDelete}>{t("common.cancel")}</button>
          <button type="button" className="dialog-action-button mcp-token-action mcp-token-delete-confirm"
            disabled={busy} aria-busy={confirmation.pending} onClick={onConfirmDelete}>
            {confirmation.pending ? <LoaderCircle aria-hidden className="spin" size={14} /> : <Trash2 aria-hidden size={14} />}
            {t("mcp.confirmDelete")}
          </button>
        </div>
        {confirmation.error && <p className="error" role="alert">{confirmation.error}</p>}
      </div>}
    </li>;
  })}</ul>;
}
