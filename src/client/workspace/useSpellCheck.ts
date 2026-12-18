import { useEffect, useMemo, useRef, useState } from "react";
import { isAbortError } from "../api";
import type { SpellCheckJump } from "../LatexEditor";
import type { SpellCheckIssue } from "../spellCheck";
import { mergeWritingIssues, writingIssueKey, type WritingCheckOverview, type WritingCheckResult, type WritingCheckStatus } from "../writingIssues";

interface UseSpellCheckOptions {
  active: boolean;
  /** Keep Harper independently switchable from other writing diagnostics. */
  harperEnabled?: boolean;
  projectId: string;
  activeFile: string;
  content: string;
  /** Document revision matching `content`; used with `liveRevisionRef` to discard stale responses. */
  contentRevision?: number;
  liveRevisionRef?: { readonly current: number };
  dictionaryWords: string[];
  chktex?: WritingCheckResult;
}

interface HarperResult {
  projectId: string;
  file: string;
  source: string;
  dictionaryWords: string[];
  issues: SpellCheckIssue[];
}

export function useSpellCheck({ active, harperEnabled = true, projectId, activeFile, content, contentRevision = 0, liveRevisionRef, dictionaryWords, chktex }: UseSpellCheckOptions) {
  const [result, setResult] = useState<HarperResult | null>(null);
  const [navigation, setNavigation] = useState<{ key: string; jump: SpellCheckJump } | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const contentRef = useRef(content);
  const activeFileRef = useRef(activeFile);
  const resultRef = useRef<HarperResult | null>(null);
  const jumpNonce = useRef(0);
  contentRef.current = content;
  activeFileRef.current = activeFile;
  resultRef.current = result;

  useEffect(() => {
    resultRef.current = null;
    setResult(null);
    // A failure is scoped to one file/dictionary request. Do not carry a
    // transient Harper/network failure into the next file or dictionary
    // revision, where it would otherwise suppress checking indefinitely.
    setFailed(false);
  }, [projectId, activeFile, dictionaryWords, harperEnabled]);

  useEffect(() => {
    setNavigation(null);
  }, [projectId, activeFile, content, active]);

  useEffect(() => {
    const currentRequest = ++request.current;
    if (!active || !activeFile || !harperEnabled || failed) {
      resultRef.current = null;
      setResult(null);
      return;
    }
    if (liveRevisionRef !== undefined && liveRevisionRef.current !== contentRevision) return;
    if (resultRef.current && resultRef.current.projectId === projectId && resultRef.current.file === activeFile
      && resultRef.current.source === content && resultRef.current.dictionaryWords === dictionaryWords) {
      return;
    }
    const source = content;
    const file = activeFile;
    const expectedRevision = contentRevision;
    let cancelled = false;
    const controller = new AbortController();
    const isStale = () => cancelled || currentRequest !== request.current
      || contentRef.current !== source || activeFileRef.current !== file
      || (liveRevisionRef !== undefined && liveRevisionRef.current !== expectedRevision);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const { lintLatex, isHarperLintSupersededError } = await import("../spellCheck");
          if (isStale()) return;
          let nextIssues: SpellCheckIssue[];
          try {
            nextIssues = await lintLatex(projectId, file, source, dictionaryWords, controller.signal);
          } catch (error) {
            if (isAbortError(error) || isHarperLintSupersededError(error)) return;
            throw error;
          }
          if (isStale()) return;
          setResult({ projectId, file, source, dictionaryWords, issues: nextIssues });
        } catch (error) {
          if (isAbortError(error) || isStale()) return;
          setResult(null);
          setFailed(true);
        }
      })();
    }, 700);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, harperEnabled, projectId, activeFile, content, contentRevision, liveRevisionRef, dictionaryWords, failed]);

  useEffect(() => {
    if (!failed || !active || !harperEnabled) return;
    // Host Harper is a best-effort service. Keep the browser spellchecker fallback
    // active immediately, but retry in the background so one temporary
    // network/worker failure does not become a permanent state. Going back
    // online retries at once; the timer is deliberately long enough not to
    // create a request loop while a server is unavailable.
    let retried = false;
    const retry = () => {
      if (retried) return;
      retried = true;
      setFailed(false);
    };
    const timer = window.setTimeout(retry, 15_000);
    window.addEventListener("online", retry, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [failed, active, harperEnabled]);

  const harperIssues = active && harperEnabled && result?.projectId === projectId && result.file === activeFile
    && result.source === content && result.dictionaryWords === dictionaryWords ? result.issues : undefined;
  const harperStatus: WritingCheckStatus = !active || !harperEnabled ? "disabled" : harperIssues ? "ready" : failed ? "failed" : "checking";
  const chktexStatus = active ? chktex?.status ?? "disabled" : "disabled";
  const chktexIssues = chktexStatus === "ready" ? chktex?.issues : undefined;
  const visibleIssues = useMemo(() => mergeWritingIssues([...(harperIssues ?? []), ...(chktexIssues ?? [])]), [harperIssues, chktexIssues]);
  const hasResults = harperStatus === "ready" || chktexStatus === "ready";
  const summary = useMemo(() => hasResults ? {
    total: visibleIssues.length,
    unique: new Set(visibleIssues.map((issue) => JSON.stringify([issue.kind, issue.word.toLocaleLowerCase("en-US"), issue.message]))).size
  } : null, [hasResults, visibleIssues]);
  const index = navigation ? visibleIssues.findIndex((issue) => writingIssueKey(issue) === navigation.key) : -1;
  const currentIssue = visibleIssues[index];
  useEffect(() => {
    if (index === -1 && navigation) setNavigation(null);
  }, [index, navigation]);

  const jumpToIssue = (requestedIndex: number) => {
    if (!visibleIssues.length) return;
    if (liveRevisionRef !== undefined && liveRevisionRef.current !== contentRevision) return;
    const nextIndex = Math.max(0, Math.min(requestedIndex, visibleIssues.length - 1));
    const issue = visibleIssues[nextIndex];
    setNavigation({ key: writingIssueKey(issue), jump: { from: issue.from, to: issue.to, nonce: ++jumpNonce.current } });
  };

  const revisionCurrent = liveRevisionRef === undefined || liveRevisionRef.current === contentRevision;
  const overview: WritingCheckOverview = {
    statuses: { harper: harperStatus, chktex: chktexStatus }, summary, index, currentIssue, jumpToIssue
  };
  return {
    issues: visibleIssues,
    jump: currentIssue && revisionCurrent ? navigation?.jump ?? null : null,
    overview,
    nativeFallback: active && harperEnabled && failed
  };
}
