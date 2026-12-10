// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfFindOptions, PdfFitMode, PdfZoomState } from "../src/client/pdfViewer";

const state = vi.hoisted(() => ({
  leases: [] as { url: string; release: ReturnType<typeof vi.fn>; resolve: (value: object) => void; reject: (error: Error) => void }[],
  sessions: [] as { callbacks: Record<string, Function>; options: Record<string, unknown>; show: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn>; setZoom: ReturnType<typeof vi.fn>; showTarget: ReturnType<typeof vi.fn>; location: ReturnType<typeof vi.fn>; zoomState: ReturnType<typeof vi.fn>; pageState: ReturnType<typeof vi.fn>; goToPage: ReturnType<typeof vi.fn>; findText: ReturnType<typeof vi.fn>; clearFind: ReturnType<typeof vi.fn>; goToOutline: ReturnType<typeof vi.fn> }[],
  evict: vi.fn()
}));
vi.mock("../src/client/pdfDocuments", () => ({
  acquirePdfDocument: (url: string) => {
    let resolve!: (value: object) => void, reject!: (error: Error) => void;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const release = vi.fn();
    state.leases.push({ url, release, resolve, reject });
    return { promise, release };
  },
  evictPdfDocument: state.evict, preloadPdf: vi.fn(), preloadPdfRuntime: vi.fn()
}));
vi.mock("../src/client/pdfViewer", () => ({
  PDF_MIN_ZOOM: 10, PDF_MAX_ZOOM: 200,
  PdfViewerSession: class {
    show = vi.fn(); destroy = vi.fn(); showTarget = vi.fn(); findText = vi.fn(); clearFind = vi.fn(); goToOutline = vi.fn();
    zoomState = vi.fn<() => PdfZoomState>(() => ({ zoom: 100, fitMode: "width" }));
    setZoom = vi.fn((zoom: number, fitMode: PdfFitMode = null) => {
      const current = this.zoomState();
      if (current.fitMode === fitMode && (fitMode !== null || current.zoom === zoom)) return;
      const next = { zoom: fitMode === "page" ? 60 : zoom, fitMode };
      this.zoomState.mockReturnValue(next);
      if (fitMode === "page") this.callbacks.onZoom(next.zoom, fitMode);
    });
    location = vi.fn(() => ({ page: 3, x: 10, y: 20 }));
    pageState = vi.fn(() => ({ page: 1, totalPages: 10 }));
    goToPage = vi.fn((page: number) => {
      const totalPages = this.pageState().totalPages;
      const next = { page: Math.max(1, Math.min(totalPages, page)), totalPages };
      this.pageState.mockReturnValue(next);
      this.callbacks.onPageChange(next.page, next.totalPages);
    });
    constructor(_host: unknown, _document: unknown, public callbacks: Record<string, Function>, public options: Record<string, unknown>) {
      this.zoomState.mockReturnValue({ zoom: options.fitMode === "page" ? 60 : Number(options.zoom), fitMode: options.fitMode as PdfFitMode });
      state.sessions.push(this);
    }
  }
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { PdfPreview } from "../src/client/PdfPreview";
import type { PdfTarget } from "../src/client/pdfViewer";
import { createPdfViewMemory, type PdfViewMemory } from "../src/client/pdfViewMemory";

let root: Root, container: HTMLDivElement;
const props = () => ({ url: "/one.pdf", loadingMode: "full" as const, target: null as PdfTarget | null, showOutline: undefined as boolean | undefined, viewMemory: undefined as PdfViewMemory | undefined, onViewportLocation: vi.fn(), onDoubleClickLocation: vi.fn(), onDisplayedUrlChange: vi.fn() });
let current: ReturnType<typeof props>;
async function render(overrides: Partial<typeof current> = {}) {
  current = { ...current, ...overrides };
  await act(async () => { root.render(createElement(PdfPreview, current)); });
}
async function loaded(index: number) { await act(async () => { state.leases[index].resolve({}); }); }
async function painted(index: number) { await act(async () => { state.sessions[index].callbacks.onReady(); }); }
async function pageChanged(index: number, page: number, totalPages: number) {
  await act(async () => {
    state.sessions[index].pageState.mockReturnValue({ page, totalPages });
    state.sessions[index].callbacks.onPageChange(page, totalPages);
  });
}
async function editInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const editPage = (value: string) => editInput(container.querySelector<HTMLInputElement>(".pdf-page-input")!, value);
const findTrigger = () => container.querySelector<HTMLButtonElement>(".pdf-find-trigger")!;
const findInput = () => container.querySelector<HTMLInputElement>(".pdf-find-bar input");
const findStatus = () => container.querySelector(".pdf-find-status")?.textContent;
const findOption = (name: keyof PdfFindOptions) => container.querySelector<HTMLButtonElement>(`.pdf-find-tools button[name="${name}"]`)!;
const findQuery = (text: string, options: Partial<PdfFindOptions> = {}) => ({ text, caseSensitive: false, wholeWord: false, ...options });
async function keydown(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  await act(async () => target.dispatchEvent(event));
  return event;
}
async function chooseZoom(label: string) {
  const trigger = container.querySelector<HTMLButtonElement>(".pdf-zoom-trigger")!;
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const item = [...document.querySelectorAll<HTMLElement>('.pdf-zoom-menu [role="menuitemradio"]')].find(element => element.textContent === label)!;
  expect(item).toBeDefined();
  await act(async () => item.click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.leases.length = state.sessions.length = 0;
  state.evict.mockClear();
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container); current = props();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe("PDFViewer document replacement", () => {
  it("remembers the selected page and zoom across unmounts without replaying a used SyncTeX target", async () => {
    const memory = createPdfViewMemory("alice", "paper", "main.tex");
    const target = { page: 2, x: 20, y: 50, nonce: 1 };
    await render({ viewMemory: memory, target }); await loaded(0);
    expect(state.sessions[0].options.target).toBe(target);
    await act(async () => state.sessions[0].callbacks.onTargetApplied(target));
    await painted(0);
    await pageChanged(0, 6, 10);
    await chooseZoom("150%");
    await act(async () => root.render(null));
    await render(); await loaded(1);
    expect(state.sessions[1].options).toMatchObject({ page: 6, zoom: 150, fitMode: null, target: null });

    await pageChanged(1, 6, 10); await painted(1);
    expect(container.querySelector<HTMLInputElement>(".pdf-page-input")?.value).toBe("6");
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("150%");
    await chooseZoom("editor.pdfFitPage");
    expect(createPdfViewMemory("alice", "paper", "main.tex").read()).toMatchObject({ page: 6, fitMode: "page" });
    await act(async () => root.render(null));
    const newTarget = { page: 3, x: 10, y: 100, nonce: 2 };
    await render({ target: newTarget }); await loaded(2);
    expect(state.sessions[2].options).toMatchObject({ page: 6, fitMode: "page", target: newTarget });

    for (const other of [createPdfViewMemory("eve", "paper", "main.tex"), createPdfViewMemory("alice", "other", "main.tex"),
      createPdfViewMemory("alice", "paper", "appendix.tex")]) {
      expect(other.read()).toEqual({ page: 1, zoom: 100, fitMode: "width" });
    }
  });

  it("keeps the outline tied to the displayed PDF and restores focus after navigation", async () => {
    await render(); await loaded(0); await painted(0);
    const trigger = () => container.querySelector<HTMLButtonElement>(".pdf-outline-toolbar-trigger");
    const panel = () => container.querySelector<HTMLElement>(".pdf-outline-panel");
    expect(trigger()).toBeNull();
    const entries = [
      { id: 0, title: "Introduction", depth: 0, destination: { page: 1, array: [0, { name: "Fit" }] } },
      { id: 1, title: "Results", depth: 1, destination: { page: 2, array: [1, { name: "Fit" }] } }
    ];
    await act(async () => state.sessions[0].callbacks.onOutline(entries, 0));
    await render({ url: "/two.pdf" }); await loaded(1);
    await act(async () => trigger()!.click());
    expect(panel()!.querySelector('[aria-current="location"]')?.textContent).toBe("Introduction");
    expect(document.activeElement?.textContent).toBe("Introduction");
    await keydown(document.activeElement as HTMLElement, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("Results");
    await keydown(document.activeElement as HTMLElement, "Escape");
    expect(panel()).toBeNull(); expect(document.activeElement).toBe(trigger());

    await act(async () => trigger()!.click());
    await act(async () => panel()!.querySelectorAll<HTMLButtonElement>(".pdf-outline-item")[1].click());
    expect(state.sessions[0].goToOutline).toHaveBeenCalledExactlyOnceWith(1);
    expect(state.sessions[1].goToOutline).not.toHaveBeenCalled();
    expect(panel()).toBeNull();
    await painted(1);
    await act(async () => state.sessions[0].callbacks.onOutline(entries, 1));
    expect(trigger()).toBeNull();
  });

  it("lets Escape dismiss a hover-opened outline without taking focus or immediately reopening", async () => {
    await render(); await loaded(0); await painted(0);
    await act(async () => state.sessions[0].callbacks.onOutline([
      { id: 0, title: "Introduction", depth: 0, destination: { page: 1, array: [0, { name: "Fit" }] } }
    ], 0));
    const rail = container.querySelector<HTMLButtonElement>(".pdf-outline-rail")!;
    const panel = () => container.querySelector(".pdf-outline-panel");
    const input = container.querySelector<HTMLInputElement>(".pdf-page-input")!;
    input.focus();
    vi.useFakeTimers();
    try {
      const moveOver = () => act(async () => {
        rail.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
        await vi.advanceTimersByTimeAsync(140);
      });
      await moveOver();
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect((await keydown(input, "Escape")).defaultPrevented).toBe(true);
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(input);
      await moveOver();
      expect(panel()).toBeNull();
      await act(async () => rail.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: input })));
      await moveOver();
      expect(panel()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("hides both outline entry points and closes the panel without reloading the PDF", async () => {
    await render({ showOutline: false }); await loaded(0); await painted(0);
    const trigger = () => container.querySelector<HTMLButtonElement>(".pdf-outline-toolbar-trigger");
    const layer = () => container.querySelector(".pdf-outline-layer");
    const panel = () => container.querySelector(".pdf-outline-panel");
    await act(async () => state.sessions[0].callbacks.onOutline([
      { id: 0, title: "Introduction", depth: 0, destination: { page: 1, array: [0, { name: "Fit" }] } }
    ], 0));
    expect(trigger()).toBeNull();
    expect(layer()).toBeNull();

    await render({ showOutline: true });
    expect(layer()!.querySelector(".pdf-outline-rail")).not.toBeNull();
    await act(async () => trigger()!.click());
    expect(panel()).not.toBeNull();
    await pageChanged(0, 3, 10);
    await render({ showOutline: false });
    expect(trigger()).toBeNull();
    expect(layer()).toBeNull();
    expect(findTrigger().disabled).toBe(false);
    expect(container.querySelector<HTMLInputElement>(".pdf-page-input")?.value).toBe("3");

    await render({ showOutline: true });
    expect(trigger()).not.toBeNull();
    expect(panel()).toBeNull();
    expect(state.leases).toHaveLength(1);
    expect(state.sessions).toHaveLength(1);
  });

  it("scopes Find to the PDF and allows accessible keyboard navigation and closing", async () => {
    await render();
    expect(findTrigger().disabled).toBe(true);
    await loaded(0); await painted(0);
    const outside = document.createElement("textarea"); container.append(outside); outside.focus();
    expect((await keydown(outside, "f", { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(findInput()).toBeNull();

    const pageInput = container.querySelector<HTMLInputElement>(".pdf-page-input")!;
    pageInput.focus();
    expect((await keydown(pageInput, "f", { metaKey: true })).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(findInput());
    expect(state.sessions[0].findText).not.toHaveBeenCalled();
    await editInput(findInput()!, "  paper  ");
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(findQuery("paper"));
    expect(findStatus()).toBe("editor.pdfFind.searching");
    await act(async () => state.sessions[0].callbacks.onFindResult({ current: 1, total: 8 }));
    expect(findStatus()).toContain("1 / 8");
    await keydown(findInput()!, "Enter"); await keydown(findInput()!, "Enter", { shiftKey: true });
    expect(state.sessions[0].findText.mock.calls.slice(-2)).toEqual([[findQuery("paper"), "next"], [findQuery("paper"), "previous"]]);
    expect((await keydown(findInput()!, "Escape")).defaultPrevented).toBe(true);
    expect(findInput()).toBeNull();
    expect(document.activeElement).toBe(pageInput);
    expect(state.sessions[0].clearFind).toHaveBeenCalledOnce();
    expect(state.sessions[0].goToPage).not.toHaveBeenCalled();

    await act(async () => findTrigger().click());
    expect(document.activeElement).toBe(findInput());
    expect(findInput()!.value).toBe("");
    await editInput(findInput()!, "missing");
    await act(async () => state.sessions[0].callbacks.onFindResult({ current: 0, total: 0 }));
    expect(findStatus()).toBe("editor.search.noMatches");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfFind.next"]')?.disabled).toBe(true);
  });

  it("applies case and whole-word toggles without changing the search text", async () => {
    await render(); await loaded(0); await painted(0);
    await act(async () => findTrigger().click());
    const caseSensitive = findOption("caseSensitive"), wholeWord = findOption("wholeWord");
    expect(caseSensitive.getAttribute("aria-pressed")).toBe("false");
    expect(wholeWord.getAttribute("aria-pressed")).toBe("false");
    await act(async () => caseSensitive.click());
    expect(state.sessions[0].findText).not.toHaveBeenCalled();

    await editInput(findInput()!, "Model");
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(findQuery("Model", { caseSensitive: true }));
    await act(async () => state.sessions[0].callbacks.onFindResult({ current: 1, total: 3 }));
    await act(async () => wholeWord.click());
    expect(findInput()!.value).toBe("Model");
    expect(wholeWord.getAttribute("aria-pressed")).toBe("true");
    expect(findStatus()).toBe("editor.pdfFind.searching");
    const strictQuery = findQuery("Model", { caseSensitive: true, wholeWord: true });
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(strictQuery);
    await keydown(findInput()!, "Enter");
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(strictQuery, "next");
    await act(async () => caseSensitive.click());
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(findQuery("Model", { wholeWord: true }));
  });

  it("searches the painted document and keeps the query when switching to a new PDF", async () => {
    await render(); await loaded(0); await painted(0);
    await act(async () => findTrigger().click());
    await render({ url: "/two.pdf" }); await loaded(1);
    await editInput(findInput()!, "same query");
    await act(async () => findOption("wholeWord").click());
    const query = findQuery("same query", { wholeWord: true });
    await act(async () => state.sessions[0].callbacks.onFindResult({ current: 2, total: 3 }));
    expect(state.sessions[0].findText).toHaveBeenLastCalledWith(query);
    expect(state.sessions[1].findText).not.toHaveBeenCalled();
    expect(findStatus()).toContain("2 / 3");
    await painted(1);
    expect(state.sessions[1].findText).toHaveBeenCalledExactlyOnceWith(query);
    expect(findInput()!.value).toBe("same query");
    await act(async () => state.sessions[0].callbacks.onFindResult({ current: 3, total: 3 }));
    expect(findStatus()).toBe("editor.pdfFind.searching");
    await act(async () => state.sessions[1].callbacks.onFindResult({ current: 1, total: 2 }));
    expect(findStatus()).toContain("1 / 2");
    expect(state.sessions[0].destroy).toHaveBeenCalledOnce();
  });

  it("selects fit modes and numeric zoom presets from a single menu and leaves fit mode on manual zoom", async () => {
    await render(); await loaded(0); await painted(0);
    expect(container.querySelector(".pdf-fit-width")).toBeNull();
    await chooseZoom("75%");
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("75%");
    expect(state.sessions[0].setZoom).toHaveBeenLastCalledWith(75, null);
    expect(document.querySelector(".pdf-zoom-menu")).toBeNull();
    await chooseZoom("editor.pdfFitPage");
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("60%");
    expect(state.sessions[0].setZoom).toHaveBeenLastCalledWith(60, "page");
    await act(async () => container.querySelector<HTMLButtonElement>(".pdf-zoom-trigger")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.querySelector('.pdf-zoom-menu [aria-checked="true"]')?.textContent).toBe("editor.pdfFitPage");
    await chooseZoom("editor.pdfFitWidth");
    expect(state.sessions[0].setZoom).toHaveBeenLastCalledWith(100, "width");
    await chooseZoom("100%");
    expect(state.sessions[0].setZoom).toHaveBeenLastCalledWith(100, null);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfZoomIn"]')!.click());
    expect(state.sessions[0].setZoom).toHaveBeenLastCalledWith(110, null);
    await chooseZoom("25%");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfZoomOut"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfZoomOut"]')!.click());
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("10%");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfZoomOut"]')?.disabled).toBe(true);
    await chooseZoom("200%");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfZoomIn"]')?.disabled).toBe(true);
  });

  it("retains fit mode through loading/recompilation and reads the new PDF's fitted percentage only on publication", async () => {
    await render(); await chooseZoom("editor.pdfFitPage"); await loaded(0);
    expect(state.sessions[0].options.fitMode).toBe("page");
    await painted(0);
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("60%");
    await render({ url: "/two.pdf" }); await loaded(1);
    expect(state.sessions[1].options).toMatchObject({ zoom: 60, fitMode: "page" });
    state.sessions[1].zoomState.mockReturnValue({ zoom: 40, fitMode: "page" });
    await act(async () => state.sessions[1].callbacks.onZoom(40, "page"));
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("60%");
    await painted(1);
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("40%");
    await act(async () => state.sessions[0].callbacks.onZoom(100));
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("40%");
    await act(async () => state.sessions[1].callbacks.onZoom(65));
    expect(state.sessions[1].setZoom).toHaveBeenLastCalledWith(65, null);
    expect(state.leases).toHaveLength(2);
  });

  it("publishes page controls only for the displayed PDF, follows scrolls, and disables first/last boundaries", async () => {
    await render();
    const previous = () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfPreviousPage"]')!;
    const next = () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfNextPage"]')!;
    const input = () => container.querySelector<HTMLInputElement>(".pdf-page-input")!;
    expect(previous().disabled).toBe(true); expect(next().disabled).toBe(true); expect(input().disabled).toBe(true);
    await loaded(0); await pageChanged(0, 3, 10);
    expect(input().disabled).toBe(true);
    await painted(0);
    expect(input().value).toBe("3"); expect(container.querySelector(".pdf-page-total")?.textContent).toBe("/ 10");
    await act(async () => previous().click());
    expect(state.sessions[0].goToPage).toHaveBeenLastCalledWith(2); expect(input().value).toBe("2");
    await act(async () => { next().click(); next().click(); });
    expect(state.sessions[0].goToPage).toHaveBeenLastCalledWith(4); expect(input().value).toBe("4");
    await pageChanged(0, 10, 10);
    expect(next().disabled).toBe(true); expect(previous().disabled).toBe(false);
    await pageChanged(0, 1, 1);
    expect(previous().disabled).toBe(true); expect(next().disabled).toBe(true);
    expect(state.leases).toHaveLength(1);
  });

  it("commits page drafts on Enter or blur, preserves them during scrolling, and resets invalid or cancelled input", async () => {
    await render(); await loaded(0); await painted(0);
    const input = container.querySelector<HTMLInputElement>(".pdf-page-input")!;
    const enter = () => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await editPage("5"); await pageChanged(0, 2, 10);
    expect(input.value).toBe("5");
    await enter(); expect(input.value).toBe("5");
    expect(state.sessions[0].goToPage).toHaveBeenLastCalledWith(5);
    await editPage("999"); await enter(); expect(input.value).toBe("10");
    await editPage("0"); await enter(); expect(input.value).toBe("1");
    state.sessions[0].goToPage.mockClear();
    for (const invalid of ["", "abc", "2.5", "-1"]) {
      await editPage(invalid); await enter(); expect(input.value).toBe("1");
    }
    expect(state.sessions[0].goToPage).not.toHaveBeenCalled();
    await editPage("7");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(input.value).toBe("1"); expect(state.sessions[0].goToPage).not.toHaveBeenCalled();
    await act(async () => input.focus());
    await editPage("6");
    await act(async () => input.blur());
    expect(input.value).toBe("6"); expect(state.sessions[0].goToPage).toHaveBeenCalledExactlyOnceWith(6);
  });

  it("keeps navigation tied to the visible document until replacement and ignores stale page events afterwards", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ url: "/two.pdf" }); await loaded(1);
    await pageChanged(1, 1, 2);
    expect(container.querySelector(".pdf-page-total")?.textContent).toBe("/ 10");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfNextPage"]')!.click());
    expect(state.sessions[0].goToPage).toHaveBeenCalledExactlyOnceWith(2);
    expect(state.sessions[1].goToPage).not.toHaveBeenCalled();
    await pageChanged(1, 2, 2); await painted(1);
    expect(container.querySelector<HTMLInputElement>(".pdf-page-input")?.value).toBe("2");
    expect(container.querySelector(".pdf-page-total")?.textContent).toBe("/ 2");
    await pageChanged(0, 8, 10);
    expect(container.querySelector<HTMLInputElement>(".pdf-page-input")?.value).toBe("2");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.pdfPreviousPage"]')!.click());
    expect(state.sessions[1].goToPage).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("does not publish a loaded PDF until a visible page has painted", async () => {
    await render(); await loaded(0);
    expect(current.onDisplayedUrlChange).not.toHaveBeenCalled();
    expect(container.textContent).toContain("editor.loadingPdf");
    await painted(0);
    expect(state.sessions[0].show).toHaveBeenCalledOnce();
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/one.pdf");
    expect(container.querySelector(".pdf-initial-state")).toBeNull();
  });

  it("keeps the old viewer and lease until the replacement paints, preserving the reading position", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ url: "/two.pdf" });
    expect(state.sessions[0].destroy).not.toHaveBeenCalled();
    expect(state.leases[0].release).not.toHaveBeenCalled();
    expect(container.querySelector(".pdf-loading-overlay")).not.toBeNull();
    await loaded(1);
    expect(state.sessions[1].options.location).toEqual({ page: 3, x: 10, y: 20 });
    expect(state.sessions[0].destroy).not.toHaveBeenCalled();
    await painted(1);
    expect(state.sessions[0].destroy).toHaveBeenCalledOnce();
    expect(state.leases[0].release).toHaveBeenCalledOnce();
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/two.pdf");
  });

  it("preserves the old PDF on download/render failure and supports retry", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ url: "/two.pdf" }); await loaded(1);
    await act(async () => state.sessions[1].callbacks.onError());
    expect(state.sessions[1].destroy).toHaveBeenCalledOnce();
    expect(state.leases[1].release).toHaveBeenCalledOnce();
    expect(state.sessions[0].destroy).not.toHaveBeenCalled();
    expect(container.querySelector(".pdf-load-error-overlay")).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".pdf-load-error-overlay button")!.click());
    expect(state.evict).toHaveBeenCalledWith("/two.pdf", "full");
    await loaded(2); await painted(2);
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/two.pdf");
    expect(container.querySelector(".pdf-load-error-overlay")).toBeNull();
  });

  it("replaces the initial loading state with a retry action when viewer initialization fails", async () => {
    await render(); await loaded(0);
    await act(async () => state.sessions[0].callbacks.onError());
    expect(container.querySelector(".pdf-loading")).toBeNull();
    expect(container.textContent).toContain("editor.pdfLoadFailed");
    expect(state.sessions[0].destroy).toHaveBeenCalledOnce();
    expect(state.leases[0].release).toHaveBeenCalledOnce();
    expect(current.onDisplayedUrlChange).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>(".pdf-initial-state button")!.click());
    expect(state.evict).toHaveBeenCalledWith("/one.pdf", "full");
    expect(container.querySelector(".pdf-loading")).not.toBeNull();
    await loaded(1); await painted(1);
    expect(container.querySelector(".pdf-initial-state")).toBeNull();
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/one.pdf");
  });

  it("ignores a stale initialization error after switching to a replacement document", async () => {
    await render(); await loaded(0);
    await render({ url: "/two.pdf" }); await loaded(1); await painted(1);
    await act(async () => state.sessions[0].callbacks.onError());
    expect(container.textContent).not.toContain("editor.pdfLoadFailed");
    expect(container.querySelector(".pdf-loading-overlay")).toBeNull();
    expect(state.sessions[1].destroy).not.toHaveBeenCalled();
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/two.pdf");
  });

  it("ignores stale downloads and render completions after a fast document switch", async () => {
    await render(); await loaded(0);
    await render({ url: "/two.pdf" });
    expect(state.sessions[0].destroy).toHaveBeenCalledOnce();
    await painted(0);
    expect(current.onDisplayedUrlChange).not.toHaveBeenCalled();
    await render({ url: "/three.pdf" }); await loaded(1);
    expect(state.sessions).toHaveLength(1);
    expect(state.leases[1].release).toHaveBeenCalledOnce();
    await loaded(2); await painted(1);
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("/three.pdf");
  });

  it("rejects old-document coordinates while a new PDF is loading", async () => {
    await render(); await loaded(0); await painted(0);
    state.sessions[0].callbacks.onDoubleClick({ page: 1, x: 2, y: 3 });
    expect(current.onDoubleClickLocation).toHaveBeenCalledOnce();
    current.onDoubleClickLocation.mockClear();
    await render({ url: "/two.pdf" });
    state.sessions[0].callbacks.onDoubleClick({ page: 1, x: 2, y: 3 });
    state.sessions[0].callbacks.onLocation({ page: 1, x: 2, y: 3 });
    expect(current.onDoubleClickLocation).not.toHaveBeenCalled();
    expect(current.onViewportLocation).not.toHaveBeenCalled();
  });

  it("does not refetch on translation/callback changes and passes zoom to both viewers", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ onDisplayedUrlChange: vi.fn() });
    expect(state.leases).toHaveLength(1);
    await render({ url: "/two.pdf" }); await loaded(1);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="editor.pdfZoomIn"]')!.click());
    for (const session of state.sessions) expect(session.setZoom).toHaveBeenLastCalledWith(110, null);
    await chooseZoom("editor.pdfFitWidth");
    for (const session of state.sessions) expect(session.setZoom).toHaveBeenLastCalledWith(100, "width");
  });

  it("uses the latest jump target when loading finishes and forwards subsequent target changes", async () => {
    await render();
    const target = { page: 8, x: 20, y: 40, nonce: 1 };
    await render({ target }); await loaded(0);
    expect(state.sessions[0].options.target).toEqual(target);
    await painted(0);
    await render({ target: { ...target, nonce: 2 } });
    expect(state.sessions[0].showTarget).toHaveBeenLastCalledWith({ ...target, nonce: 2 });
    await render({ target: null });
    expect(state.sessions[0].showTarget).toHaveBeenLastCalledWith(null);
    expect(state.leases).toHaveLength(1);
  });

  it("carries pinch zoom from the visible PDF into its pending replacement without refetching or accepting stale zoom", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ url: "/two.pdf" });
    await act(async () => state.sessions[0].callbacks.onZoom(123.4));
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("123%");
    await loaded(1);
    expect(state.sessions[1].options.zoom).toBe(123.4);
    await act(async () => state.sessions[1].callbacks.onZoom(180));
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("123%");
    await act(async () => state.sessions[0].callbacks.onZoom(145));
    expect(state.sessions[1].setZoom).toHaveBeenLastCalledWith(145, null);
    await painted(1);
    await act(async () => state.sessions[0].callbacks.onZoom(70));
    expect(container.querySelector(".pdf-zoom-value")?.textContent).toBe("145%");
    expect(state.leases).toHaveLength(2);
  });

  it("releases pending/displayed resources on unmount and ignores late responses", async () => {
    await render(); await loaded(0); await painted(0);
    await render({ url: "/two.pdf" });
    await act(async () => root.unmount());
    expect(state.sessions[0].destroy).toHaveBeenCalledOnce();
    for (const lease of state.leases) expect(lease.release).toHaveBeenCalledOnce();
    expect(current.onDisplayedUrlChange).toHaveBeenLastCalledWith("");
    await loaded(1);
    expect(state.sessions).toHaveLength(1);
  });

  it("keeps only the surviving StrictMode request alive", async () => {
    await act(async () => root.render(createElement(StrictMode, null, createElement(PdfPreview, current))));
    expect(state.leases).toHaveLength(2);
    expect(state.leases[0].release).toHaveBeenCalledOnce();
    await loaded(0); expect(state.sessions).toHaveLength(0);
    await loaded(1); await painted(0);
    expect(state.sessions).toHaveLength(1);
    expect(state.leases[1].release).not.toHaveBeenCalled();
  });
});
