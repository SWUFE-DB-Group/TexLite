import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { scopedStorageKey } from "../basePath";
import { errorMessage } from "../errors";
import type { AgentChange, AgentChangeFile } from "../../shared/agentProtocol";
import { isLocalStorageEvent, readStorageJson, writeStorageJson } from "../browserStorage";
import type { ProjectCollaboration } from "../collaboration";

/** A change still to review, with the file it belongs to. */
export interface PendingAgentChange extends AgentChange {
  path: string;
  sourceHash: string;
}

export interface AgentChangeReview {
  /** Unreviewed changes in file order, then source order. */
  pending: PendingAgentChange[];
  /** Unreviewed changes of one file, with the source they refer to. */
  forFile: (path: string) => { sourceHash: string; changes: AgentChange[] } | null;
  loading: boolean;
  error: string;
  refresh: () => void;
  /** Ask for a refresh shortly, for example when an editor holds unsaved text. */
  refreshSoon: () => void;
  forgetPath: (path: string) => void;
  markReviewed: (change: AgentChange) => void;
  markAllReviewed: () => void;
}

/** While one of the user's agent tasks runs, its new changes appear this quickly. */
const RUNNING_POLL_MS = 4_000;
const INVALIDATION_DELAY_MS = 250;
const FOCUS_REFRESH_COOLDOWN_MS = 5_000;
const SOON_DELAY_MS = 2_000;
/** "Soon" refreshes allowed per window, so an editor that never matches cannot loop. */
const MAX_SOON_REFRESHES = 3;
const SOON_WINDOW_MS = 30_000;

function storageKey(userId: string, projectId: string): string {
  return scopedStorageKey(`texlite-agent-review:${encodeURIComponent(userId)}:${encodeURIComponent(projectId)}`);
}

function readReviewed(key: string): Set<string> {
  const value = readStorageJson(key);
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}

/** Review marks are a convenience; a browser that refuses storage keeps them in memory only. */
function writeReviewed(key: string, reviewed: ReadonlySet<string>): void {
  writeStorageJson(key, [...reviewed]);
}

/**
 * The user's own coding-agent changes in a project, for manual review. The
 * server maps them to the current sources on each request; which ones were
 * reviewed is remembered only in this browser, per user and project.
 */
