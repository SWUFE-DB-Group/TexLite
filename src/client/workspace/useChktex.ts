import { useEffect, useRef, useState } from "react";
import type { SpellCheckIssue } from "../spellCheck";
import type { WritingCheckStatus } from "../writingIssues";

interface UseChktexOptions {
  active: boolean;
  projectId: string;
  activeFile: string;
  content: string;
}

type ChktexResult = { projectId: string; file: string; source: string }
  & ({ issues: SpellCheckIssue[] } | { error: string });

// A fresh [] would look like a changed result to every memo and effect that
// depends on the issues, including the one that closes the suggestions menu.
const NO_ISSUES: SpellCheckIssue[] = [];

/** Run the optional host ChkTeX checker only after a quiet two-second edit. */
export function useChktex({ active, projectId, activeFile, content }: UseChktexOptions) {
  const [result, setResult] = useState<ChktexResult | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const request = useRef(0);
  const contentRef = useRef(content);
  const fileRef = useRef(activeFile);
  contentRef.current = content;
  fileRef.current = activeFile;

  useEffect(() => {
    setResult(null);
    setDismissed(false);
  }, [projectId, activeFile]);

  useEffect(() => {
    const currentRequest = ++request.current;
    if (!active || !activeFile) {
      setResult(null);
      return;
    }
    const source = content;
    const file = activeFile;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const { lintChktex, isChktexLintSupersededError } = await import("../chktex");
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || fileRef.current !== file) return;
          let nextIssues: SpellCheckIssue[];
          try {
            nextIssues = await lintChktex(projectId, file, source);
          } catch (requestError) {
            if (isChktexLintSupersededError(requestError)) return;
            throw requestError;
          }
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || fileRef.current !== file) return;
          setResult({ projectId, file, source, issues: nextIssues });
          setDismissed(false);
        } catch (requestError) {
          if (cancelled || currentRequest !== request.current || contentRef.current !== source || fileRef.current !== file) return;
          setResult({ projectId, file, source, error: requestError instanceof Error ? requestError.message : String(requestError) });
        }
      })();
    }, 2_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, projectId, activeFile, content, retryToken]);

  const visible = active && result?.projectId === projectId && result.file === activeFile && result.source === content ? result : null;
  const issues = visible && "issues" in visible ? visible.issues : undefined;
  const error = visible && "error" in visible ? visible.error : null;
  const status: WritingCheckStatus = !active ? "disabled" : issues ? "ready" : error !== null ? "failed" : "checking";
  return {
    issues: issues ?? NO_ISSUES,
    status,
    error: dismissed ? null : error,
    retry: () => { setResult(null); setDismissed(false); setRetryToken((value) => value + 1); },
    dismissError: () => setDismissed(true)
  };
}
