import { EditorState } from "@codemirror/state";
import { SearchQuery } from "@codemirror/search";
import { describe, expect, it, vi } from "vitest";
import { getEditorSearchMatches } from "../src/client/editorSearch";

describe("editor search helpers", () => {
  const state = EditorState.create({ doc: "section Section subsection section" });

  it("counts all matches using the active search options", () => {
    expect(getEditorSearchMatches(state, new SearchQuery({ search: "section" })).length).toBe(4);
    expect(getEditorSearchMatches(state, new SearchQuery({ search: "section", caseSensitive: true })).length).toBe(3);
    expect(getEditorSearchMatches(state, new SearchQuery({ search: "section", wholeWord: true })).length).toBe(3);
  });

  it("matches whitespace runs across lines without losing source offsets or treating punctuation as regex", () => {
    const state = EditorState.create({ doc: "    foo. bar\r\nfoo.\r\n  bar\nfoo.\t  bar\nfoox bar\nfoo.bar" });
    const query = new SearchQuery({ search: "foo.   bar", literal: true });
    const matches = getEditorSearchMatches(state, query);
    expect(matches.length).toBe(3);
    expect(Array.from({ length: matches.length }, (_, i) => {
      const { from, to } = matches.at(i);
      return state.sliceDoc(from, to);
    })).toEqual(["foo. bar", "foo.\n  bar", "foo.\t  bar"]);
    expect(Array.from(matches.lineStarts)).toEqual([1, 2, 4].map(line => state.doc.line(line).from));
    expect(getEditorSearchMatches(state, new SearchQuery({ search: "    ", literal: true })).length).toBe(1);
  });

  it("honors case, custom word boundaries and partial Unicode matches in folded searches", () => {
    const state = EditorState.create({
      doc: "-foo\n bar foo\tBAR foo\n bar- i  bar \uFB03\n bar",
      extensions: EditorState.languageData.of(() => [{ wordChars: "-" }])
    });
    const phrase = new SearchQuery({ search: "foo bar", wholeWord: true });
    const matches = getEditorSearchMatches(state, phrase);
    expect(matches.length).toBe(1);
    expect(state.sliceDoc(matches.at(0).from, matches.at(0).to)).toBe("foo\tBAR");
    expect(getEditorSearchMatches(state, new SearchQuery({ ...phrase, caseSensitive: true })).length).toBe(0);
    const partial = getEditorSearchMatches(state, new SearchQuery({ search: "i bar" }));
    expect(partial.length).toBe(2);
    expect(partial.replaceable).toBe(1);
    expect(partial.at(1).precise).toBe(false);
  });

  it("shares the index across navigation and replacement input, but rebuilds it after source or matching options change", () => {
    const state = EditorState.create({ doc: "Section\nsection\nsection" });
    const query = new SearchQuery({ search: "section" });
    const scan = vi.spyOn(SearchQuery.prototype, "getCursor");
    try {
      const index = getEditorSearchMatches(state, query);
      const moved = state.update({ selection: { anchor: 8, head: 15 } }).state;
      const reused = getEditorSearchMatches(moved, new SearchQuery({ search: "section", replace: "Chapter" }));
      expect(Array.from(reused.lineStarts)).toEqual([0, 8, 16]);
      expect(reused.selected(moved.selection.main)).toBe(1);
      expect(scan).toHaveBeenCalledTimes(1);
      const sensitive = new SearchQuery({ search: query.search, caseSensitive: true });
      expect(getEditorSearchMatches(moved, sensitive).length).toBe(2);
      const edited = moved.update({ changes: { from: 0, to: 7, insert: "section" } }).state;
      expect(getEditorSearchMatches(edited, sensitive).length).toBe(3);
      expect(index.length).toBe(3);
    } finally { scan.mockRestore(); }
  });
});
