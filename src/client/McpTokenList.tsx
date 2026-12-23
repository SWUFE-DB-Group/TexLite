import { Folder, Folders, KeyRound, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { appLocale } from "../shared/locales";
import type { McpAdminTokenInfo, McpTokenInfo } from "../shared/mcp";
import { InlineDeleteConfirmation } from "./InlineDeleteConfirmation";
import "./mcpTokens.css";

export function McpTokenList({ tokens, labelledBy, busy, deletion, onDelete, onCancelDelete, onConfirmDelete }: {
  tokens: readonly (McpTokenInfo | McpAdminTokenInfo)[]; labelledBy: string; busy: boolean;
  deletion: { id: string; pending: boolean; error: string } | null;
  onDelete: (id: string, trigger: HTMLButtonElement) => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = appLocale(i18n.resolvedLanguage);
  const formatDate = (value: string) => new Date(value).toLocaleDateString(locale, { dateStyle: "medium" });
  if (!tokens.length) return <div className="mcp-empty"><KeyRound size={19} aria-hidden /><p>{t("mcp.noTokens")}</p></div>;
  return <ul className="mcp-token-list dialog-scroll-list" tabIndex={0} aria-labelledby={labelledBy}>{tokens.map(token => {
    const projectName = token.scope === "all" ? t("mcp.allProjects") : token.projectName ?? t("mcp.hiddenProject");
    const projectLabel = ("username" in token ? "@" + token.username + " · " : "") + projectName;
    const confirmation = deletion?.id === token.id ? deletion : null;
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
        onClick={event => onDelete(token.id, event.currentTarget)}>
        <Trash2 aria-hidden size={14} />{t("common.delete")}
      </button>
      {confirmation && <InlineDeleteConfirmation description={t("mcp.deleteConfirm", { name: token.name })}
        busy={busy} pending={confirmation.pending} error={confirmation.error} onCancel={onCancelDelete} onConfirm={onConfirmDelete} />}
    </li>;
  })}</ul>;
}
