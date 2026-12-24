import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle, ChevronDown, ChevronRight, CloudUpload, ExternalLink, Eye, EyeOff, FolderGit2, GitBranch, GitCommitHorizontal, GitCompareArrows,
  LoaderCircle, Maximize2, Minimize2, Minus, Plus, RotateCcw, Tag, Undo2
} from "lucide-react";
import { ApiError, api } from "./api";
import { Modal } from "./Dialog";
import type { GitCommit, Project, ProjectGitStatus } from "./types";
import { hasComparableGitTags, MAX_GIT_TAG_BYTES, type GitCommitResult, type GitTagVersion, type PendingGitRepository, type ProjectGitDiff } from "../shared/gitProtocol";
import { GitHubIcon } from "./GitHubIcon";
import { InfoPopover } from "./InfoPopover";
import { formatDateTime } from "./dateTime";
import { GitTagDiffDialog } from "./GitTagDiffDialog";
import { integrationPath } from "./routes";

type GitDiffResult = ProjectGitDiff & { revision?: string };

function pendingRepositoryFromError(error: unknown): PendingGitRepository | null {
  if (!(error instanceof ApiError) || error.code !== "GIT_REPOSITORY_VISIBILITY_CONFLICT") return null;
  const body = error.body;
  if (!body || typeof body !== "object" || !("pendingRepository" in body)) return null;
  const pending = body.pendingRepository;
  return pending && typeof pending === "object" && "name" in pending && typeof pending.name === "string"
    && "isPrivate" in pending && typeof pending.isPrivate === "boolean" ? { name: pending.name, isPrivate: pending.isPrivate } : null;
}

