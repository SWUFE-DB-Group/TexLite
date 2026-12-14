import { BookMarked, Eye, FileClock, GitBranch, Keyboard, MessageSquare, PanelLeftClose, PanelLeftOpen, Settings, TerminalSquare, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ActiveSession, CollaborationStatus } from "../collaboration";
import type { Project, SiteConfig } from "../types";
import type { WorkspaceLayout } from "./types";
import { CollaborationPresence, WorkspaceLayoutMenu } from "./WorkspaceChrome";
import { useTerminalPreferences } from "../terminalPreferences";
import { WorkspaceTopbarFrame } from "./WorkspaceTopbarFrame";
import { isMarkdownPath } from "./markdownPreviewUtils";
import { LATEX_ENGINES } from "../../shared/latexEngines";
import { WorkspaceCompileControl } from "./WorkspaceCompileControl";

export interface WorkspaceTopbarProps {
  agentTerminal?: { open: boolean; activeCount: number; toggle: () => void };
  site: SiteConfig;
  project: Project;
  activeFile: string;
  compileSucceeded?: boolean;
  saveStateLabel: string;
  vimActive: boolean;
  activeSessions: ActiveSession[];
  collaborationStatus: CollaborationStatus;
  reconnectCollaboration: () => void;
  protocolUpgradeRequired: boolean;
  showEditor: boolean;
  filesCollapsed: boolean;
  toggleFilesPanel: () => void;
  workspaceLayout: WorkspaceLayout;
  changeWorkspaceLayout: (layout: WorkspaceLayout) => void;
  onBack: () => void;
  onShare: () => void;
  showCitationLibrary: boolean;
  citationLibraryOpen: boolean;
  onCitationLibrary: () => void;
  onHistory: () => void;
  onGit: () => void;
  canManageGit: boolean;
  formatting: boolean;
  readOnly: boolean;
  collaborationSynced: boolean;
  onToggleComments: () => void;
  commentsOpen: boolean;
  unresolvedCommentCount: number;
  onToggleSettings: () => void;
  settingsOpen: boolean;
  compileBusy: boolean;
  showCompileShortcut: boolean;
  sharedCompiling: boolean;
  localCompiling: boolean;
  cancelling: boolean;
  onCompile: () => void;
  onCancelCompile: () => void;
  changingCompileEngine?: boolean;
  onCompileEngineChange?: (engine: Project["engine"]) => void;
}

