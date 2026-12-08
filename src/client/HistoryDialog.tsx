import { formatBytes } from "./formatBytes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckCircle2, ChevronDown, ChevronRight, Clock3, EyeClosed, FileClock, FileCode2, FileText, GitCompareArrows, HardDrive, ListChecks,
  LoaderCircle, Maximize2, Minus, Plus, RotateCcw, Tag, Trash2
} from "lucide-react";
import { ApiError, api, isAbortError } from "./api";
import { ConfirmDialog, Modal } from "./Dialog";
import { formatCommitTime, formatVersionTitle, generateUnifiedDiff } from "./diff";
import type { HistoryPage, HistoryStats, HistoryVersion, HistoryVersionDetail, Project } from "./types";
import { historyDiffCandidate } from "../shared/historyTracking";
import { isDrawioFile } from "../shared/drawio";
import { HistoryFilesManager } from "./HistoryFilesManager";
import { formatDateTime } from "./dateTime";
import { useSuccessNotice } from "./SuccessNotice";
import { snapshotAttribution } from "./agentAttribution";
import { historyTimeline, localDayKey, mergeNewestHistoryPage } from "./historyTimeline";
import { InfoPopover } from "./InfoPopover";
import { SaveButton } from "./SaveButton";
import { errorMessage } from "./errors";
import { SnapshotDiffDialog } from "./SnapshotDiffDialog";

interface HistoryComparison {
  path: string;
  historical: string;
  comparison: string;
  historicalExists: boolean;
  comparisonExists: boolean;
  against: string;
  previousVersion: HistoryVersion | null;
}

type RestoreTarget = {
  versionId: string;
  snapshotHash: string;
} & ({ kind: "project"; scoped?: boolean } | { kind: "file"; path: string });

const HISTORY_PAGE_SIZE = 100;
/** Collaborators' saves and agent writes add snapshots while the dialog is open. */
const HISTORY_REFRESH_MS = 15_000;

function historyPageUrl(projectId: string, namedOnly: boolean, before?: string): string {
  const query = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) });
  if (namedOnly) query.set("namedOnly", "1");
  if (before) query.set("before", before);
  return `/api/projects/${projectId}/history?${query}`;
}

