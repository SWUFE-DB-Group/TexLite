// @vitest-environment happy-dom
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchOverview } from "../src/client/editorSearchOverview";
import { editorSearchState, getEditorSearchMatches, setEditorSearchOpen } from "../src/client/editorSearch";

const openSearchPanel = (view: EditorView) => view.dispatch({ effects: setEditorSearchOpen.of(true) });
const closeSearchPanel = (view: EditorView) => view.dispatch({ effects: setEditorSearchOpen.of(false) });

afterEach(() => { document.body.replaceChildren(); });

interface PendingMeasure {
  key?: unknown;
  read: (view: EditorView) => unknown;
  write?: (layout: unknown, view: EditorView) => void;
}

function fixture(source: string) {
  let state = EditorState.create({ doc: source, extensions: [editorSearchState] });
  const dom = document.createElement("div"), scrollDOM = document.createElement("div");
  dom.append(scrollDOM); document.body.append(dom);
  const requests = new Map<unknown, PendingMeasure>();
  let height = 200;
  Object.defineProperties(scrollDOM, {
    clientHeight: { get: () => height }, clientWidth: { get: () => 480 },
    scrollHeight: { get: () => state.doc.lines * 20 }
  });
  dom.getBoundingClientRect = () => ({ top: 10, right: 510 } as DOMRect);
  scrollDOM.getBoundingClientRect = () => ({ top: 60, right: 510, width: 500 } as DOMRect);
  const lineBlockAt = vi.fn((from: number) => ({ top: (state.doc.lineAt(from).number - 1) * 20 }));
  let overview: SearchOverview;
  const view = {
    dom, scrollDOM, documentPadding: { top: 0 }, lineBlockAt, plugin: () => null,
    lineBlockAtHeight: (y: number) => state.doc.line(Math.floor(y / 20) + 1),
    get state() { return state; },
    requestMeasure(request: PendingMeasure) { requests.set(request.key, request); },
    dispatch(spec: TransactionSpec) {
      const startState = state, transaction = state.update(spec); state = transaction.state;
      overview.update({ state, startState, docChanged: transaction.docChanged, selectionSet: transaction.selection !== undefined, geometryChanged: transaction.docChanged } as ViewUpdate);
    }
  } as unknown as EditorView;
  overview = new SearchOverview(view);
  const measure = () => { const pending = [...requests.values()]; requests.clear(); pending.forEach(request => request.write?.(request.read(view), view)); };
  return { view, overview, lineBlockAt, measure,
    resize(value: number) { height = value; overview.update({ geometryChanged: true } as ViewUpdate); measure(); },
    positions: () => [...overview.dom.children].map(marker => Number.parseFloat((marker as HTMLElement).style.top)) };
}