export function WorkspaceTopbar({
  site, project, activeFile, saveStateLabel, compileSucceeded, vimActive, activeSessions, collaborationStatus,
  reconnectCollaboration, protocolUpgradeRequired, showEditor, filesCollapsed, toggleFilesPanel, workspaceLayout,
  changeWorkspaceLayout, onBack, onShare, showCitationLibrary, citationLibraryOpen,
  onCitationLibrary, onHistory, onGit, canManageGit, formatting, readOnly, collaborationSynced,
  onToggleComments, commentsOpen, unresolvedCommentCount, onToggleSettings,
  settingsOpen, compileBusy, showCompileShortcut, sharedCompiling, localCompiling, cancelling, onCompile, onCancelCompile, changingCompileEngine = false, onCompileEngineChange, agentTerminal
}: WorkspaceTopbarProps) {
  const { t } = useTranslation();
  const { showExecutionReminder } = useTerminalPreferences();
  const connectionPending = saveStateLabel && (collaborationStatus === "connecting" || collaborationStatus === "syncing");
  const subtitle = connectionPending
    ? <span className="workspace-connection-subtitle">
      <span className="workspace-connection-file">{activeFile}</span>
      <span className="workspace-connection-pending" role="status">
        <span className="workspace-connection-pulse" aria-hidden="true" />
        {saveStateLabel}
      </span>
    </span>
    : <>{activeFile}{saveStateLabel && <> · <span key={saveStateLabel} className="save-state-label">{saveStateLabel}</span></>}</>;
  return <WorkspaceTopbarFrame siteName={site.siteName} projectName={project.name} subtitle={subtitle} onBack={onBack}
    titleAccessory={project.permission === "read" && <span className="workspace-readonly-badge" title={`${t("common.permission")}: ${t("common.readOnly")}`}><Eye size={12} aria-hidden="true" /><span>{t("common.readOnly")}</span></span>}
    leading={showEditor && <button className={`files-action${!filesCollapsed ? " active" : ""}`} aria-label={t("common.files")} title={t("common.files")} aria-expanded={!filesCollapsed} onClick={toggleFilesPanel}>{filesCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}<span className="workspace-action-label">{t("common.files")}</span></button>}
    accessory={<>
    {vimActive && <span className="vim-status-badge" title={t("editor.vimOnHint")}><Keyboard size={14} />{t("editor.vimOn")}</span>}
    <CollaborationPresence sessions={activeSessions} status={collaborationStatus} />
    {collaborationStatus === "disconnected" && !protocolUpgradeRequired && <div className="collaboration-recovery" role="status"><span>{t("editor.collaboration.disconnected")}</span><button type="button" onClick={reconnectCollaboration}>{t("editor.collaboration.reconnect")}</button></div>}
    </>}>
      <WorkspaceLayoutMenu value={workspaceLayout} onChange={changeWorkspaceLayout} workspacePrimary previewLabel={isMarkdownPath(activeFile) ? t("editor.mobilePreview") : undefined} />
      <span className="topbar-divider" aria-hidden="true" />
      {showCitationLibrary && <button className={`citation-action${citationLibraryOpen ? " active" : ""}`} aria-label={t("citationProject.button")} title={t("citationProject.button")} onClick={onCitationLibrary}><BookMarked size={15} /><span className="workspace-action-label">{t("citationProject.button")}</span></button>}
      <button type="button" className="snapshots-action" aria-label={t("history.projectSnapshots")} title={t("history.projectSnapshots")} onClick={onHistory}><FileClock size={15} /><span className="workspace-action-label">{t("history.projectSnapshotsButton")}</span></button>
      <button className="git-action" aria-label={t("git.title")} title={canManageGit ? t("git.title") : t("git.ownerOnly")} disabled={!canManageGit} onClick={onGit}><GitBranch size={15} /><span className="workspace-action-label">Git</span></button>
      {agentTerminal && <button type="button" className={agentTerminal.open ? "agent-action active" : "agent-action"} aria-expanded={agentTerminal.open}
        aria-label={showExecutionReminder && agentTerminal.activeCount > 0 ? `${t("agents.terminal")}: ${t("agents.activeCount", { count: agentTerminal.activeCount })}` : t("agents.terminal")}
        title={t("agents.terminal")} onClick={agentTerminal.toggle}><TerminalSquare size={15} /><span className="workspace-action-label">{t("agents.terminal")}</span>
        {showExecutionReminder && agentTerminal.activeCount > 0 && <sup className="agent-active-count" aria-label={t("agents.activeCount", { count: agentTerminal.activeCount })}>{agentTerminal.activeCount}</sup>}
      </button>}
      <span className="topbar-divider" aria-hidden="true" />
      <button type="button" className="share-action" title={t("projectSettings.share")} aria-label={project.sharedMemberCount ? `${t("projectSettings.share")} (${project.sharedMemberCount})` : t("projectSettings.share")} onClick={onShare}>
        <Users size={15} /><span className="workspace-action-label">{t("projectSettings.share")}</span>
        {(project.sharedMemberCount ?? 0) > 0 && <sup className="share-action-count">{project.sharedMemberCount}</sup>}
      </button>
      <button
        type="button"
        className={`comments-action${commentsOpen ? " active" : ""}`}
        title={t("editor.commentsAll")}
        aria-label={unresolvedCommentCount > 0 ? `${t("common.comments")} (${unresolvedCommentCount})` : t("common.comments")}
        onClick={onToggleComments}
      >
        <MessageSquare size={15} />
        <span className="workspace-action-label">{t("common.comments")}</span>
        {unresolvedCommentCount > 0 && <sup className="comments-action-count">{unresolvedCommentCount}</sup>}
      </button>
      <button className={settingsOpen ? "active" : ""} aria-label={t("common.settings")} title={t("common.settings")} onClick={onToggleSettings}><Settings size={15} /><span className="workspace-action-label workspace-action-label-persistent">{t("common.settings")}</span></button>
      <span className="topbar-divider" aria-hidden="true" />
      <WorkspaceCompileControl succeeded={compileSucceeded} workspacePrimary engine={project.engine} engines={site.allowedEngines ?? LATEX_ENGINES} showShortcut={showCompileShortcut}
        changingEngine={changingCompileEngine} onEngineChange={project.permission === "owner" ? onCompileEngineChange : undefined}
        busy={compileBusy} compiling={sharedCompiling || localCompiling} cancelling={cancelling} disabled={formatting || readOnly || !collaborationSynced}
        onCompile={onCompile} onCancelCompile={onCancelCompile} />
  </WorkspaceTopbarFrame>;
}
