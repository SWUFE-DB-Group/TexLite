import { EditorState, Text } from "@codemirror/state";
import { SearchQuery } from "@codemirror/search";
import { foldSearchWhitespace } from "../shared/searchWhitespace";

export interface SearchRequest {
  source: string;
  query: Pick<SearchQuery, "search" | "caseSensitive" | "literal" | "regexp" | "wholeWord">;
  foldedQuery: string | null;
  wordChars: string;
}

export interface SearchIndex {
  starts: Int32Array;
  // A negative encoded end denotes a partial Unicode match.
  ends: Int32Array;
  lineStarts: Int32Array;
  replaceable: number;
}

const foldedDocuments = new WeakMap<Text, { text: Text; sourceOffset: (position: number) => number }>();

function foldWhitespace(doc: Text) {
  const cached = foldedDocuments.get(doc);
  if (cached) return cached;
  const { text, sourceOffset } = foldSearchWhitespace(doc.toString());
  const result = { text: Text.of([text]), sourceOffset };
  foldedDocuments.set(doc, result);
  return result;
}

function searchCursor(state: EditorState, query: SearchQuery, foldedQuery: string | null, wordChars: string) {
  if (foldedQuery === null) return { cursor: query.getCursor(state) };
  const { text, sourceOffset } = foldWhitespace(state.doc);
  const { test } = query;
  const search = new SearchQuery({ ...query, search: foldedQuery, literal: true, test: test && ((_match, _state, from, to) => {
    const start = sourceOffset(from), end = sourceOffset(to);
    return test(state.sliceDoc(start, end), state, start, end);
  }) });
  // Use the same CodeMirror literal matcher for case, Unicode precision, and
  // language-specific word characters, then map results back to editor offsets.
  const input = wordChars ? EditorState.create({ doc: text, extensions: EditorState.languageData.of(() => [{ wordChars }]) }) : text;
  return { cursor: search.getCursor(input), sourceOffset };
}

export function buildSearchIndex(state: EditorState, query: SearchQuery, foldedQuery: string | null, wordChars: string): SearchIndex {
  const starts: number[] = [], ends: number[] = [], lineStarts: number[] = [];
  let replaceable = 0;
  if (query.valid && query.search) {
    let lineEnd = -1;
    const { cursor, sourceOffset } = searchCursor(state, query, foldedQuery, wordChars);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const match = next.value as { from: number; to: number; precise: boolean };
      const { precise } = match;
      const from = sourceOffset ? sourceOffset(match.from) : match.from;
      const to = sourceOffset ? sourceOffset(match.to) : match.to;
      starts.push(from);
      ends.push(precise ? to : ~to);
      if (precise) replaceable++;
      if (from > lineEnd) {
        const line = state.doc.lineAt(from);
        lineStarts.push(line.from);
        lineEnd = line.to;
      }
    }
  }
  return { starts: Int32Array.from(starts), ends: Int32Array.from(ends), lineStarts: Int32Array.from(lineStarts), replaceable };
}

export function scanSearchRequest({ source, query, foldedQuery, wordChars }: SearchRequest): SearchIndex {
  const state = EditorState.create({
    doc: Text.of(source.split("\n")),
    extensions: wordChars ? EditorState.languageData.of(() => [{ wordChars }]) : []
  });
  return buildSearchIndex(state, new SearchQuery(query), foldedQuery, wordChars);
}
