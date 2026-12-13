import { textReplacements, type TextReplacement } from "../shared/textDiff.js";

/** CodeMirror counts every line separator as one UTF-16 unit. */
export function editorText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Keep existing separators on unchanged text; new breaks use the first style. */
export function diskText(text: string, previous: string, batches?: readonly (readonly TextReplacement[])[]): string {
  if (!previous.includes("\r")) return text;
  const before = editorText(previous);
  if (text === before) return previous;
  const ending = previous.match(/\r\n?|\n/)![0];
  const otherEnding = ending === "\r\n" ? /\r(?!\n)|(?<!\r)\n/ :
    ending === "\r" ? /\n/ : /\r/;
  if (!otherEnding.test(previous)) return text.replaceAll("\n", ending);

  // Repeated lines can look identical to a diff. Prefer the actual editor
  // ranges when available, but bound the cost of replaying many transactions.
  if (batches?.length && Math.max(text.length, before.length) * batches.length <= 8 * 1024 * 1024) {
    let raw = previous;
    let logical = before;
    for (const batch of batches) {
      let from = 0;
      const parts: string[] = [];
      for (const edit of batch) {
        parts.push(logical.slice(from, edit.from), edit.insert);
        from = edit.to;
      }
      parts.push(logical.slice(from));
      const next = parts.join("");
      raw = renderDiskText(next, logical, raw, ending, batch);
      logical = next;
    }
    if (logical === text) return raw;
  }
  return renderDiskText(text, before, previous, ending, textReplacements(before, text));
}

function renderDiskText(text: string, before: string, previous: string, ending: string, edits: readonly TextReplacement[]): string {
  const endings = new Map<number, string>();
  let extra = 0;
  for (const match of previous.matchAll(/\r\n?|\n/g)) {
    endings.set(match.index - extra, match[0]);
    extra += match[0].length - 1;
  }
  const separators: string[] = [];
  const unchanged = (start: number, end: number) => {
    for (const match of before.slice(start, end).matchAll(/\n/g)) {
      separators.push(endings.get(start + match.index) ?? ending);
    }
  };
  let start = 0;
  for (const edit of edits) {
    unchanged(start, edit.from);
    for (const _ of edit.insert.matchAll(/\n/g)) separators.push(ending);
    start = edit.to;
  }
  unchanged(start, before.length);
  let index = 0;
  let previousOffset = -2;
  let previousEnding = "";
  return text.replace(/\n/g, (_, offset: number) => {
    let next = separators[index++] ?? ending;
    // Give adjacent breaks distinct encodings rather than collapsing CR+LF.
    if (offset === previousOffset + 1 && previousEnding === "\r" && next === "\n") next = "\r\n";
    previousOffset = offset;
    previousEnding = next;
    return next;
  });
}
