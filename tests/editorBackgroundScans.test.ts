// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView, type ViewPlugin, type DecorationSet } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserSpellCheckIgnores } from "../src/client/browserSpellCheck";
import { buildSpellIndex, type SpellIndexRequest } from "../src/client/browserSpellIndex";
import { scanSearchRequest, type SearchRequest } from "../src/client/editorSearchIndex";
import { editorSearchHighlights, editorSearchState, navigateEditorSearch, replaceEditorSearchMatch, setEditorSearchOpen } from "../src/client/editorSearch";
import * as mask from "../src/shared/latexSpellMask";

const workers: TestWorker[] = [];
class TestWorker {
  onmessage?: (event: { data: unknown }) => void;
  requests: (SearchRequest | SpellIndexRequest)[] = [];
  terminate = vi.fn();
  constructor() { workers.push(this); }
  postMessage(request: SearchRequest | SpellIndexRequest) { this.requests.push(request); }
  finish() {
    const input = this.requests.at(-1)!;
    this.onmessage?.({ data: "query" in input ? scanSearchRequest(input) : buildSpellIndex(input) });
  }
}

let view: EditorView;
const query = new SearchQuery({ search: "foo bar", replace: "X", literal: true });
function searchView() {
  view = new EditorView({ parent: document.body, state: EditorState.create({
    doc: "foo\n bar\n".repeat(5000), extensions: [editorSearchState, editorSearchHighlights]
  }) });
  view.dispatch({ effects: [setEditorSearchOpen.of(true), setSearchQuery.of(query)] });
  return () => view.plugin(editorSearchHighlights)!.matches;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("Worker", TestWorker);
});
afterEach(() => {
  view?.destroy();
  workers.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("editor background scans", () => {
  it("debounces document edits, ignores stale results and cancels on panel close", () => {
    const cursor = vi.spyOn(SearchQuery.prototype, "getCursor");
    const matches = searchView();
    for (let i = 0; i < 10; i++) view.dispatch({ changes: { from: 0, insert: "a" } });
    expect(cursor).not.toHaveBeenCalled();
    expect(workers).toHaveLength(0);
    vi.advanceTimersByTime(150);
    expect(workers).toHaveLength(1);
    expect(workers[0].requests).toHaveLength(1);
    expect(cursor).not.toHaveBeenCalled();
    view.dispatch({ changes: { from: 10, to: 18 } });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    workers[0].finish();
    expect(matches()).toBeNull();
    vi.advanceTimersByTime(150);
    view.dispatch({ selection: { anchor: 11 } });
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...query, replace: "other" })) });
    workers[1].finish();
    expect(matches()?.length).toBe(4999);
    expect(matches()?.at(0)).toMatchObject({ from: 11, to: 19 });
    expect(workers[1].requests).toHaveLength(1);
    view.dispatch({ changes: { from: 0, insert: "b" } });
    vi.advanceTimersByTime(150);
    view.dispatch({ effects: setEditorSearchOpen.of(false) });
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    workers[1].finish();
    expect(matches()).toBeNull();
  });

  it("uses live offsets for navigation and replacement before a scan finishes", () => {
    searchView();
    view.dispatch({ changes: { from: 0, insert: "prefix " } });
    expect(navigateEditorSearch(view, true)).toBe(true);
    expect(view.state.selection.main).toMatchObject({ from: 7, to: 15 });
    view.dispatch({ changes: { from: 0, insert: "!" } });
    expect(replaceEditorSearchMatch(view, true)).toBe(true);
    expect(view.state.doc.toString()).toBe("!prefix " + "X\n".repeat(5000));
  });

  it("keeps deferred scanning available when workers cannot start", () => {
    vi.stubGlobal("Worker", class { constructor() { throw new Error("unavailable"); } });
    const matches = searchView();
    expect(matches()).toBeNull();
    vi.advanceTimersByTime(150);
    expect(matches()?.length).toBe(5000);
  });

  it("defers the initial mask, decorates only visible ranges and drops superseded scans", () => {
    const scan = vi.spyOn(mask, "ignoredLatexRanges");
    const plugin = browserSpellCheckIgnores(true, ["domain"]) as ViewPlugin<{ decorations: DecorationSet }>;
    view = new EditorView({ parent: document.body, state: EditorState.create({
      doc: "Domain $math$ prose\n".repeat(12_000), extensions: [plugin]
    }) });
    expect(scan).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(scan).not.toHaveBeenCalled();
    workers[0].finish();
    const marks = () => view.plugin(plugin)!.decorations;
    expect(marks().size).toBeGreaterThan(0);
    expect(marks().size).toBeLessThan(24_000);
    marks().between(0, view.state.doc.length, (from, to) => {
      expect(view.visibleRanges.some(range => from >= range.from && to <= range.to)).toBe(true);
    });
    view.dispatch({ changes: { from: 0, insert: "a" } });
    vi.advanceTimersByTime(200);
    view.dispatch({ changes: { from: 0, insert: "b" } });
    const before = marks();
    workers[0].finish();
    expect(marks()).toBe(before);
    vi.advanceTimersByTime(200);
    view.destroy();
    expect(workers[1].terminate).toHaveBeenCalledOnce();
  });

  it("checks dictionary words only in prose, preserving Unicode and original offsets", () => {
    const source = "Ångström $Ångström$ \\cite{Ångström} % Ångström\nDOMAIN";
    const pairs = buildSpellIndex({ source, latex: true, dictionary: new Set(["ångström", "domain"]) });
    const spans = [];
    for (let i = 0; i < pairs.length; i += 2) spans.push(source.slice(pairs[i], pairs[i + 1]));
    expect(spans).toEqual(["Ångström", "$Ångström$", "\\cite{Ångström}", "% Ångström", "DOMAIN"]);
  });
});
