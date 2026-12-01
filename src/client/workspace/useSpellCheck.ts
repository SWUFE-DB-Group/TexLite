import { useEffect, useMemo, useRef, useState } from "react";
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

export function useSpellCheck({ active, harperEnabled = true, projectId, activeFile, content, dictionaryWords, chktex }: UseSpellCheckOptions) {
  const [result, setResult] = useState<HarperResult | null>(null);
  const [navigation, setNavigation] = useState<{ key: string; jump: SpellCheckJump } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [failureDismissed, setFailureDismissed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const request = useRef(0);
  const autoRetryRef = useRef(false);
  const failureDismissedRef = useRef(false);
  const contentRef = useRef(content);
  const activeFileRef = useRef(activeFile);
  const jumpNonce = useRef(0);
  contentRef.current = content;
  activeFileRef.current = activeFile;
  failureDismissedRef.current = failureDismissed;

  useEffect(() => {
    setResult(null);
    // A failure is scoped to one file/dictionary request. Do not carry a
    // transient Harper/network failure into the next file or dictionary
    // revision, where it would otherwise suppress checking indefinitely.
    setFailure(null);
    setFailureDismissed(false);
  }, [projectId, activeFile, dictionaryWords, harperEnabled]);

  useEffect(() => {
    setNavigation(null);
  }, [projectId, activeFile, content, active]);

  useEffect(() => {
    const currentRequest = ++request.current;
    if (!active || !activeFile || !harperEnabled || failure) {
      setResult(null);
      return;
    }
    const source = content;
    const file = activeFile;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setFailure(null);
      void (async () => {
        try {
          const { lintLatex, isHarperLintSupersededError } = await import("../spellCheck");
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || activeFileRef.current !== file) return;
          let nextIssues: SpellCheckIssue[];
          try {
            nextIssues = await lintLatex(projectId, file, source, dictionaryWords);
          } catch (error) {
            if (isHarperLintSupersededError(error)) return;
            throw error;
          }
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || activeFileRef.current !== file) return;
          autoRetryRef.current = false;
          setFailureDismissed(false);
          setResult({ projectId, file, source, dictionaryWords, issues: nextIssues });
        } catch (error) {
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || activeFileRef.current !== file) return;
          setResult(null);
          setFailure(error instanceof Error ? error.message : String(error));
          const wasAutoRetry = autoRetryRef.current;
          autoRetryRef.current = false;
          // Keep a deliberately dismissed banner closed across background
          // retries. A manual retry or a new file/dictionary revision resets
          // the dismissal state explicitly.
          setFailureDismissed(wasAutoRetry ? failureDismissedRef.current : false);
        }
      })();
    }, 700);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, harperEnabled, projectId, activeFile, content, dictionaryWords, retryToken, failure]);

  useEffect(() => {
    if (!failure || !active || !harperEnabled) return;
    // Host Harper is a best-effort service. Keep the browser spellchecker fallback
    // active immediately, but retry in the background so one temporary
    // network/worker failure does not become a permanent state. Going back
    // online retries at once; the timer is deliberately long enough not to
    // create a request loop while a server is unavailable.
    let retried = false;
    const retry = () => {
      if (retried) return;
      retried = true;
      autoRetryRef.current = true;
      setFailure(null);
      setRetryToken((current) => current + 1);
    };
    const timer = window.setTimeout(retry, 15_000);
    window.addEventListener("online", retry, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [failure, active, harperEnabled]);

  const harperIssues = active && harperEnabled && result?.projectId === projectId && result.file === activeFile
    && result.source === content && result.dictionaryWords === dictionaryWords ? result.issues : undefined;
  const harperStatus: WritingCheckStatus = !active || !harperEnabled ? "disabled" : harperIssues ? "ready" : failure ? "failed" : "checking";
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
    const nextIndex = Math.max(0, Math.min(requestedIndex, visibleIssues.length - 1));
    const issue = visibleIssues[nextIndex];
    setNavigation({ key: writingIssueKey(issue), jump: { from: issue.from, to: issue.to, nonce: ++jumpNonce.current } });
  };

  const overview: WritingCheckOverview = {
    statuses: { harper: harperStatus, chktex: chktexStatus }, summary, index, currentIssue, jumpToIssue
  };
  return {
    issues: visibleIssues,
    jump: currentIssue ? navigation?.jump ?? null : null,
    overview,
    error: active && harperEnabled && !failureDismissed ? failure : null,
    nativeFallback: active && harperEnabled && Boolean(failure),
    retry: () => {
      autoRetryRef.current = false;
      setFailure(null);
      setFailureDismissed(false);
      setRetryToken((current) => current + 1);
    },
    dismissError: () => {
      autoRetryRef.current = false;
      setFailureDismissed(true);
    }
  };
}
