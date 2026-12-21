import { cleanupEfficiency, cleanupSemantic, DIFF_DELETE, DIFF_EQUAL, makeDiff, type Diff } from "@sanity/diff-match-patch";

// With /u, a valid surrogate pair is one code point outside this range.
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

/**
 * makeDiff protects surrogate pairs, but cleanup can split them again while
 * shifting boundaries or merging edits. Keep the original diff in that case,
 * so rendered pieces and editor/anchor offsets stay on complete characters.
 */
export function cleanupTextDiff(diffs: Diff[], mode: "semantic" | "efficiency"): Diff[] {
  const cleaned = mode === "semantic" ? cleanupSemantic(diffs) : cleanupEfficiency(diffs, 4);
  return cleaned.some(([, text]) => UNPAIRED_SURROGATE.test(text)) ? diffs : cleaned;
}

/** Replace `before.slice(from, to)` with `insert`; offsets refer to `before`. */
export interface TextReplacement {
  from: number;
  to: number;
  insert: string;
}

/** Match unchanged text in lockstep even when indentation and wrapping
 * change on every line. Keep comment anchors on the original characters. */
function whitespaceReplacements(before: string, after: string): TextReplacement[] | null {
  const edits: TextReplacement[] = [];
  let a = 0, b = 0;
  while (a < before.length || b < after.length) {
    if (before.charCodeAt(a) === after.charCodeAt(b)) { a++; b++; continue; }
    const from = a, start = b;
    while (a < before.length && /\s/.test(before[a])) a++;
    while (b < after.length && /\s/.test(after[b])) b++;
    if (a === from && b === start) return null;
    edits.push({ from, to: a, insert: after.slice(start, b) });
  }
  return edits;
}

/**
 * The non-overlapping replacements, in source order, that turn `before` into
 * `after`. Shared by the formatter (which applies them as editor edits) and the
 * coding-agent sync (which merges and records them). An optional cleanup pass
 * trades exact minimal edits for fewer, more readable ones.
 */
export function textReplacements(before: string, after: string, cleanup?: "semantic" | "efficiency",
  execution: "bounded" | "formatter-worker" = "bounded"): TextReplacement[] {
  if (before === after) return [];
  if (execution === "formatter-worker") {
    const whitespace = whitespaceReplacements(before, after);
    if (whitespace) return whitespace;
  }
  // Both formatter workers have an external deadline that aborts the request
  // without applying edits. An internal deadline silently replaces the entire
  // unresolved region. The library treats zero as its default, negative as
  // unlimited. Keep the synchronous server callers on their existing budget.
  const raw = makeDiff(before, after, { checkLines: true, timeout: execution === "formatter-worker" ? -1 : 1 });
  const diffs = cleanup ? cleanupTextDiff(raw, cleanup) : raw;
  const replacements: TextReplacement[] = [];
  let offset = 0;
  let pending: TextReplacement | null = null;
  for (const [kind, text] of diffs) {
    if (kind === DIFF_EQUAL) {
      if (pending) replacements.push(pending);
      pending = null;
      offset += text.length;
      continue;
    }
    pending ??= { from: offset, to: offset, insert: "" };
    if (kind === DIFF_DELETE) {
      offset += text.length;
      pending.to = offset;
    } else {
      pending.insert += text;
    }
  }
  if (pending) replacements.push(pending);
  return replacements;
}
