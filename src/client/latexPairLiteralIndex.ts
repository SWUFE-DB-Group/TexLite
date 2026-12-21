import { RangeSet, RangeSetBuilder, RangeValue, StateField, type EditorState, type Text } from "@codemirror/state";
import { createInlineLiteralReader, latexOpaqueContextAt, literalEnvironmentBegin, literalEnvironmentClosingMarker } from "../shared/latexLiterals";
import { MAX_LATEX_CONTEXT_LENGTH } from "./latex/context";

interface Boundary { name: string; from: number; to: number }

// Relative offsets survive edits that move a whole line. For an incoming
// literal only the first raw close of its name can resume normal TeX parsing.
class LiteralMarker extends RangeValue {
  constructor(
    readonly normal: readonly Boundary[],
    readonly resumed: ReadonlyMap<string, readonly Boundary[]>
  ) { super(); }
}

function lineMarker(doc: Text, offset: number, value: string): LiteralMarker | null {
  const closes: Boundary[] = [];
  const firstByName = new Map<string, number>();
  const first = value.search(/[^ \t]/);
  for (const match of value.matchAll(/\\end(?![A-Za-z@])/g)) {
    const from = match.index;
    const local = literalEnvironmentClosingMarker(value, from, from === first);
    const close = local ?? (/^\\end[ \t]*(?:\{[ \t]*[A-Za-z@0-9:_.\-*]*[ \t]*)?$/.test(value.slice(from))
      ? literalEnvironmentClosingMarker(doc.sliceString(offset + from, offset + from + MAX_LATEX_CONTEXT_LENGTH), 0, from === first)
      : null);
    if (!close) continue;
    if (!firstByName.has(close.name)) firstByName.set(close.name, closes.length);
    closes.push({ name: close.name, from, to: local ? close.to : from + close.to });
  }

  const lastBegin = value.lastIndexOf("\\begin");
  const readInline = createInlineLiteralReader(value);
  // Each path advances both cursors monotonically. The number of paths is
  // bounded by the fixed set of literal names, independent of marker count.
  const scan = (incoming?: number): Boundary[] => {
    const result = incoming === undefined ? [] : [closes[incoming]];
    let cursor = result[0]?.to ?? 0;
    let nextClose = incoming === undefined ? 0 : incoming + 1;
    while (cursor <= lastBegin) {
      if (value[cursor] === "%") break;
      if (value[cursor] !== "\\") { cursor++; continue; }
      const inline = readInline(cursor);
      if (inline !== null) { cursor = inline; continue; }
      const local = literalEnvironmentBegin(value, cursor);
      const open = local === undefined
        ? literalEnvironmentBegin(doc.sliceString(offset + cursor, offset + cursor + MAX_LATEX_CONTEXT_LENGTH), 0)
        : local;
      if (!open) { cursor += 2; continue; }
      const to = local ? open.to : cursor + open.to;
      result.push({ name: open.name, from: cursor, to });
      while (nextClose < closes.length && (closes[nextClose].from < to || closes[nextClose].name !== open.name)) nextClose++;
      if (nextClose === closes.length) break;
      const close = closes[nextClose++];
      result.push(close);
      cursor = close.to;
    }
    return result;
  };
  const normal = scan();
  if (!normal.length && !firstByName.size) return null;
  const resumed = new Map<string, Boundary[]>();
  for (const [name, index] of firstByName) resumed.set(name, scan(index));
  return new LiteralMarker(normal, resumed);
}

function markersIn(doc: Text, fromLine: number, throughLine: number): RangeSet<LiteralMarker> {
  const builder = new RangeSetBuilder<LiteralMarker>();
  let offset = doc.line(fromLine).from;
  const lines = doc.iterLines(fromLine, throughLine + 1);
  for (let { done, value } = lines.next(); !done; ({ done, value } = lines.next())) {
    if (value.includes("\\begin") || value.includes("\\end")) {
      const marker = lineMarker(doc, offset, value);
      if (marker) builder.add(offset, offset + value.length, marker);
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

const scopesByDoc = new WeakMap<Text, { markers: RangeSet<LiteralMarker>; scopes: { from: number; to: number }[] }>();

function literalScopes(doc: Text, markers: RangeSet<LiteralMarker>) {
  const cached = scopesByDoc.get(doc);
  if (cached && cached.markers === markers) return cached.scopes;
  const scopes: { from: number; to: number }[] = [];
  let open: Boundary | null = null;
  for (let cursor = markers.iter(); cursor.value; cursor.next()) {
    // A multiline \begin{...} header (including comment lines inside it) cannot
    // be closed before the opening header itself finishes at open.to.
    if (open && cursor.to <= open.to) continue;
    const path: readonly Boundary[] | undefined = open ? cursor.value.resumed.get(open.name) : cursor.value.normal;
    if (!path) continue;
    for (const boundary of path) {
      const from = cursor.from + boundary.from;
      const to = cursor.from + boundary.to;
      if (open) {
        if (from < open.to) break;
        scopes.push({ from: open.from, to });
        open = null;
      } else open = { name: boundary.name, from, to };
    }
  }
  if (open) scopes.push({ from: open.from, to: Infinity });
  scopesByDoc.set(doc, { markers, scopes });
  return scopes;
}

export function indexedLatexOpaqueAt(state: EditorState, position: number): boolean | null {
  const markers = state.field(latexPairLiteralIndex, false);
  if (!markers) return null;
  const { doc } = state;
  const scopes = literalScopes(doc, markers);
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
