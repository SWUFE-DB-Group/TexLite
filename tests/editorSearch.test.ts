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

  it("shares the index across navigation and replacement input, but rebuilds it after source or matching options change", () => {
    const state = EditorState.create({ doc: "Section\nsection\nsection" });
    const query = new SearchQuery({ search: "section" });
    const scan = vi.spyOn(SearchQuery.prototype, "getCursor");
    try {
      const index = getEditorSearchMatches(state, query);
      const moved = state.update({ selection: { anchor: 8, head: 15 } }).state;
      const reused = getEditorSearchMatches(moved, new SearchQuery({ search: "section", replace: "Chapter" }));
      expect(reused.lineStarts).toEqual([0, 8, 16]);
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