export function HistoryDialog({ open, project, onOpenChange, onBeforeMutation }: {
  open: boolean;
  project: Project;
  onOpenChange: (open: boolean) => void;
  onBeforeMutation: () => Promise<boolean>;
}) {
  const savedNotice = useSuccessNotice();
  const { t, i18n } = useTranslation();
  const [versions, setVersions] = useState<HistoryVersion[]>([]);
  const [stats, setStats] = useState<HistoryStats | null>(null);
  const [hasNamedSnapshotPair, setHasNamedSnapshotPair] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [loadedDetail, setDetail] = useState<HistoryVersionDetail | null>(null);
  const detail = loadedDetail?.version.id === selectedId ? loadedDetail : null;
  const [selectedPath, setSelectedPath] = useState("");
  const [comparison, setComparison] = useState<HistoryComparison | null>(null);
  const [comparisonRevision, setComparisonRevision] = useState(0);
  const [diffMode, setDiffMode] = useState<"commit" | "current">("commit");
  const [diffFontSize, setDiffFontSize] = useState(11);
  const [diffReader, setDiffReader] = useState<{ projectId: string; versionId: string; path: string; inlineHeight?: number } | null>(null);
  const [label, setLabel] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HistoryVersion | "all" | null>(null);
  const [busy, setBusy] = useState("");
  const [namedOnly, setNamedOnly] = useState(false);
  const [loadingTimeline, setLoadingTimeline] = useState(true);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [manageFiles, setManageFiles] = useState(false);
  const [pdfDiffAnchor, setPdfDiffAnchor] = useState<{ projectId: string; version: HistoryVersion } | null>(null);
  const [pdfDiffOpen, setPdfDiffOpen] = useState(false);
  const pdfDiffTrigger = useRef<HTMLButtonElement>(null);
  const [timelineRevision, setTimelineRevision] = useState(0);
  /**
   * Versions whose folded autosave run is open. A run is open while any of its
   * members is listed, so it stays open when newer or older saves join it.
   */
  const [openRunMembers, setOpenRunMembers] = useState<ReadonlySet<string>>(() => new Set());
  /** Counts completed first-page loads, so a fresh list opens the selected run once. */
  const [loadGeneration, setLoadGeneration] = useState(0);
  const diffReaderTrigger = useRef<HTMLButtonElement>(null);
  const diffScrollRef = useRef<HTMLPreElement>(null);
  const diffScrollToRestore = useRef<{ top: number; left: number } | null>(null);
  const attachDiffScroll = useCallback((node: HTMLPreElement | null) => {
    diffScrollRef.current = node;
    if (node && diffScrollToRestore.current) {
      node.scrollTop = diffScrollToRestore.current.top;
      node.scrollLeft = diffScrollToRestore.current.left;
      diffScrollToRestore.current = null;
    }
  }, []);
  const rememberDiffScroll = () => {
    const node = diffScrollRef.current;
    diffScrollToRestore.current = node ? { top: node.scrollTop, left: node.scrollLeft } : null;
  };
  const timelineScrollRef = useRef<HTMLElement>(null);
  const olderPageAbortRef = useRef<AbortController | null>(null);
  const snapshotRefreshAbortRef = useRef<AbortController | null>(null);
  const selectedIdRef = useRef(selectedId);
  const projectIdRef = useRef(project.id);
  const preserveErrorForComparisonRef = useRef(false);
  const retentionRefreshRef = useRef<number | null>(null);

  const busyRef = useRef(false);
  const detailRef = useRef<HistoryVersionDetail | null>(null);
  const versionsRef = useRef(versions);
  versionsRef.current = versions;
  selectedIdRef.current = selectedId;
  projectIdRef.current = project.id;
  detailRef.current = detail;

  const canRestore = project.permission !== "read";
  const isOwner = project.permission === "owner";
  const controlsBusy = Boolean(busy) || loadingTimeline || loadingOlder;
  busyRef.current = controlsBusy;

  useEffect(() => {
    if (!open) {
      setPdfDiffOpen(false);
      setPdfDiffAnchor(null);
    }
  }, [open]);

  useEffect(() => {
    savedNotice.clear();
    setOpenRunMembers(new Set());
    if (!open) {
      setManageFiles(false);
      snapshotRefreshAbortRef.current?.abort();
      snapshotRefreshAbortRef.current = null;
      if (retentionRefreshRef.current !== null) window.clearTimeout(retentionRefreshRef.current);
      retentionRefreshRef.current = null;
      olderPageAbortRef.current?.abort();
      olderPageAbortRef.current = null;
      setLoadingOlder(false);
      return;
    }
    olderPageAbortRef.current?.abort();
    olderPageAbortRef.current = null;
    snapshotRefreshAbortRef.current?.abort();
    snapshotRefreshAbortRef.current = null;
    const controller = new AbortController();
    setLoadingTimeline(true); setError(""); setNextCursor(null); setLoadingOlder(false);
    setHasNamedSnapshotPair(false);
    void api<HistoryPage>(historyPageUrl(project.id, namedOnly), { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setVersions(result.versions);
        setStats(result.stats);
        setHasNamedSnapshotPair(result.hasNamedSnapshotPair);
        setNextCursor(result.nextCursor);
        setSelectedId((current) => result.versions.some((version) => version.id === current) ? current : result.versions[0]?.id ?? "");
        setLoadGeneration((value) => value + 1);
      })
      .catch((reason) => {
        if (controller.signal.aborted || isAbortError(reason)) return;
        setVersions([]); setSelectedId(""); setError(errorMessage(reason));
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingTimeline(false); });
    return () => controller.abort();
  }, [open, project.id, timelineRevision, namedOnly]);

  useEffect(() => () => {
    olderPageAbortRef.current?.abort();
    olderPageAbortRef.current = null;
    snapshotRefreshAbortRef.current?.abort();
    snapshotRefreshAbortRef.current = null;
    if (retentionRefreshRef.current !== null) window.clearTimeout(retentionRefreshRef.current);
  }, [project.id]);

  useEffect(() => {
    snapshotRefreshAbortRef.current?.abort();
    snapshotRefreshAbortRef.current = null;
    savedNotice.clear();
  }, [selectedId]);

  const loadOlder = async () => {
    const cursor = nextCursor;
    if (!cursor || controlsBusy) return;
    olderPageAbortRef.current?.abort();
    const controller = new AbortController();
    olderPageAbortRef.current = controller;
    setLoadingOlder(true); setError("");
    try {
      const result = await api<HistoryPage>(historyPageUrl(project.id, namedOnly, cursor), { signal: controller.signal });
      if (controller.signal.aborted) return;
      setVersions((current) => {
        const loaded = new Set(current.map((version) => version.id));
        return [...current, ...result.versions.filter((version) => !loaded.has(version.id))];
      });
      setStats(result.stats);
      setHasNamedSnapshotPair(result.hasNamedSnapshotPair);
      setNextCursor(result.nextCursor);
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason)) setError(errorMessage(reason));
    } finally {
      if (olderPageAbortRef.current === controller) {
        olderPageAbortRef.current = null;
        setLoadingOlder(false);
      }
    }
  };

  useEffect(() => {
    if (!open || !selectedId) { setDetail(null); return; }
    const controller = new AbortController();
    setBusy("detail"); setDetail(null); setComparison(null); setError("");
    void api<HistoryVersionDetail>(`/api/projects/${project.id}/history/${selectedId}`, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setDetail(result);
      setLabel(result.version.label ?? "");
      const preferred = result.version.changedPaths.find((filePath) => result.files.some((file) => file.path === filePath)) ?? "";
      setSelectedPath(preferred);
    }).catch((reason) => { if (!controller.signal.aborted && !isAbortError(reason)) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setBusy((current) => current === "detail" ? "" : current); });
    return () => controller.abort();
  }, [open, project.id, selectedId]);

  const changedFiles = useMemo(() => {
    if (!detail) return [];
    const set = new Set(detail.version.changedPaths);
    return detail.files.filter((file) => set.has(file.path));
  }, [detail]);
  const previousVersion = comparison?.previousVersion ?? null;
  const addedFile = diffMode === "commit" && previousVersion && comparison?.historicalExists && comparison.comparisonExists === false;
  const emptyComparisonMessage = diffMode === "commit"
    ? addedFile ? "history.emptyFileAdded"
      : comparison?.historicalExists === false ? "history.fileDeleted"
        : !previousVersion ? "history.emptyFileNoPrevious" : "history.noDifferencesInCommit"
    : comparison?.comparisonExists === false ? "history.fileMissingFromCurrent"
      : comparison?.historicalExists === false ? "history.fileDeleted" : "history.noDifferences";
  const selectedFile = changedFiles.find((file) => file.path === selectedPath);
  const canCompareSelectedFile = Boolean(selectedFile && historyDiffCandidate(selectedPath) && selectedFile.textContent !== false);
  const selectedFileDeleted = selectedFile?.deleted === true;
  const selectedDiagram = isDrawioFile(selectedPath);
  const fullscreenDiff = open && canCompareSelectedFile && diffReader?.projectId === project.id
    && diffReader.versionId === selectedId && diffReader.path === selectedPath ? diffReader : null;

  useEffect(() => {
    if (diffReader && !fullscreenDiff) {
      diffScrollToRestore.current = null;
      setDiffReader(null);
    }
  }, [diffReader, fullscreenDiff]);

  useEffect(() => {
    if (!open || !selectedId || !selectedPath || !canCompareSelectedFile) {
      preserveErrorForComparisonRef.current = false;
      setComparison(null);
      setBusy((current) => current === "compare" ? "" : current);
      return;
    }
    const controller = new AbortController();
    setComparison(null);
    setBusy("compare");
    const preserveError = preserveErrorForComparisonRef.current;
    preserveErrorForComparisonRef.current = false;
    if (!preserveError) setError("");
    const againstParam = diffMode === "commit"
      ? "&against=__previous__"
      : "";
    void api<HistoryComparison>(
      `/api/projects/${project.id}/history/${selectedId}/file?path=${encodeURIComponent(selectedPath)}${againstParam}`,
      { signal: controller.signal }
    )
      .then((res) => {
        if (!controller.signal.aborted) setComparison(res);
      })
      .catch((reason) => {
        if (!controller.signal.aborted && !isAbortError(reason)) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy((current) => (current === "compare" ? "" : current));
      });
    return () => controller.abort();
  }, [open, project.id, selectedId, selectedPath, canCompareSelectedFile, diffMode, comparisonRevision]);

  const refreshSnapshot = async (versionId: string, preserveError = false): Promise<boolean> => {
    const projectId = project.id;
    snapshotRefreshAbortRef.current?.abort();
    const controller = new AbortController();
    snapshotRefreshAbortRef.current = controller;
    try {
      const refreshed = await api<HistoryVersionDetail>(`/api/projects/${projectId}/history/${versionId}`, { signal: controller.signal });
      if (controller.signal.aborted || projectIdRef.current !== projectId || selectedIdRef.current !== versionId) return false;
      setDetail(refreshed);
      setLabel(refreshed.version.label ?? "");
      setSelectedPath((current) => refreshed.version.changedPaths.includes(current) && refreshed.files.some((file) => file.path === current)
        ? current
        : refreshed.version.changedPaths.find((filePath) => refreshed.files.some((file) => file.path === filePath)) ?? "");
      setComparison(null);
      if (preserveError) preserveErrorForComparisonRef.current = true;
      setComparisonRevision((current) => current + 1);
      setVersions((current) => current.map((version) => version.id === refreshed.version.id ? refreshed.version : version));
      return true;
    } finally {
      if (snapshotRefreshAbortRef.current === controller) snapshotRefreshAbortRef.current = null;
    }
  };

  // Keep the timeline current while the dialog stays open, without moving the
  // user's selection or dropping older pages they loaded.
  useEffect(() => {
    if (!open) return;
    let request: AbortController | null = null;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || request || busyRef.current) return;
      const controller = new AbortController();
      request = controller;
      void api<HistoryPage>(historyPageUrl(project.id, namedOnly), { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted || busyRef.current) return;
          setStats(page.stats);
          setHasNamedSnapshotPair(page.hasNamedSnapshotPair);
          const merged = mergeNewestHistoryPage(versionsRef.current, page.versions, page.nextCursor);
          setVersions(merged.versions);
          if (merged.nextCursor !== undefined) setNextCursor(merged.nextCursor);
          if (namedOnly) {
            setSelectedId((current) => merged.versions.some((version) => version.id === current) ? current : merged.versions[0]?.id ?? "");
          }
          const selected = page.versions.find((version) => version.id === selectedIdRef.current);
          if (selected && detailRef.current?.version.id === selected.id && detailRef.current.version.snapshotHash !== selected.snapshotHash) {
            void refreshSnapshot(selected.id).catch(() => undefined);
          }
        })
        .catch(() => undefined)
        .finally(() => { if (request === controller) request = null; });
    }, HISTORY_REFRESH_MS);
    return () => { window.clearInterval(timer); request?.abort(); };
  }, [open, project.id, namedOnly]);

  const removeListedVersion = (versionId: string) => {
    const remaining = versionsRef.current.filter((version) => version.id !== versionId);
    setVersions(remaining);
    if (selectedIdRef.current === versionId) {
      setSelectedId(remaining[0]?.id ?? "");
      setDetail(null); setComparison(null);
    }
    if (remaining.length === 0 && nextCursor) setTimelineRevision((revision) => revision + 1);
  };

  const saveLabel = async () => {
    if (!detail) return;
    setBusy("label"); setError("");
    savedNotice.clear();
    try {
      const result = await api<Pick<HistoryPage, "stats" | "hasNamedSnapshotPair"> & { version: HistoryVersion; removed: boolean; retentionScheduled: boolean; retentionRefreshAfterMs: number }>(`/api/projects/${project.id}/history/${detail.version.id}`, {
        method: "PATCH", body: JSON.stringify({ label: label.trim() || null, snapshotHash: detail.version.snapshotHash })
      });
      if (result.removed || (namedOnly && !result.version.label)) {
        removeListedVersion(result.version.id);
      } else {
        setDetail((current) => current?.version.id === result.version.id ? { ...current, version: result.version } : current);
        setVersions((current) => current.map((version) => version.id === result.version.id ? result.version : version));
      }
      setStats(result.stats);
      setHasNamedSnapshotPair(result.hasNamedSnapshotPair);
      savedNotice.show(result.version.id);
      if (result.retentionScheduled) {
        if (retentionRefreshRef.current !== null) window.clearTimeout(retentionRefreshRef.current);
        retentionRefreshRef.current = window.setTimeout(() => {
          retentionRefreshRef.current = null;
          void api<HistoryPage>(`/api/projects/${project.id}/history?limit=1`).then((page) => {
            // Retention runs asynchronously. Refresh only capacity here so a
            // delayed cleanup never discards the user's loaded pages or moves
            // them away from the snapshot they chose to inspect.
            setStats(page.stats);
            setHasNamedSnapshotPair(page.hasNamedSnapshotPair);
          }).catch(() => undefined);
        }, result.retentionRefreshAfterMs);
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === "HISTORY_VERSION_CHANGED") {
        try {
          if (!(await refreshSnapshot(detail.version.id, true))) return;
        } catch (refreshReason) {
          if (isAbortError(refreshReason)) return;
          setError(errorMessage(refreshReason));
          return;
        }
      }
      setError(errorMessage(reason));
    }
    finally { setBusy(""); }
  };

  const removeHistory = async () => {
    const target = deleteTarget;
    if (!target) return;
    setDeleteTarget(null); setBusy("delete"); setError("");
    try {
      if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
      const endpoint = target === "all"
        ? `/api/projects/${project.id}/history`
        : `/api/projects/${project.id}/history/${target.id}`;
      const result = await api<Pick<HistoryPage, "stats" | "hasNamedSnapshotPair"> & { ok: true }>(endpoint, { method: "DELETE" });
      setStats(result.stats);
      setHasNamedSnapshotPair(result.hasNamedSnapshotPair);
      if (target === "all") {
        setVersions([]); setSelectedId(""); setDetail(null); setComparison(null); setNextCursor(null);
      } else {
        // Deleting a snapshot can also remove an identical successor or
        // change its recorded paths. Reload the list instead of dropping one row.
        setTimelineRevision((revision) => revision + 1);
      }
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(""); }
  };

  const restore = async () => {
    const target = restoreTarget;
    if (!target) return;
    setRestoreTarget(null); setBusy("restore"); setError("");
    try {
      if (!(await onBeforeMutation())) throw new Error(t("errors.collaborationUnavailable"));
      await api(`/api/projects/${project.id}/history/${target.versionId}/restore`, {
        method: "POST", body: JSON.stringify(target.kind === "project"
          ? { snapshotHash: target.snapshotHash }
          : { path: target.path, snapshotHash: target.snapshotHash })
      });
      window.location.reload();
    } catch (reason) {
      // Autosaves within a short window intentionally reuse their timeline
      // item. If its manifest changed after this dialog was opened, reload it
      // here instead of restoring data the user has not inspected.
      if (reason instanceof ApiError && reason.code === "HISTORY_VERSION_CHANGED") {
        try {
          if (!(await refreshSnapshot(target.versionId, true))) {
            setBusy("");
            return;
          }
        } catch (refreshReason) {
          if (isAbortError(refreshReason)) {
            setBusy("");
            return;
          }
          setError(errorMessage(refreshReason));
          setBusy("");
          return;
        }
      }
      setError(errorMessage(reason));
      setBusy("");
    }
  };

  const timeline = useMemo(() => historyTimeline(versions, localDayKey), [versions]);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  // Open the folded run that holds a newly selected snapshot, or the selected
  // one after a fresh load. Later list updates (older pages, renames) leave a
  // run the user collapsed alone.
  useEffect(() => {
    const holdsSelection = timelineRef.current.some((item) => item.kind === "autosaves"
      && item.versions.some((version) => version.id === selectedId));
    if (holdsSelection) setOpenRunMembers((current) => current.has(selectedId) ? current : new Set(current).add(selectedId));
  }, [selectedId, loadGeneration]);
  const renderVersion = (version: HistoryVersion, grouped: boolean) => {
    const reasonLabel = t(`history.reasons.${version.reason}`);
    const title = formatVersionTitle(version, reasonLabel, i18n.resolvedLanguage);
    const author = snapshotAttribution(version, t);
    return (
      <button type="button" className={`${version.id === selectedId ? "active" : ""}${grouped ? " history-grouped" : ""}`.trim() || undefined} key={version.id} onClick={() => setSelectedId(version.id)}>
        <span>
          <span className="history-item-heading">
            <strong title={title}>{title}</strong>
            <span className={`history-reason-badge reason-${version.reason}`}>{reasonLabel}</span>
          </span>
          <small>{formatDateTime(version.createdAt, i18n.resolvedLanguage)}</small>
          <small><span className="history-author-name" data-tooltip={version.author?.username ? `@${version.author.username}` : undefined} data-texlite-tooltip-always>{author}</span> · {t("history.changedCount", { count: version.changedPaths.length })}</small>
        </span>
      </button>
    );
  };

  const authorName = detail ? snapshotAttribution(detail.version, t) : "";

  const commitTime = detail ? formatCommitTime(detail.version.createdAt, i18n.resolvedLanguage) : "";

  const diffResult = useMemo(() => {
    if (!comparison || !detail) return { diffText: "", additions: 0, deletions: 0, hasChanges: false };
    const snapshotLabel = `${detail.version.label || t(`history.reasons.${detail.version.reason}`)} · ${commitTime}`;
    if (diffMode === "commit") {
      const oldText = comparison.comparison;
      const newText = comparison.historical;
      const oldLabel = previousVersion
        ? `${previousVersion.label || t(`history.reasons.${previousVersion.reason}`)} · ${formatCommitTime(previousVersion.createdAt, i18n.resolvedLanguage)}`
        : "/dev/null";
      return generateUnifiedDiff(comparison.path, oldText, newText, oldLabel, snapshotLabel);
    } else {
      const oldText = comparison.historical;
      const newText = comparison.comparison;
      return generateUnifiedDiff(comparison.path, oldText, newText, snapshotLabel, t("history.currentVersion"));
    }
  }, [comparison, detail, diffMode, previousVersion, commitTime, t, i18n.resolvedLanguage]);

  const detailReasonLabel = detail ? t(`history.reasons.${detail.version.reason}`) : "";
  const detailTitle = detail ? formatVersionTitle(detail.version, detailReasonLabel, i18n.resolvedLanguage) : "";

  const deleteTargetName = deleteTarget && deleteTarget !== "all"
    ? formatVersionTitle(deleteTarget, t(`history.reasons.${deleteTarget.reason}`), i18n.resolvedLanguage)
    : "";
  const restoreProjectAction = canRestore && detail
    ? <button type="button" className="history-restore-project" disabled={controlsBusy} title={t("history.restoreProjectTitle")}
      onClick={() => setRestoreTarget({ kind: "project", versionId: detail.version.id, snapshotHash: detail.version.snapshotHash, scoped: detail.scoped })}><RotateCcw size={14} />{t("history.restoreProject")}</button>
    : null;
  const restoreDescription = restoreTarget?.kind === "project"
    ? isOwner
      ? t(restoreTarget.scoped ? "history.restoreTrackedDescription" : "history.restoreProjectDescription")
      : t(restoreTarget.scoped ? "history.restoreTrackedSourcesDescription" : "history.restoreProjectSourcesDescription")
    : t("history.restoreFileDescription", { path: restoreTarget?.path ?? "" });

  const diffSummary = diffMode === "current" ? t("history.comparingCurrent")
    : addedFile ? `${t("history.fileAdded")} · ${t("history.createdAt", { time: commitTime })}`
      : previousVersion ? t("history.changedAt", { time: commitTime }) : "";
  const diffStats = diffResult.hasChanges && <span className="history-diff-stats"><span className="addition">+{diffResult.additions}</span> <span className="deletion">-{diffResult.deletions}</span></span>;
  const diffControls = <>
    <div className="history-diff-control-group">
      <div className="history-mode-toggle" role="group" aria-label={t("history.diffMode")}>
        <button type="button" className={diffMode === "commit" ? "active" : ""} aria-pressed={diffMode === "commit"}
          onClick={() => setDiffMode("commit")} title={t("history.diffModeCommitHint")}>{t("history.diffModeCommit")}</button>
        <button type="button" className={diffMode === "current" ? "active" : ""} aria-pressed={diffMode === "current"}
          onClick={() => setDiffMode("current")} title={t("history.diffModeCurrentHint")}>{t("history.diffModeCurrent")}</button>
      </div>
    </div>
    <span className="history-diff-control-divider" aria-hidden="true" />
    <div className="history-diff-control-group">
      <div className="git-diff-font-controls" role="group" aria-label={t("git.diffFontSize")}>
        <button type="button" className="git-diff-font-button" disabled={diffFontSize <= 8} title={t("git.diffFontDecrease")} aria-label={t("git.diffFontDecrease")} onClick={() => setDiffFontSize((current) => Math.max(8, current - 1))}><Minus size={14} /></button>
        <span className="git-diff-font-value" aria-live="polite">{diffFontSize}px</span>
        <button type="button" className="git-diff-font-button" disabled={diffFontSize >= 24} title={t("git.diffFontIncrease")} aria-label={t("git.diffFontIncrease")} onClick={() => setDiffFontSize((current) => Math.min(24, current + 1))}><Plus size={14} /></button>
      </div>
    </div>
  </>;
  const diffBody = !canCompareSelectedFile ? null
    : busy === "compare" && !comparison ? <div className="history-comparison-empty" role="status"><LoaderCircle className="spin" size={24} /><span>{t("common.loading")}</span></div>
      : !comparison ? <div className="history-comparison-empty"><FileText size={24} /><span>{(fullscreenDiff && error) || t("apiErrors.historyPreviewUnsupported")}</span></div>
        : !diffResult.hasChanges ? <div className="git-diff-empty history-diff-empty"><CheckCircle2 size={24} /><span>{t(emptyComparisonMessage)}</span></div>
          : <pre ref={attachDiffScroll} className="git-diff history-git-diff" tabIndex={0} aria-label={selectedPath} style={{ fontSize: `${diffFontSize}px` }}>{diffResult.diffText.split("\n").map((line, index) => {
            const tone = line.startsWith("+") && !line.startsWith("+++") ? "addition"
              : line.startsWith("-") && !line.startsWith("---") ? "deletion"
                : line.startsWith("@@") ? "hunk"
                  : line.startsWith("diff ") || line.startsWith("---") || line.startsWith("+++") ? "header" : "";
            return <span className={tone} key={index}>{line}{"\n"}</span>;
          })}</pre>;

  return <><Modal open={open} extraWide draggable className="history-dialog-modal" title={t("history.projectSnapshots")} description={t("history.description")} onOpenChange={onOpenChange}
    footer={<>
      {canRestore && <button type="button" className="history-manage-files" disabled={controlsBusy} onClick={() => setManageFiles(true)}><ListChecks size={15} aria-hidden /><span>{t("history.manageFiles")}</span></button>}
      <button type="button" className="history-close" onClick={() => onOpenChange(false)}>{t("common.close")}</button>
    </>}>
    <div className="history-dialog">
      {error && <p className="error history-message">{error}</p>}
      <div className="history-dialog-layout">
        <aside className="history-timeline" ref={timelineScrollRef}>
          <div className="history-timeline-header">
            {isOwner && stats && <div className={`history-stats${stats.storageLimitExceeded ? " exceeded" : ""}`}>
              <header>
                <span className="history-storage-title">
                  <HardDrive size={14} aria-hidden />{t("history.storage")}
                  <InfoPopover label={t("history.storageBreakdownLabel")} side="bottom" content={t("history.storageBreakdown", {
                    objects: formatBytes(stats.objectBytes, { trimTrailingZero: true }),
                    metadata: formatBytes(stats.metadataBytes, { trimTrailingZero: true }),
                    protected: formatBytes(stats.protectedBytes, { trimTrailingZero: true })
                  })} />
                </span>
                <button type="button" disabled={controlsBusy || stats.versionCount === 0} title={t("history.clearAll")} aria-label={t("history.clearAll")} onClick={() => setDeleteTarget("all")}><Trash2 size={13} /></button>
              </header>
              <strong>{t("history.storageUsage", { used: formatBytes(stats.totalBytes, { trimTrailingZero: true }), limit: formatBytes(stats.maxStorageBytes, { trimTrailingZero: true }) })}</strong>
              <progress max={stats.maxStorageBytes} value={Math.min(stats.totalBytes, stats.maxStorageBytes)} />
              <small>{t("history.versionUsage", { count: stats.maxVersions, versions: stats.ordinaryVersionCount, limit: stats.maxVersions > 0 ? stats.maxVersions : "∞" })}{stats.labeledVersionCount > 0 ? ` · ${t("history.protectedVersions", { count: stats.labeledVersionCount })}` : ""}</small>
              {stats.storageLimitExceeded && <small className="history-storage-warning">{t("history.storageExceeded")}</small>}
            </div>}
            <label className="history-named-filter">
              <input type="checkbox" checked={namedOnly} disabled={busy === "label" || busy === "delete" || busy === "restore"}
                onChange={(event) => {
                  olderPageAbortRef.current?.abort();
                  if (timelineScrollRef.current) timelineScrollRef.current.scrollTop = 0;
                  setLoadingTimeline(true);
                  setNamedOnly(event.target.checked);
                }} />
              <span>{t("history.namedOnly")}</span>
            </label>
          </div>
          {loadingTimeline && <div className="history-loading history-timeline-loading" role="status"><LoaderCircle className="spin" size={15} aria-hidden />{t("common.loading")}</div>}
          {!loadingTimeline && timeline.map((item) => {
            if (item.kind === "day") {
              return <div className="history-day" key={`day-${item.key}`}>
                {formatDateTime(item.date, i18n.resolvedLanguage, { year: "numeric", month: "short", day: "numeric", weekday: "short" })}
              </div>;
            }
            if (item.kind === "autosaves") {
              const expanded = item.versions.some((version) => openRunMembers.has(version.id));
              const containsSelected = item.versions.some((version) => version.id === selectedId);
              const time = (version: HistoryVersion) => formatDateTime(version.createdAt, i18n.resolvedLanguage, { hour: "2-digit", minute: "2-digit" });
              return [
                <button type="button" key={`run-${item.id}`} aria-expanded={expanded}
                  className={`history-autosave-run${containsSelected && !expanded ? " active" : ""}`}
                  onClick={() => setOpenRunMembers((current) => {
                    const next = new Set(current);
                    for (const version of item.versions) {
                      if (expanded) next.delete(version.id); else next.add(version.id);
                    }
                    return next;
                  })}>
                  {expanded ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
                  <span>
                    <strong>{t("history.autosaveRun", { count: item.versions.length })}</strong>
                    <small>{time(item.versions.at(-1)!)}–{time(item.versions[0])}</small>
                  </span>
                </button>,
                ...(expanded ? item.versions.map((version) => renderVersion(version, true)) : [])
              ];
            }
            return renderVersion(item.version, false);
          })}
          {!loadingTimeline && nextCursor && <div className="history-load-more">
            <button type="button" disabled={controlsBusy} aria-busy={loadingOlder} onClick={() => void loadOlder()}>
              {loadingOlder ? <LoaderCircle className="spin" size={13} /> : <Clock3 size={13} />}
              {loadingOlder ? t("common.loading") : t("history.loadOlder")}
            </button>
          </div>}
          {!loadingTimeline && !error && versions.length === 0 && <p className="muted padded" role="status">{t(namedOnly ? "history.emptyNamed" : "history.empty")}</p>}
        </aside>
        <section className="history-detail">
          {!loadingTimeline && !detail && busy === "detail" && <div className="history-loading" role="status"><LoaderCircle className="spin" size={24} aria-hidden /><span>{t("common.loading")}</span></div>}
          {!loadingTimeline && detail && <>
            <header className="history-detail-header">
              <div>
                <div className="history-detail-title-row">
                  <strong title={detailTitle}>{detailTitle}</strong>
                  <span className={`history-reason-badge reason-${detail.version.reason}`}>{detailReasonLabel}</span>
                </div>
                <div className="history-snapshot-meta">
                  <span className="history-snapshot-time"><Clock3 size={12} aria-hidden /><time dateTime={detail.version.createdAt} title={formatDateTime(detail.version.createdAt, i18n.resolvedLanguage)}>
                    {formatDateTime(detail.version.createdAt, i18n.resolvedLanguage, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                  </time></span>
                  {detail.version.author || detail.version.hasAgent
                    ? <span className="history-snapshot-attribution"><span>{t("history.lastChangedBy")}</span><strong>{authorName}</strong></span>
                    : <span className="history-snapshot-origin">{detailReasonLabel}</span>}
                  <span className="history-snapshot-file-count"><FileText size={12} aria-hidden />{t("history.fileCount", { count: detail.version.fileCount })}</span>
                </div>
              </div>
            </header>
            {canRestore && <div className="history-snapshot-actions">
              {isOwner && <button type="button" className="history-delete-action" disabled={controlsBusy} title={t("history.deleteVersionTitle")} onClick={() => setDeleteTarget(detail.version)}><Trash2 size={14} />{t("history.deleteVersion")}</button>}
              <div className="history-snapshot-primary-actions">
                {detail.version.label && <button type="button" ref={pdfDiffTrigger} className="history-snapshot-diff-action" disabled={controlsBusy || !hasNamedSnapshotPair}
                  title={!hasNamedSnapshotPair ? t("history.snapshotDiff.noOther") : undefined}
                  onClick={() => {
                    setPdfDiffAnchor({ projectId: project.id, version: detail.version });
                    setPdfDiffOpen(true);
                  }}><GitCompareArrows size={14} aria-hidden />{t("history.snapshotDiff.title")}</button>}
                {restoreProjectAction}
              </div>
            </div>}
            {canRestore && <div className="history-label">
              <label><Tag size={14} /><input value={label} maxLength={80} aria-label={t("history.labelPlaceholder")} placeholder={t("history.labelPlaceholder")} onChange={(event) => setLabel(event.target.value)} /></label>
              <SaveButton className="history-label-save" iconSize={13} feedback={savedNotice.message === detail.version.id ? t("editor.saved") : ""} saving={busy === "label"} disabled={controlsBusy || label.trim() === (detail.version.label ?? "")} onClick={() => void saveLabel()}>{t("history.saveLabel")}</SaveButton>
            </div>}
            <div className="history-files">
              <div className="history-files-toolbar">
                <div className="history-files-heading">
                  <FileCode2 size={13} />
                  <span>{t("history.changedFilesHeading", { count: changedFiles.length })}</span>
                </div>
              </div>
              {changedFiles.length > 0 ? (
                <div className="history-file-tabs-row">
                  <div className="history-file-list">{changedFiles.map((file) => (
                    <button type="button" className={file.path === selectedPath ? "active" : ""} key={file.path} title={file.path} onClick={() => setSelectedPath(file.path)}>
                      <FileText size={13} />
                      <span>{file.path}</span>
                    </button>
                  ))}</div>
                  {canRestore && <div className="history-file-actions">
                    <button type="button" disabled={!selectedFile || selectedFileDeleted || controlsBusy} title={t("history.restoreFileTitle")}
                      onClick={() => setRestoreTarget({ kind: "file", path: selectedPath, versionId: detail.version.id, snapshotHash: detail.version.snapshotHash })}><RotateCcw size={13} />{t("history.restoreFile")}</button>
                  </div>}
                </div>
              ) : (
                <p className="muted padded-small">{t("history.noChangedFiles")}</p>
              )}
            </div>
            {selectedFile && !canCompareSelectedFile ? <p className="history-no-text-diff">
              <EyeClosed size={16} strokeWidth={2.25} aria-hidden />
              <span>{t(selectedFileDeleted ? "history.fileDeleted" : selectedDiagram ? "history.diagramNoDiff" : "history.nonTextNoDiff")}</span>
            </p> : <div className="history-comparison">
              {selectedFile ? <>
                <header>
                  <div className="history-comparison-meta">
                    <strong>{selectedPath}</strong>
                    <small className="history-commit-summary">
                      {diffSummary && <span>{diffSummary}</span>}{diffStats}
                    </small>
                  </div>
                  <div className="history-diff-controls">
                    {diffControls}
                    <span className="history-diff-control-divider" aria-hidden="true" />
                    <div className="history-diff-control-group">
                      <button ref={diffReaderTrigger} type="button" className="git-diff-fullscreen" title={t("git.fullscreenDiff")} aria-label={t("git.fullscreenDiff")} aria-haspopup="dialog"
                        onClick={() => {
                          rememberDiffScroll();
                          setDiffReader({ projectId: project.id, versionId: selectedId, path: selectedPath, inlineHeight: diffScrollRef.current?.offsetHeight });
                        }}><Maximize2 size={15} aria-hidden /></button>
                    </div>
                  </div>
                </header>
                {fullscreenDiff ? <div aria-hidden style={{ height: fullscreenDiff.inlineHeight ?? 330 }} /> : diffBody}
              </> : <div className="history-comparison-empty"><FileClock size={25} /><span>{changedFiles.length === 0 ? t("history.noChangedFiles") : t("history.chooseFile")}</span></div>}
            </div>}
          </>}
        </section>
      </div>
    </div>
  </Modal>
    {fullscreenDiff && <Modal open variant="fullscreen" className="history-diff-reader" title={selectedPath}
      description={<span className="history-commit-summary"><span>{diffSummary || detailTitle}</span>{diffStats}</span>}
      headerActions={<div className="history-diff-controls">{diffControls}</div>}
      onOpenChange={(next) => { if (!next) { rememberDiffScroll(); setDiffReader(null); } }}
      onCloseAutoFocus={(event) => {
        const trigger = diffReaderTrigger.current;
        if (!trigger?.isConnected) return;
        event.preventDefault();
        trigger.focus({ preventScroll: true });
      }}>
      {diffBody}
    </Modal>}
    <HistoryFilesManager open={open && manageFiles} projectId={project.id} onOpenChange={setManageFiles} onSaved={() => {
    setTimelineRevision((revision) => revision + 1);
    setComparisonRevision((revision) => revision + 1);
  }} />
    {open && canRestore && pdfDiffAnchor?.projectId === project.id && <SnapshotDiffDialog projectId={project.id}
      open={pdfDiffOpen} anchor={pdfDiffAnchor.version} onClose={() => setPdfDiffOpen(false)}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        setPdfDiffAnchor(null);
        const trigger = pdfDiffTrigger.current;
        (trigger && !trigger.disabled ? trigger : timelineScrollRef.current?.querySelector<HTMLButtonElement>("button.active"))?.focus({ preventScroll: true });
      }} />}
    <ConfirmDialog open={Boolean(restoreTarget)} title={restoreTarget?.kind === "project" ? t("history.restoreProjectTitle") : t("history.restoreFileTitle")}
    description={restoreDescription}
    confirmLabel={t("history.restore")} danger onCancel={() => setRestoreTarget(null)} onConfirm={() => void restore()} />
    <ConfirmDialog open={Boolean(deleteTarget)} title={deleteTarget === "all" ? t("history.clearAllTitle") : t("history.deleteVersionTitle")}
      description={deleteTarget === "all" ? t("history.clearAllDescription") : t("history.deleteVersionDescription", { name: deleteTargetName })}
      confirmLabel={deleteTarget === "all" ? t("history.clearAll") : t("history.deleteVersion")} danger onCancel={() => setDeleteTarget(null)} onConfirm={() => void removeHistory()} /></>;
}
