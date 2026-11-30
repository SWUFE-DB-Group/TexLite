import { EditorSelection, StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

interface Match { from: number; to: number; precise: boolean; match?: RegExpExecArray }

export const setEditorSearchOpen = StateEffect.define<boolean>();
export const editorSearchState = StateField.define<{ open: boolean; query: SearchQuery }>({
  create: () => ({ open: false, query: new SearchQuery({ search: "", literal: true }) }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setEditorSearchOpen)) value = { ...value, open: effect.value };
      // Vim also publishes this public CodeMirror effect. No stock search
      // extension is needed to consume it.
      if (effect.is(setSearchQuery) && !/[\r\n]/.test(effect.value.search)) value = { ...value, query: effect.value };
    }
    return value;
  }
});

/** One non-overlapping result set for navigation, counts, highlights, and edits. */
export class EditorSearchMatches {
  private readonly starts: number[] = [];
  // A negative encoded end denotes a partial Unicode match.
  private readonly ends: number[] = [];
  readonly lineStarts: number[] = [];
  replaceable = 0;

  constructor(state: EditorState, query: SearchQuery) {
    if (!query.valid || !query.search) return;
    let lineEnd = -1;
    const cursor = query.getCursor(state);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const { from, to, precise } = next.value as Match;
      this.starts.push(from);
      this.ends.push(precise ? to : ~to);
      if (precise) this.replaceable++;
      if (from > lineEnd) {
        const line = state.doc.lineAt(from);
        this.lineStarts.push(line.from);
        lineEnd = line.to;
      }
    }
  }

  get length(): number { return this.starts.length; }
  at(index: number): Match {
    const end = this.ends[index];
    return { from: this.starts[index], to: end < 0 ? ~end : end, precise: end >= 0 };
  }
  lowerBound(position: number, byEnd = false): number {
    let lo = 0, hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const end = this.ends[mid];
      const value = byEnd ? (end < 0 ? ~end : end) : this.starts[mid];
      if (value < position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  selected({ from, to }: { from: number; to: number }): number {
    const index = this.lowerBound(from);
    return index < this.length && this.starts[index] === from && this.at(index).to === to ? index : -1;
  }
}

const documentCache = new WeakMap<Text, { query: SearchQuery; wordChars: string; results: EditorSearchMatches }>();
const stateCache = new WeakMap<EditorState, { query: SearchQuery; wordChars: string; results: EditorSearchMatches }>();
export function getEditorSearchMatches(state: EditorState, query = state.field(editorSearchState).query): EditorSearchMatches {
  // The CodeMirror word categorizer can depend on the language at the caret.
  const wordChars = query.wholeWord ? state.languageDataAt<string>("wordChars", state.selection.main.head)[0] ?? "" : "";
  const entry = query.test ? stateCache.get(state) : documentCache.get(state.doc);
  if (entry?.wordChars === wordChars && entry.query.search === query.search && entry.query.test === query.test &&
      entry.query.caseSensitive === query.caseSensitive && entry.query.literal === query.literal &&
      entry.query.regexp === query.regexp && entry.query.wholeWord === query.wholeWord) return entry.results;
  const results = new EditorSearchMatches(state, query);
  const cached = { query, wordChars, results };
  if (query.test) stateCache.set(state, cached);
  else documentCache.set(state.doc, cached);
  return results;
}

function selectMatch(view: EditorView, match: Match): boolean {
  const range = EditorSelection.range(match.from, match.to);
  view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range), userEvent: "select.search" });
  const input = view.dom.querySelector<HTMLInputElement>(".cm-compact-search [main-field]");
  if (input && input === view.root.activeElement) input.select();
  return true;
}

export function navigateEditorSearch(view: EditorView, forward: boolean): boolean {
  const matches = getEditorSearchMatches(view.state);
  if (!matches.length) return false;
  const selection = view.state.selection.main;
  const selected = matches.selected(selection);
  const next = selected >= 0 ? selected + (forward ? 1 : -1)
    : forward ? matches.lowerBound(selection.to) : matches.lowerBound(selection.from + 1, true) - 1;
  return selectMatch(view, matches.at(forward ? next % matches.length : (next + matches.length) % matches.length));
}

function replacementText(query: SearchQuery): string {
  return query.literal ? query.replace : query.replace.replace(/\\([nrt\\])/g, (_, escape) =>
    escape === "n" ? "\n" : escape === "r" ? "\r" : escape === "t" ? "\t" : "\\");
}

