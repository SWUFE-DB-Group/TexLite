/** Counts for text that TeXcount cannot interpret, computed in the browser. */
export interface PlainTextCount {
  words: number;
  characters: number;
}

/** Prose files TeXcount cannot interpret, so the browser counts them instead. */
export function usesPlainTextCount(filePath: string): boolean {
  return /\.(?:md|txt)$/i.test(filePath);
}

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const HAS_CJK = new RegExp(`[${CJK}]`, "u");
const CJK_SEGMENT = new RegExp(`[${CJK}]|[^\\s${CJK}]+`, "gu");
// Match HotCRP's `count_words` rule (`/[^-\s.,;:<>!?*_~`#|]\S*/g`) on
// non-CJK tokens so Markdown/rebuttal counts align with HotCRP word limits.
const HOTCRP_WORD = /[^-\s.,;:<>!?*_~`#|]/u;
const COUNTABLE = /[\p{L}\p{N}]/u;

/**
 * Counts words using HotCRP's token rule on non-CJK text (with each CJK
 * character counted as one word) and raw characters including whitespace and
 * punctuation (normalizing CRLF/CR to LF, matching browser textareas in
 * OpenReview and Microsoft CMT).
 */
export function countPlainText(text: string): PlainTextCount {
  let words = 0;
  for (const [token] of text.matchAll(/\S+/gu)) {
    if (!HAS_CJK.test(token)) {
      if (HOTCRP_WORD.test(token)) words += 1;
      continue;
    }
    for (const [part] of token.matchAll(CJK_SEGMENT)) {
      if (COUNTABLE.test(part)) words += 1;
    }
  }
  let characters = 0;
  for (const _ of text.replace(/\r\n?/g, "\n")) characters += 1;
  return { words, characters };
}