describe("search match overview", () => {
  it("marks off-screen hits across the whole document and tracks query options, edits and panel closure", () => {
    const lines = Array.from({ length: 100 }, (_, i) => [0, 49, 99].includes(i) ? "model Model" : "prose");
    const h = fixture(lines.join("\n"));
    openSearchPanel(h.view);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "model", caseSensitive: true })) });
    h.measure();
    expect(h.positions()).toEqual([0, 98, 198]);
    expect(h.overview.dom.style.top).toBe("50px");
    expect(h.overview.dom.style.right).toBe("20px");
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "MODEL", caseSensitive: true })) });
    h.measure(); expect(h.overview.dom.hidden).toBe(true);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "model", wholeWord: true })) });
    h.view.dispatch({ changes: { from: 0, to: 11, insert: "models" } });
    h.measure(); expect(h.positions()).toEqual([98, 198]);
    closeSearchPanel(h.view); h.measure();
    expect(h.overview.dom.hidden).toBe(true);
    expect(h.positions()).toEqual([]);
    h.overview.destroy();
  });

  it("coalesces dense hits, reuses matches during selection changes, and realigns after resize", () => {
    const h = fixture("x x x\n".repeat(10_000));
    openSearchPanel(h.view);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "x" })) });
    h.measure(); expect(h.positions().length).toBeLessThanOrEqual(100);
    expect(h.lineBlockAt.mock.calls.length).toBeLessThanOrEqual(100);
    const marker = h.overview.dom.firstElementChild;
    h.lineBlockAt.mockClear();
    h.resize(200);
    expect(h.lineBlockAt).not.toHaveBeenCalled();
    expect(h.overview.dom.firstElementChild).toBe(marker);
    h.view.dispatch({ selection: { anchor: 0, head: 1 } });
    h.measure(); expect(h.lineBlockAt).not.toHaveBeenCalled();
    h.resize(100);
    expect(h.positions().length).toBeLessThanOrEqual(50);
    expect(Math.max(...h.positions())).toBeLessThanOrEqual(98);
    h.overview.destroy();
  });

  it("clears invalid regex results and does not publish a queued measurement after destruction", () => {
    const h = fixture("model\nmodel");
    openSearchPanel(h.view);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "model" })) });
    h.measure(); expect(h.overview.dom.hidden).toBe(false);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "[", regexp: true })) });
    h.measure(); expect(h.overview.dom.hidden).toBe(true);
    h.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "model" })) });
    h.overview.destroy(); h.measure();
    expect(h.overview.dom.isConnected).toBe(false);
    expect(h.positions()).toEqual([]);
  });

  it("matches exact lineBlockAt bins under line wrapping without dropping bands or scanning linearly", () => {
    for (const doc of [
      "x\n".repeat(500) + ("x ".repeat(250) + "\n").repeat(60),
      ("x ".repeat(250) + "\n").repeat(60) + "x\n".repeat(500)
    ]) {
      const parent = document.createElement("div");
      document.body.append(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({ doc, extensions: [EditorView.lineWrapping, editorSearchState] })
      });
      const requests = new Map<unknown, PendingMeasure>();
      const height = 400;
      const scrollHeight = view.contentHeight;
      Object.defineProperties(view.scrollDOM, {
        clientHeight: { configurable: true, get: () => height },
        clientWidth: { configurable: true, get: () => 480 },
        scrollHeight: { configurable: true, get: () => scrollHeight }
      });
      view.dom.getBoundingClientRect = () => ({ top: 0, right: 500 } as DOMRect);
      view.scrollDOM.getBoundingClientRect = () => ({ top: 0, right: 500, width: 500 } as DOMRect);
      const lineBlockAt = vi.spyOn(view, "lineBlockAt");
      vi.spyOn(view, "requestMeasure").mockImplementation((request) => {
        if (request) requests.set(request.key, request as PendingMeasure);
      });
      const overview = new SearchOverview(view);
      view.dispatch({ effects: [setEditorSearchOpen.of(true), setSearchQuery.of(new SearchQuery({ search: "x", literal: true }))] });
      overview.update({ state: view.state, startState: view.state, docChanged: false, selectionSet: false, geometryChanged: false, heightChanged: false } as unknown as ViewUpdate);
      lineBlockAt.mockClear();
      for (const req of requests.values()) req.write?.(req.read(view), view);
      const rendered = [...overview.dom.children].map((marker) => Number.parseFloat((marker as HTMLElement).style.top));
      const callCount = lineBlockAt.mock.calls.length;

      lineBlockAt.mockRestore();
      const matches = getEditorSearchMatches(view.state);
      const expected = new Set<number>();
      for (const start of matches.lineStarts) {
        const y = view.lineBlockAt(start).top + view.documentPadding.top;
        expected.add(Math.max(0, Math.min(height - 2, Math.floor(y / scrollHeight * height / 2) * 2)));
      }
      expect(rendered).toEqual([...expected].sort((a, b) => a - b));
      expect(callCount).toBeLessThan(matches.lineStarts.length);
      overview.destroy();
      view.destroy();
    }
  });

  it("realigns markers on heightChanged even when scrollHeight stays clamped to clientHeight", () => {
    let lineHeight = 20;
    let state = EditorState.create({ doc: "a\nb\nc\nd\nmodel", extensions: [editorSearchState] });
    const dom = document.createElement("div"), scrollDOM = document.createElement("div");
    dom.append(scrollDOM); document.body.append(dom);
    const requests = new Map<unknown, PendingMeasure>();
    Object.defineProperties(scrollDOM, {
      clientHeight: { get: () => 200 }, clientWidth: { get: () => 480 },
      scrollHeight: { get: () => 200 }
    });
    dom.getBoundingClientRect = () => ({ top: 0, right: 500 } as DOMRect);
    scrollDOM.getBoundingClientRect = () => ({ top: 0, right: 500, width: 500 } as DOMRect);
    let overview: SearchOverview;
    const view = {
      dom, scrollDOM, documentPadding: { top: 0 }, plugin: () => null,
      get contentHeight() { return state.doc.lines * lineHeight; },
      lineBlockAt: (from: number) => ({ top: (state.doc.lineAt(from).number - 1) * lineHeight }),
      get state() { return state; },
      requestMeasure(request: PendingMeasure) { requests.set(request.key, request); },
      dispatch(spec: TransactionSpec) {
        const startState = state, transaction = state.update(spec); state = transaction.state;
        overview.update({ state, startState, docChanged: transaction.docChanged, selectionSet: false, geometryChanged: false, heightChanged: false } as ViewUpdate);
      }
    } as unknown as EditorView;
    overview = new SearchOverview(view);
    const measure = () => { const pending = [...requests.values()]; requests.clear(); pending.forEach((req) => req.write?.(req.read(view), view)); };
    openSearchPanel(view);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "model", literal: true })) });
    measure();
    expect([...overview.dom.children].map((m) => Number.parseFloat((m as HTMLElement).style.top))).toEqual([80]);

    // Changing line height / folding inside a short doc keeps scrollHeight=200.
    lineHeight = 30;
    overview.update({ state, startState: state, docChanged: false, selectionSet: false, geometryChanged: true, heightChanged: true } as ViewUpdate);
    measure();
    expect([...overview.dom.children].map((m) => Number.parseFloat((m as HTMLElement).style.top))).toEqual([120]);
    overview.destroy();
  });
});
