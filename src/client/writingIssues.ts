import type { SpellCheckIssue } from "./spellCheck";

export type WritingCheckStatus = "disabled" | "checking" | "ready" | "failed";

export interface WritingCheckResult {
  status: WritingCheckStatus;
  issues: SpellCheckIssue[];
}

export interface WritingCheckOverview {
  statuses: Record<"harper" | "chktex", WritingCheckStatus>;
  summary: { total: number; unique: number } | null;
  index: number;
  currentIssue: SpellCheckIssue | undefined;
  jumpToIssue: (index: number) => void;
}

export function writingIssueKey(issue: SpellCheckIssue): string {
  return `${issue.from}:${issue.to}:${issue.kind}:${issue.message}`;
}

export function mergeWritingIssues(issues: readonly SpellCheckIssue[]): SpellCheckIssue[] {
  const byKey = new Map<string, SpellCheckIssue>();
  for (const issue of issues) {
    const key = writingIssueKey(issue);
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, issue);
    else if (issue.suggestions.some((suggestion) => !existing.suggestions.includes(suggestion))) {
      byKey.set(key, { ...existing, suggestions: [...new Set([...existing.suggestions, ...issue.suggestions])] });
    }
  }
  return [...byKey.values()].sort((left, right) => left.from - right.from || left.to - right.to);
}