export function useAgentChanges(userId: string, projectId: string, agentRunning: boolean,
  collaboration?: Pick<ProjectCollaboration, "onAgentReview" | "provider">): AgentChangeReview {
  const key = storageKey(userId, projectId);
  const [files, setFiles] = useState<AgentChangeFile[]>([]);
  const [reviewed, setReviewed] = useState<ReadonlySet<string>>(() => readReviewed(key));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const soonTimer = useRef<number | undefined>(undefined);
  const invalidationTimer = useRef<number | undefined>(undefined);
  const soonBudget = useRef({ windowStart: 0, used: 0 });
  const invalidated = useRef(false);
  const lastRequestedAt = useRef(-Infinity);

  const refresh = useCallback(function loadReview() {
    window.clearTimeout(invalidationTimer.current);
    invalidationTimer.current = undefined;
    if (controller.current && !controller.current.signal.aborted) {
      invalidated.current = true;
      return;
    }
    invalidated.current = false;
    const current = new AbortController();
    controller.current = current;
    lastRequestedAt.current = Date.now();
    setLoading(true);
    void api<{ files: AgentChangeFile[] }>(`/api/projects/${encodeURIComponent(projectId)}/agent-changes`, { signal: current.signal })
      .then((result) => {
        if (current.signal.aborted) return;
        setFiles(result.files);
        setError("");
      })
      .catch((reason: unknown) => {
        if (!current.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (controller.current !== current) return;
        controller.current = null;
        if (!current.signal.aborted && invalidated.current && document.visibilityState !== "hidden") loadReview();
        else setLoading(false);
      });
  }, [projectId]);

  const invalidate = useCallback(() => {
    invalidated.current = true;
    if (document.visibilityState === "hidden" || invalidationTimer.current !== undefined) return;
    invalidationTimer.current = window.setTimeout(() => { invalidationTimer.current = undefined; refresh(); }, INVALIDATION_DELAY_MS);
  }, [refresh]);

  const forgetPath = useCallback((path: string) => {
    setFiles((current) => current.filter((file) => file.path !== path && !file.path.startsWith(`${path}/`)));
    // A response computed before the deletion must not restore these notices.
    controller.current?.abort();
    invalidate();
  }, [invalidate]);

  const refreshSoon = useCallback(() => {
    if (soonTimer.current !== undefined) return;
    const budget = soonBudget.current;
    const now = Date.now();
    if (now - budget.windowStart >= SOON_WINDOW_MS) { budget.windowStart = now; budget.used = 0; }
    if (budget.used >= MAX_SOON_REFRESHES) return;
    budget.used += 1;
    soonTimer.current = window.setTimeout(() => { soonTimer.current = undefined; refresh(); }, SOON_DELAY_MS);
  }, [refresh]);

  useEffect(() => {
    setReviewed(readReviewed(key));
    setFiles([]);
    refresh();
    const refreshOnFocus = () => {
      if (document.visibilityState !== "hidden"
        && (invalidated.current || Date.now() - lastRequestedAt.current >= FOCUS_REFRESH_COOLDOWN_MS)) invalidate();
    };
    window.addEventListener("texlite:agent-tasks", invalidate);
    window.addEventListener("focus", refreshOnFocus);
    document.addEventListener("visibilitychange", refreshOnFocus);
    // Another tab of this browser reviewed something.
    const onStorage = (event: StorageEvent) => {
      if (isLocalStorageEvent(event) && (event.key === key || event.key === null)) setReviewed(readReviewed(key));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("texlite:agent-tasks", invalidate);
      window.removeEventListener("focus", refreshOnFocus);
      document.removeEventListener("visibilitychange", refreshOnFocus);
      window.removeEventListener("storage", onStorage);
      controller.current?.abort();
      controller.current = null;
      window.clearTimeout(soonTimer.current);
      soonTimer.current = undefined;
      window.clearTimeout(invalidationTimer.current);
      invalidationTimer.current = undefined;
    };
  }, [key, refresh, invalidate]);

  useEffect(() => {
    if (!collaboration) return;
    const onSync = (synced: boolean) => { if (synced) invalidate(); };
    const stop = collaboration.onAgentReview(invalidate);
    collaboration.provider.on("sync", onSync);
    return () => { stop(); collaboration.provider.off("sync", onSync); };
  }, [collaboration, invalidate]);

  useEffect(() => {
    if (!agentRunning) return;
    // A slow response is left to finish; replacing it each time would never show a result.
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden" && !controller.current) refresh(); }, RUNNING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [agentRunning, refresh]);

  const unreviewed = useCallback((change: AgentChange) => change.ids.some((id) => !reviewed.has(id)), [reviewed]);
  const pending = useMemo(() => files.flatMap((file) => file.changes.filter(unreviewed)
    .map((change) => ({ ...change, path: file.path, sourceHash: file.sourceHash }))), [files, unreviewed]);

  const forFile = useCallback((path: string) => {
    const file = files.find((candidate) => candidate.path === path);
    return file ? { sourceHash: file.sourceHash, changes: file.changes.filter(unreviewed) } : null;
  }, [files, unreviewed]);

  const mark = useCallback((ids: readonly string[]) => setReviewed((previous) => {
    // A bounded scan or a temporary mismatch with the source can omit a
    // still-valid ID. Never evict its mark based on a response's contents.
    const next = new Set([...readReviewed(key), ...previous, ...ids]);
    writeReviewed(key, next);
    return next;
  }), [key]);

  return {
    pending,
    forFile,
    loading,
    error,
    refresh,
    refreshSoon,
    forgetPath,
    markReviewed: useCallback((change: AgentChange) => mark(change.ids), [mark]),
    markAllReviewed: useCallback(() => mark(files.flatMap((file) => file.changes.flatMap((change) => change.ids))), [mark, files])
  };
}