function expandReplacement(template: string, groups?: RegExpExecArray): string {
  if (!groups) return template;
  return template.replace(/\$([$&]|\d+)/g, (whole, key: string) => {
    if (key === "$") return "$";
    if (key === "&") return groups[0];
    for (let length = key.length; length > 0; length--) {
      const index = Number(key.slice(0, length));
      if (index > 0 && index < groups.length) return (groups[index] ?? "") + key.slice(length);
    }
    return whole;
  });
}

export function replaceEditorSearchMatch(view: EditorView, all = false): boolean {
  const { state } = view;
  const { query } = state.field(editorSearchState);
  if (state.readOnly || (!query.regexp && query.caseSensitive && query.search === query.replace)) return false;
  const matches = getEditorSearchMatches(state, query);
  if (!matches.replaceable) return false;
  const current = matches.selected(state.selection.main);
  const nextReplaceable = (start: number) => {
    for (let offset = 0; offset < matches.length; offset++) {
      const candidate = matches.at((start + offset) % matches.length);
      if (candidate.precise) return candidate;
    }
  };
  if (!all && (current < 0 || !matches.at(current).precise)) {
    const next = nextReplaceable(current >= 0 ? current + 1 : matches.lowerBound(state.selection.main.from));
    return next ? selectMatch(view, next) : false;
  }

  const template = replacementText(query);
  const changes = [];
  if (query.regexp) {
    // Capture groups are read only on replacement, not retained in the index.
    // Start from the document boundary so anchors and lookbehind keep context.
    const cursor = query.getCursor(state);
    for (let index = 0, next = cursor.next(); !next.done; index++, next = cursor.next()) {
      if (!all && index !== current) continue;
      const { from, to, match } = next.value as Match;
      changes.push({ from, to, insert: expandReplacement(template, match) });
      if (!all) break;
    }
  } else {
    for (let index = all ? 0 : current, end = all ? matches.length : current + 1; index < end; index++) {
      const { from, to, precise } = matches.at(index);
      if (precise) changes.push({ from, to, insert: template });
    }
  }
  if (!changes.length) return false;
  const changeSet = state.changes(changes);
  const effects: StateEffect<unknown>[] = [EditorView.announce.of(all
    ? state.phrase("replaced $ matches", changes.length)
    : state.phrase("replaced match on line $", state.doc.lineAt(changes[0].from).number))];
  let selection: EditorSelection | undefined;
  if (!all) {
    const next = matches.replaceable > 1 ? nextReplaceable(current + 1) : undefined;
    if (next) {
      selection = EditorSelection.single(next.from, next.to).map(changeSet);
      effects.push(EditorView.scrollIntoView(selection.main));
    } else {
      selection = EditorSelection.single(changeSet.mapPos(changes[0].to, 1));
    }
  }
  view.dispatch({ changes: changeSet, selection, effects, userEvent: all ? "input.replace.all" : "input.replace" });
  return true;
}

const matchMark = Decoration.mark({ class: "cm-tl-search-match" });
const selectedMark = Decoration.mark({ class: "cm-tl-search-match cm-tl-search-match-selected" });
export const editorSearchHighlights = ViewPlugin.fromClass(class {
  decorations = Decoration.none;
  constructor(view: EditorView) { this.refresh(view); }
  update(update: ViewUpdate) {
    const { state, startState } = update;
    if (update.docChanged || update.selectionSet || update.viewportChanged ||
        state.field(editorSearchState) !== startState.field(editorSearchState)) this.refresh(update.view);
  }
  private refresh(view: EditorView) {
    const { state } = view;
    if (!state.field(editorSearchState).open) { this.decorations = Decoration.none; return; }
    const matches = getEditorSearchMatches(state);
    const marks = [];
    let afterLast = 0;
    for (const range of view.visibleRanges) {
      for (let index = Math.max(afterLast, matches.lowerBound(range.from, true)); index < matches.length; index++) {
        const match = matches.at(index);
        if (match.from >= range.to) break;
        afterLast = index + 1;
        if (match.from === match.to || match.to <= range.from) continue;
        const selected = state.selection.ranges.some(({ from, to }) => from === match.from && to === match.to);
        marks.push((selected ? selectedMark : matchMark).range(match.from, match.to));
      }
    }
    this.decorations = Decoration.set(marks);
  }
}, { decorations: value => value.decorations });
