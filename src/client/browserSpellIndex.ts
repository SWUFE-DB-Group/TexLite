import { ignoredLatexRanges } from "../shared/latexSpellMask";
import { projectDictionaryKey } from "../shared/writingChecks";

export interface SpellIndexRequest {
  source: string;
  latex: boolean;
  dictionary: ReadonlySet<string>;
}

/** Sorted, non-overlapping UTF-16 pairs, including environments opened
 * before the viewport. Only prose gaps need dictionary lookups. */
export function buildSpellIndex({ source, latex, dictionary }: SpellIndexRequest): Uint32Array {
  const pairs: number[] = [];
  const words = /[\p{L}\p{M}\p{N}_]+(?:['’\-][\p{L}\p{M}\p{N}_]+)*/gu;
  const prose = (from: number, to: number) => {
    if (!dictionary.size || from >= to) return;
    const fragment = source.slice(from, to);
    words.lastIndex = 0;
    for (let match; (match = words.exec(fragment));) {
      const word = match[0];
      const key = /^[\x00-\x7f]+$/.test(word) ? word.toLowerCase() : projectDictionaryKey(word);
      if (dictionary.has(key)) pairs.push(from + match.index, from + match.index + word.length);
    }
  };
  let cursor = 0;
  if (latex) {
    for (const { from, to } of ignoredLatexRanges(source)) {
      prose(cursor, from);
      pairs.push(from, to);
      cursor = to;
    }
  }
  prose(cursor, source.length);
  return Uint32Array.from(pairs);
}
