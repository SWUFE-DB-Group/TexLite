import { RangeSet, RangeSetBuilder, RangeValue, StateField, type EditorState, type Text } from "@codemirror/state";
import { createInlineLiteralReader, latexOpaqueContextAt, literalEnvironmentBegin, literalEnvironmentClosingMarker, literalEnvironmentEnd } from "../shared/latexLiterals";
import { MAX_LATEX_CONTEXT_LENGTH } from "./latex/context";

class LiteralMarker extends RangeValue {
  constructor(readonly name: string, readonly closing: boolean) { super(); }
}

function markersIn(doc: Text, fromLine: number, throughLine: number): RangeSet<LiteralMarker> {
  const builder = new RangeSetBuilder<LiteralMarker>();
  let offset = doc.line(fromLine).from;
  const lines = doc.iterLines(fromLine, throughLine + 1);
  for (let { done, value } = lines.next(); !done; ({ done, value } = lines.next())) {
    if (value.includes("\\begin") || value.includes("\\end")) {
      const lineMarkers = [];
      if (value.includes("\\end")) {
        const first = value.search(/[^ \t]/);
        for (const match of value.matchAll(/\\end(?![A-Za-z@])/g)) {
          const from = offset + match.index;
          const marker = literalEnvironmentClosingMarker(value, match.index, match.index === first);
          const continuation = !marker && /^\\end[ \t]*(?:\{[ \t]*[A-Za-z@0-9:_.\-*]*[ \t]*)?$/.test(value.slice(match.index))
            ? literalEnvironmentClosingMarker(doc.sliceString(from, from + MAX_LATEX_CONTEXT_LENGTH), 0, match.index === first) : null;
          if (marker) lineMarkers.push(new LiteralMarker(marker.name, true).range(from, offset + marker.to));
          else if (continuation) lineMarkers.push(new LiteralMarker(continuation.name, true).range(from, from + continuation.to));
        }
      }
      const readInline = createInlineLiteralReader(value);
      let cursor = 0;
      while (cursor < value.length) {
        if (value[cursor] === "%") break;
        if (value[cursor] !== "\\") { cursor++; continue; }
        const inline = readInline(cursor);
        if (inline !== null) { cursor = inline; continue; }
        if (value.startsWith("\\begin", cursor)) {
          const from = offset + cursor;
          const local = literalEnvironmentBegin(value, cursor);
          const continued = !local && /^\\begin[ \t]*(?:\{[ \t]*[A-Za-z@0-9:_.\-*]*[ \t]*)?(?:%.*)?$/.test(value.slice(cursor))
            ? literalEnvironmentBegin(doc.sliceString(from, from + MAX_LATEX_CONTEXT_LENGTH), 0) : null;
          const open = local ?? continued;
          if (open) {
            const to = local ? offset + local.to : from + open.to;
            lineMarkers.push(new LiteralMarker(open.name, false).range(from, to));
            // Preserve the single-line form supported by the shared lexer.
            const inlineClose = to <= offset + value.length ? literalEnvironmentEnd(value, to - offset, open.name) : null;
            if (!inlineClose) break;
            cursor = inlineClose.to;
            continue;
          }
        }
        // Skip escaped backslashes and percent signs together with their prefix.
        cursor += 2;
      }
      lineMarkers.sort((a, b) => a.from - b.from);
      for (const marker of lineMarkers) builder.add(marker.from, marker.to, marker.value);
    }
    offset += value.length + 1;
  }
  return builder.finish();
}

/** Index sparse literal markers on load, then rescan only changed lines and their marker lookbehind. */
export const latexPairLiteralIndex = StateField.define<RangeSet<LiteralMarker>>({
  create: (state) => markersIn(state.doc, 1, state.doc.lines),
  update(markers, transaction) {
    if (!transaction.docChanged) return markers;
    const { newDoc, changes } = transaction;
    let next = markers.map(changes);
    const dirty: { from: number; to: number }[] = [];
    changes.iterChangedRanges((_oldFrom, _oldTo, from, to) => {
      const previous = dirty.at(-1);
      if (previous && from <= previous.to + MAX_LATEX_CONTEXT_LENGTH) previous.to = Math.max(previous.to, to);
      else dirty.push({ from, to });
    });
    for (const { from, to } of dirty) {
      const changedLine = newDoc.lineAt(from);
      const lookbehind = Math.max(0, from - MAX_LATEX_CONTEXT_LENGTH);
      const previousLines = newDoc.sliceString(Math.min(lookbehind, changedLine.from), changedLine.from);
      const candidate = /\\(?:begin|end)(?![A-Za-z@])/.exec(previousLines);
      const first = candidate ? newDoc.lineAt(lookbehind + candidate.index).number : changedLine.number;
      const last = newDoc.lineAt(to).number;
      const scanFrom = newDoc.line(first).from;
      const scanTo = newDoc.line(last).to;
      const added = markersIn(newDoc, first, last);
      const ranges = [];
      for (let cursor = added.iter(); cursor.value; cursor.next()) ranges.push(cursor.value.range(cursor.from, cursor.to));
      next = next.update({ filterFrom: scanFrom, filterTo: scanTo, filter: (start) => start < scanFrom || start > scanTo, add: ranges });
    }
    return next;
  }
});

const scopesByMarkers = new WeakMap<RangeSet<LiteralMarker>, { from: number; to: number }[]>();

function literalScopes(markers: RangeSet<LiteralMarker>) {
  const cached = scopesByMarkers.get(markers);
  if (cached) return cached;
  const scopes: { from: number; to: number }[] = [];
  let open: { from: number; name: string } | null = null;
  for (let cursor = markers.iter(); cursor.value; cursor.next()) {
    const { name, closing } = cursor.value;
    if (open) {
      if (!closing || name !== open.name) continue;
      scopes.push({ from: open.from, to: cursor.to });
      open = null;
    } else if (!closing) open = { from: cursor.from, name };
  }
  if (open) scopes.push({ from: open.from, to: Infinity });
  scopesByMarkers.set(markers, scopes);
  return scopes;
}

export function indexedLatexOpaqueAt(state: EditorState, position: number): boolean | null {
  const markers = state.field(latexPairLiteralIndex, false);
  if (!markers) return null;
  const { doc } = state;
  const scopes = literalScopes(markers);
  let low = 0, high = scopes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (scopes[mid].from < position) low = mid + 1;
    else high = mid;
  }
  const last = scopes[low - 1];
  if (last && position < last.to) return true;
  const line = doc.lineAt(position);
  const from = Math.max(last?.to ?? 0, line.from);
  return !!latexOpaqueContextAt(doc.sliceString(from, line.to), position - from);
}