export function GitDialog({ open, project, onOpenChange, onBeforeMutation }: {
  open: boolean;
  project: Project;
  onOpenChange: (open: boolean) => void;
  onBeforeMutation: () => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<ProjectGitStatus | null>(null);
  const [tab, setTab] = useState<"project" | "history">("project");
  const [commits, setCommits] = useState<GitCommit[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [historyRetry, setHistoryRetry] = useState(0);
  const [repositoryName, setRepositoryName] = useState(() => suggestedRepositoryName(project.name));
  const [isPrivate, setIsPrivate] = useState(true);
  const [reportedPendingRepository, setReportedPendingRepository] = useState<PendingGitRepository | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitTag, setCommitTag] = useState("");
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [checkoutTarget, setCheckoutTarget] = useState<GitCommit | "branch" | null>(null);
  const [forceCheckout, setForceCheckout] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [authenticationExpanded, setAuthenticationExpanded] = useState(true);
  const [repositoryExpanded, setRepositoryExpanded] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const openedAccountSettings = useRef(false);
  const [diffFullscreen, setDiffFullscreen] = useState(false);
  const [diffFontSize, setDiffFontSize] = useState(10);
  const diffSectionRef = useRef<HTMLElement>(null);
  const diffPdfTrigger = useRef<HTMLButtonElement>(null);
  const historyTabRef = useRef<HTMLButtonElement>(null);
  const [diffPdf, setDiffPdf] = useState<"open" | "closing" | null>(null);
  const [diffTags, setDiffTags] = useState<GitTagVersion[] | null>(null);
  const [diffTagsError, setDiffTagsError] = useState("");
  const [diffTagsRevision, setDiffTagsRevision] = useState(0);
  const refreshDiffTags = () => setDiffTagsRevision((revision) => revision + 1);
  const canCompareTags = diffTags !== null && hasComparableGitTags(diffTags);

  const load = async (resetSections = false, signal?: AbortSignal) => {
    const result = await api<{ status: ProjectGitStatus }>(`/api/projects/${project.id}/git`, { signal });
    if (signal?.aborted) return;
    setStatus(result.status);
    if (resetSections) {
      setAuthenticationExpanded(false);
      setRepositoryExpanded(result.status.tokenConfigured && !result.status.remoteUrl);
      if (result.status.pendingRepository) {
        setRepositoryName(result.status.pendingRepository.name);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
      setDiffFullscreen(false);
      return;
    }
    const controller = new AbortController();
    setStatus(null); setCommits(null); setHistoryError("");
    setError(""); setNotice(""); setDiff(null); setTab("project");
    setDiffPdf(null);
    setDiffFullscreen(false);
    setRepositoryName(suggestedRepositoryName(project.name));
    setIsPrivate(true);
    setReportedPendingRepository(null);
    setBusy("load");
    void onBeforeMutation().then(async () => {
      if (!controller.signal.aborted) await load(true, controller.signal);
    }).catch((reason) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : t("errors.generic"));
    }).finally(() => {
      if (!controller.signal.aborted) setBusy("");
    });
    return () => controller.abort();
  }, [open, project.id]);

  useEffect(() => {
    if (!open || busy) return;
    let controller: AbortController | undefined;
    const refreshOnReturn = () => {
      if (!openedAccountSettings.current) return;
      controller?.abort();
      controller = new AbortController();
      // Refresh without resetting the current tab, commit draft, or diff.
      void load(false, controller.signal).catch(() => undefined);
    };
    window.addEventListener("focus", refreshOnReturn);
    return () => { window.removeEventListener("focus", refreshOnReturn); controller?.abort(); };
  }, [open, busy, project.id]);

  const canLoadHistory = Boolean(status?.initialized && status.latestCommit);
  useEffect(() => {
    if (!open || tab !== "history" || !canLoadHistory || commits !== null) return;
    const controller = new AbortController();
    setHistoryError("");
    void api<{ commits: GitCommit[] }>(`/api/projects/${project.id}/git/history`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setCommits(result.commits);
      }).catch((reason) => {
        if (!controller.signal.aborted) setHistoryError(reason instanceof Error ? reason.message : t("errors.generic"));
      });
    return () => controller.abort();
  }, [open, project.id, tab, canLoadHistory, commits, historyRetry, t]);

  const gitInitialized = Boolean(status?.initialized);
  useEffect(() => {
    if (!open || tab !== "history" || !gitInitialized) {
      setDiffTags(null);
      setDiffTagsError("");
      return;
    }
    const controller = new AbortController();
    setDiffTagsError("");
    void api<{ tags: GitTagVersion[] }>(`/api/projects/${project.id}/git/tags`, { signal: controller.signal })
      .then(({ tags }) => { if (!controller.signal.aborted) setDiffTags(tags ?? []); })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setDiffTags(null);
          setDiffTagsError(reason instanceof Error ? reason.message : t("errors.generic"));
        }
      });
    return () => controller.abort();
  }, [open, project.id, tab, gitInitialized, diffTagsRevision, t]);

  useEffect(() => {
    const onFullscreenChange = () => setDiffFullscreen(document.fullscreenElement === diffSectionRef.current);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!diffFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.fullscreenElement) setDiffFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [diffFullscreen]);

  const run = async (key: string, operation: () => Promise<void>, message?: string, failureMessage?: string) => {
    setBusy(key); setError(""); setNotice("");
    try {
      await operation();
      if (message) setNotice(message);
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : t("errors.generic");
      setError(failureMessage ? `${failureMessage}: ${detail}` : detail);
    } finally { setBusy(""); }
  };

  const pending = [reportedPendingRepository, status?.pendingRepository]
    .find((attempt) => attempt?.name.toLowerCase() === repositoryName.trim().toLowerCase());
  const visibilityConflict = pending && pending.isPrivate !== isPrivate ? pending : null;
  const initialize = () => run("init", async () => {
    if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
    const result = await api<{ status: ProjectGitStatus }>(`/api/projects/${project.id}/git/init`, { method: "POST" });
    setStatus(result.status);
  });
  const createRepository = () => run("repository", async () => {
    try {
      if (!status?.initialized && !(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
      const result = await api<{ status: ProjectGitStatus }>(`/api/projects/${project.id}/git/repository`, {
        method: "POST", body: JSON.stringify({ name: repositoryName, private: isPrivate })
      });
      setReportedPendingRepository(null);
      setStatus(result.status); setRepositoryExpanded(false);
      setNotice(t("git.repositoryCreated"));
    } catch (error) {
      const attempt = pendingRepositoryFromError(error);
      if (attempt) {
        // This can be an older attempt not shown in the current status.
        // Keep the checkbox unchanged; the user must opt into resuming it.
        setReportedPendingRepository(attempt);
        return;
      }
      // Learn whether a recoverable attempt was recorded without hiding the
      // original error or overwriting the name currently being edited.
      await load().catch(() => undefined);
      throw error;
    }
  });

  const commit = () => run("commit", async () => {
    if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
    const tag = commitTag.trim();
    const result = await api<GitCommitResult & { status: ProjectGitStatus }>(`/api/projects/${project.id}/git/commit`, {
      method: "POST", body: JSON.stringify({ message: commitMessage, tag: tag || undefined })
    });
    setStatus(result.status);
    setCommits((current) => current === null ? null : [result.commit, ...current.filter((item) => item.sha !== result.commit.sha)].slice(0, 100));
    setCommitMessage("");
    setCommitTag("");
    setDiff(null);
    if (result.tagFailed) {
      setError(t("git.tagCreationFailed", { tag: result.tagFailed }));
      return;
    }
    const commitNotice = result.status.remoteUrl && result.status.ahead > 0
      ? t("git.committedPending", { count: result.status.ahead }) : t("git.committed");
    setNotice(tag ? `${commitNotice} ${t("git.tagCreated", { tag })}` : commitNotice);
  }, undefined, t("git.commitFailed"));

  const push = () => run("push", async () => {
    if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
    const result = await api<{ status: ProjectGitStatus }>(`/api/projects/${project.id}/git/push`, { method: "POST" });
    setStatus(result.status);
  }, t("git.pushed"), t("git.pushFailed"));

  const showDiff = (revision?: string) => run("diff", async () => {
    if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
    const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
    const result = await api<GitDiffResult>(`/api/projects/${project.id}/git/diff${query}`);
    setDiff({ ...result, revision });
  });

  const toggleDiff = (revision?: string) => {
    if (diff && diff.revision === revision) {
      setDiff(null);
      setDiffFullscreen(false);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void showDiff(revision);
  };

  const toggleDiffFullscreen = async () => {
    if (diffFullscreen) {
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
      setDiffFullscreen(false);
      return;
    }
    const section = diffSectionRef.current;
    if (section?.requestFullscreen) {
      try { await section.requestFullscreen(); } catch { /* Fall back to the CSS fullscreen layout. */ }
    }
    setDiffFullscreen(true);
  };

  const checkout = () => {
    const target = checkoutTarget;
    if (!target) return;
    setCheckoutTarget(null);
    void run("checkout", async () => {
      if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
      await api(`/api/projects/${project.id}/git/checkout`, {
        method: "POST", body: JSON.stringify({ revision: target === "branch" ? null : target.sha, force: forceCheckout })
      });
      window.location.reload();
    });
  };

  const discardChanges = () => {
    setDiscardOpen(false);
    void run("discard", async () => {
      if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
      await api(`/api/projects/${project.id}/git/discard`, { method: "POST" });
      window.location.reload();
    });
  };

  const loading = busy === "load" && !status;
  const workingDiffOpen = diff !== null && diff.revision === undefined;
  return <><Modal open={open} extraWide className={diffFullscreen ? "git-dialog-modal-fullscreen" : undefined} title={t("git.title")} description={t("git.description")} onOpenChange={onOpenChange}
    footer={<button onClick={() => onOpenChange(false)}>{t("common.close")}</button>}>
    <div className="git-dialog">
      {loading && <div className="git-loading"><LoaderCircle className="spin" size={22} />{t("common.loading")}</div>}
      {error && <p className="git-message error" role="alert">{error}</p>}
      {notice && <p className="git-message success" role="status"><GitBranch size={14} />{notice}</p>}
      {status && <>
        <div className="share-scope-tabs" role="tablist" aria-label={t("git.title")}>
          {(["project", "history"] as const).map((item) => <button key={item} ref={item === "history" ? historyTabRef : undefined} type="button" role="tab" aria-selected={tab === item} disabled={Boolean(busy)} onClick={() => { setTab(item); setDiff(null); setDiffFullscreen(false); if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); }}>{t(item === "project" ? "git.projectTab" : "git.history")}</button>)}
        </div>
        {tab === "project" && <>
        <section className="git-section git-local-section">
          <div className="git-local-header">
            <div className="git-section-heading"><FolderGit2 size={16} aria-hidden="true" /><strong>{t("git.localRepository")}</strong></div>
            <span className={`git-local-status${status.initialized ? " is-managed" : ""}`} role="status">
              {t(status.initialized ? "git.localReady" : "git.localPending")}
            </span>
          </div>
          {!status.initialized && <div className="git-local-setup">
            <p className="git-account-guidance">{t("git.initializeHint")}</p>
            <button type="button" className="git-primary-action" disabled={Boolean(busy)} onClick={initialize}>
              {busy === "init" ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}{t("git.initialize")}
            </button>
          </div>}
        </section>

        {status.initialized && <section className="git-section">
          <div className="git-section-heading"><GitCommitHorizontal size={16} /><div><div className="git-section-title"><strong>{t(status.remoteUrl ? "git.commitAndPush" : "git.localCommits")}</strong><InfoPopover label={t("git.commandsInfo")} content={<GitCommandsHelp hasCommit={Boolean(status.latestCommit)} hasRemote={Boolean(status.remoteUrl)} />} /></div><small className="git-identity-line">{status.branch
            ? <>{t("git.identityPrefix")}{" "}<span className="git-identity-name">{status.commitIdentity.name}</span>{" <"}<span className="git-identity-email">{status.commitIdentity.email}</span>{">"}</>
            : t(status.defaultBranch ? "git.detachedHead" : "git.backupBranchMissing")}</small></div></div>
          <p className="git-backup-status">
            <strong><GitBranch size={14} aria-hidden="true" />{status.branch ?? t("git.detachedAt", { revision: status.latestCommit?.shortSha ?? "HEAD" })}</strong>
            <span><span aria-hidden="true">·</span>{status.dirty ? t("git.changedFiles", { count: status.changedFiles }) : t("git.clean")}</span>
            {status.branch && status.remoteUrl && <span><span aria-hidden="true">·</span>{t("git.pendingPush", { count: status.ahead })}</span>}
          </p>
          <div className="git-commit-fields">
            <label className="form-field git-commit-message">{t("git.commitMessage")}<textarea rows={3} value={commitMessage} placeholder={t("git.commitPlaceholder")} disabled={busy === "commit"} onChange={(event) => setCommitMessage(event.target.value)} /></label>
            <label className="form-field git-commit-tag">{t("git.commitTag")}<input value={commitTag} placeholder="v1.0.0" maxLength={MAX_GIT_TAG_BYTES} spellCheck={false} autoCapitalize="none" autoComplete="off" disabled={busy === "commit"} onChange={(event) => setCommitTag(event.target.value)} /></label>
          </div>
          <div className="git-action-row">
            <button type="button" aria-pressed={workingDiffOpen} className={workingDiffOpen ? "is-active" : undefined} disabled={Boolean(busy) || (!status.dirty && !workingDiffOpen)} onClick={() => toggleDiff()}>
              {busy === "diff" ? <LoaderCircle className="spin" size={14} /> : workingDiffOpen ? <EyeOff size={14} /> : <Eye size={14} />}{t("git.workingDiff")}
            </button>
            <button type="button" title={!status.dirty ? t("git.noChangesToCommit") : undefined} disabled={Boolean(busy) || !status.branch || !status.dirty || !commitMessage.trim()} onClick={commit}>
              {busy === "commit" ? <LoaderCircle className="spin" size={14} /> : <GitCommitHorizontal size={14} />}{t("git.commit")}
            </button>
            {status.remoteUrl && <button type="button" disabled={Boolean(busy) || !status.branch || !status.tokenConfigured || !status.latestCommit || status.ahead === 0} onClick={push}>
              {busy === "push" ? <LoaderCircle className="spin" size={14} /> : <CloudUpload size={14} />}{t("git.push")}
            </button>}
            {!status.branch && status.defaultBranch && <button type="button" disabled={Boolean(busy)} onClick={() => { setForceCheckout(false); setCheckoutTarget("branch"); }}><GitBranch size={14} />{t("git.returnToBranch", { branch: status.defaultBranch })}</button>}
          </div>
        </section>}

        <section className="git-section">
          <button className="git-section-toggle" type="button" aria-expanded={authenticationExpanded} onClick={() => setAuthenticationExpanded((current) => !current)}><span className="git-section-heading"><GitHubIcon size={16} /><span><strong>{t("git.authentication")}</strong><small>{status.tokenConfigured ? t("git.connectedAs", { login: status.githubLogin }) : t("git.authenticationHint")}</small></span></span>{authenticationExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</button>
          {authenticationExpanded && <div className="git-section-content">
            <p className="git-account-guidance">{status.tokenConfigured ? t("git.accountTokenManaged", { login: status.githubLogin }) : t("git.accountTokenMissing")}</p>
            <a className="git-account-settings-link" href={integrationPath("github")} target="_blank" rel="noopener noreferrer"
              onClick={() => { openedAccountSettings.current = true; }}>
              {t("integrations.manageGitHub")}<ExternalLink size={13} aria-hidden />
            </a>
          </div>}
        </section>

        <section className="git-section">
          <button className="git-section-toggle" type="button" aria-expanded={repositoryExpanded} onClick={() => setRepositoryExpanded((current) => !current)}><span className="git-section-heading"><CloudUpload size={16} /><span><strong>{t("git.repository")}</strong><small>{status.remoteUrl ? status.repositoryName ?? status.remoteUrl : t("git.remoteNotConfigured")}</small></span></span>{repositoryExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</button>
          {repositoryExpanded && <div className="git-section-content">{status.remoteUrl ? <div className="git-repository-card"><strong>{status.repositoryName ?? t("git.origin")}</strong>{status.repositoryHtmlUrl && <a href={status.repositoryHtmlUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />{t("git.openGitHub")}</a>}</div> : <>
              {!status.initialized && status.tokenConfigured && <p className="git-account-guidance">{t("git.remoteInitializesLocal")}</p>}
              <label className="form-field">{t("git.repositoryName")}<input value={repositoryName} onChange={(event) => setRepositoryName(event.target.value)} /></label>
              <label className="checkbox-field"><input type="checkbox" checked={isPrivate} onChange={(event) => setIsPrivate(event.target.checked)} />{t("git.privateRepository")}</label>
              {visibilityConflict && <p className="warning" role="alert"><AlertTriangle size={15} aria-hidden="true" />
                <span>{t(visibilityConflict.isPrivate ? "git.pendingPrivateRepository" : "git.pendingPublicRepository",
                  { name: visibilityConflict.name })}</span></p>}
              <button className="git-primary-action" disabled={Boolean(busy) || Boolean(visibilityConflict) || !status.tokenConfigured || !repositoryName.trim()} onClick={createRepository}>{busy === "repository" ? <LoaderCircle className="spin" size={14} /> : <GitHubIcon size={14} />}{t(pending ? "git.retryRepositorySetup" : "git.createRepository")}</button>
            </>}</div>}
        </section>

        </>}

        {diff && <section ref={diffSectionRef} className={`git-section git-diff-section${diffFullscreen ? " is-fullscreen" : ""}`}>
          <div className="git-diff-heading">
            <div className="git-section-heading"><GitCompareArrows size={16} /><div><strong>{t("git.diffTitle")}</strong><small>{diff.title}{diff.truncated ? ` · ${t("git.diffTruncated")}` : ""}{diff.omittedUntrackedFiles > 0 ? ` · ${t("git.diffOmittedUntrackedFiles", { count: diff.omittedUntrackedFiles })}` : ""}</small></div></div>
            <div className="git-diff-controls">
              <div className="git-diff-font-controls" role="group" aria-label={t("git.diffFontSize")}><button type="button" className="git-diff-font-button" disabled={diffFontSize <= 8} title={t("git.diffFontDecrease")} aria-label={t("git.diffFontDecrease")} onClick={() => setDiffFontSize((current) => Math.max(8, current - 1))}><Minus size={14} /></button><span className="git-diff-font-value" aria-live="polite">{diffFontSize}px</span><button type="button" className="git-diff-font-button" disabled={diffFontSize >= 24} title={t("git.diffFontIncrease")} aria-label={t("git.diffFontIncrease")} onClick={() => setDiffFontSize((current) => Math.min(24, current + 1))}><Plus size={14} /></button></div>
              <button type="button" className="git-diff-fullscreen" title={diffFullscreen ? t("git.exitFullscreenDiff") : t("git.fullscreenDiff")} aria-label={diffFullscreen ? t("git.exitFullscreenDiff") : t("git.fullscreenDiff")} onClick={() => void toggleDiffFullscreen()}>{diffFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
            </div>
          </div>
          <GitDiffView content={diff.diff} empty={t("git.noChanges")} fontSize={diffFontSize} />
          {workingDiffOpen && status.latestCommit && !diffFullscreen && <div className="git-diff-actions">
            <button type="button" className="git-discard-button" title={!status.restorable ? t("git.noChangesToDiscard") : undefined} disabled={Boolean(busy) || !status.restorable} onClick={() => setDiscardOpen(true)}>
              <RotateCcw size={14} />{t("git.discardChanges")}
            </button>
          </div>}
        </section>}

        {tab === "history" && <section className="git-section">
          <div className="git-history-header">
            <div className="git-section-heading"><GitBranch size={16} /><div><strong>{t("git.history")}</strong><small>{t("git.historyHint")}</small></div></div>
            <button ref={diffPdfTrigger} type="button" className="history-snapshot-diff-action" disabled={Boolean(busy) || !canCompareTags}
              title={(!gitInitialized || diffTags !== null) && !canCompareTags ? t("git.diffPdf.notEnoughTags") : undefined}
              onClick={() => { setDiffPdf("open"); refreshDiffTags(); }}><GitCompareArrows size={14} aria-hidden />{t("history.snapshotDiff.title")}</button>
          </div>
          {diffTagsError && !diffPdf && <div className="git-history-error">
            <p className="git-message error" role="alert">{diffTagsError}</p>
            <button type="button" onClick={refreshDiffTags}>{t("common.retry")}</button>
          </div>}
          {!canLoadHistory || commits?.length === 0 ? <p className="muted git-history-empty">{t("git.noCommits")}</p>
            : historyError ? <div className="git-history-error">
              <p className="git-message error" role="alert">{historyError}</p>
              <button type="button" onClick={() => { setHistoryError(""); setHistoryRetry((current) => current + 1); }}>{t("common.retry")}</button>
            </div> : commits === null ? <div className="git-loading" role="status"><LoaderCircle className="spin" size={18} aria-hidden="true" />{t("common.loading")}</div>
            : <div className="git-history">{commits.map((commitItem) => {
            const diffOpen = diff?.revision === commitItem.sha;
            return <article key={commitItem.sha}><code>{commitItem.shortSha}</code><div><strong>{commitItem.message}</strong><small>{commitItem.authorName} · {formatDateTime(commitItem.authoredAt, i18n.resolvedLanguage)}</small>
              {Boolean(commitItem.tags?.length) && <ul className="git-history-tags" aria-label={t("git.tags")}>{commitItem.tags?.map((tag) =>
                <li key={tag}><Tag size={11} aria-hidden="true" />{tag}</li>)}</ul>}
            </div><span data-texlite-tooltip-always><button type="button" className={diffOpen ? "is-active" : undefined} title={t(diffOpen ? "git.hideCommitDiff" : "git.viewCommitDiff")} aria-label={t(diffOpen ? "git.hideCommitDiff" : "git.viewCommitDiff")} aria-pressed={diffOpen} disabled={Boolean(busy)} onClick={() => toggleDiff(commitItem.sha)}>{diffOpen ? <EyeOff size={14} /> : <Eye size={14} />}</button><button type="button" title={t("git.checkoutVersion")} disabled={Boolean(busy)} onClick={() => { setForceCheckout(false); setCheckoutTarget(commitItem); }}><Undo2 size={14} /></button></span></article>;
          })}</div>}
        </section>}
      </>}
    </div>
  </Modal>{open && diffPdf && <GitTagDiffDialog open={diffPdf === "open"} projectId={project.id}
    tags={diffTags} listError={diffTagsError} onRetry={refreshDiffTags} onClose={() => setDiffPdf("closing")}
    onCloseAutoFocus={(event) => {
      event.preventDefault();
      setDiffPdf(null);
      const trigger = diffPdfTrigger.current;
      (trigger && !trigger.disabled ? trigger : historyTabRef.current)?.focus({ preventScroll: true });
    }} />}
  <Modal open={Boolean(checkoutTarget)} title={checkoutTarget === "branch" ? t("git.returnTitle") : t("git.checkoutTitle")}
    description={checkoutTarget === "branch" ? t("git.returnDescription", { branch: status?.defaultBranch ?? "" }) : t("git.checkoutDescription", { revision: checkoutTarget?.shortSha ?? "", message: checkoutTarget?.message ?? "" })}
    onOpenChange={(next) => { if (!next) setCheckoutTarget(null); }} footer={<><button onClick={() => setCheckoutTarget(null)}>{t("common.cancel")}</button><button className={forceCheckout ? "danger" : "primary"} onClick={checkout}>{t("git.checkout")}</button></>}>
    <label className="git-force-checkout"><input type="checkbox" checked={forceCheckout} onChange={(event) => setForceCheckout(event.target.checked)} /><span><strong>{t("git.forceCheckout")}</strong><small>{t("git.forceCheckoutDescription")}</small></span></label>
  </Modal><Modal open={discardOpen} title={t("git.discardTitle")} description={t("git.discardDescription")}
    onOpenChange={setDiscardOpen} footer={<><button onClick={() => setDiscardOpen(false)}>{t("common.cancel")}</button><button className="danger" onClick={discardChanges}>{t("git.discardConfirm")}</button></>}><></></Modal>
  </>;
}

function GitCommandsHelp({ hasCommit, hasRemote }: { hasCommit: boolean; hasRemote: boolean }) {
  const { t } = useTranslation();
  return <ul className="git-command-help">
    <li><strong>{t("git.commit")}</strong>
      <code><b>git add</b> --all{"\n"}<b>git commit</b> -m "…"</code>
      <p>{t("git.commandsLocalOnly")}</p>
    </li>
    <li><strong>{t("git.commitTag")}</strong>
      <code><b>git tag</b> -a &lt;tag&gt; -m "…"</code>
    </li>
    {hasRemote && <li><strong>{t("git.push")}</strong>
      <code><b>git push</b> --follow-tags --set-upstream origin HEAD:refs/heads/&lt;branch&gt;</code>
    </li>}
    <li><strong>{t("git.workingDiff")}</strong>
      <code><b>git diff</b> --no-ext-diff --unified=3 {hasCommit ? "HEAD" : "<empty-tree>"} --</code>
      {!hasCommit && <p>{t("git.commandsEmptyTree")}</p>}
      <p>{t("git.commandsUntrackedDiff")}</p>
      <code><b>git diff</b> --no-index -- /dev/null &lt;file&gt;</code>
    </li>
    <li><strong>{t("git.discardChanges")}</strong>
      <code><b>git restore</b> --source=HEAD --staged --worktree -- .</code>
      <p>{t("git.commandsRestoreHint")}</p>
    </li>
  </ul>;
}

function GitDiffView({ content, empty, fontSize }: { content: string; empty: string; fontSize: number }) {
  if (!content.trim()) return <div className="git-diff-empty">{empty}</div>;
  return <pre className="git-diff" style={{ fontSize: `${fontSize}px` }}>{content.split("\n").map((line, index) => {
    const tone = line.startsWith("+") && !line.startsWith("+++") ? "addition"
      : line.startsWith("-") && !line.startsWith("---") ? "deletion"
        : line.startsWith("@@") ? "hunk" : line.startsWith("diff ") ? "header" : "";
    return <span className={tone} key={index}>{line}{"\n"}</span>;
  })}</pre>;
}

function suggestedRepositoryName(name: string): string {
  return name.trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9._-]/g, "-").replace(/-+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 100) || "texlite-project";
}
