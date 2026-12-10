// @vitest-environment happy-dom
import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ viewers: [] as any[], failConstructor: false, observers: [] as { callback: () => void; disconnect: ReturnType<typeof vi.fn> }[], frames: new Map<number, FrameRequestCallback>() }));
vi.mock("pdfjs-dist", () => ({ AnnotationMode: { ENABLE: 1 }, AnnotationEditorType: { DISABLE: -1 } }));
vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => ({
  RenderingStates: { INITIAL: 0, RUNNING: 1, PAUSED: 2, FINISHED: 3 },
  FindState: { FOUND: 0, NOT_FOUND: 1, WRAPPED: 2, PENDING: 3 },
  LinkTarget: { BLANK: 2 },
  EventBus: class {
    listeners = new Map<string, Set<Function>>();
    on(name: string, callback: Function, options: { signal?: AbortSignal } = {}) {
      const callbacks = this.listeners.get(name) ?? new Set(); callbacks.add(callback); this.listeners.set(name, callbacks);
      options.signal?.addEventListener("abort", () => callbacks.delete(callback), { once: true });
    }
    dispatch(name: string, event: object) { for (const callback of this.listeners.get(name) ?? []) callback(event); }
  },
  GenericL10n: class { destroy = vi.fn(); },
  PDFLinkService: class {
    constructor(public options: object) {}
    setViewer = vi.fn(); setDocument = vi.fn();
    addLinkAttributes(link: HTMLAnchorElement, url: string) { link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer"; }
  },
  PDFFindController: class { constructor(public options: object) {} },
  PDFViewer: class {
    private pageNumber = 1; pagesCount = 2;
    get currentPageNumber() { return this.pageNumber; }
    set currentPageNumber(pageNumber: number) {
      if (this.pageNumber === pageNumber) return;
      this.pageNumber = pageNumber;
      this.options.eventBus.dispatch("pagechanging", { pageNumber });
    }
    private scale = 1;
    scaleChanges: number[] = [];
    scalePages: number[] = [];
    get currentScale() { return this.scale; }
    set currentScale(value: number) { this.scale = value; this.scaleChanges.push(value); this.scalePages.push(this.currentPageNumber); }
    set currentScaleValue(value: string) {
      if (value === "page-width") this.currentScale = (this.options.container.clientWidth - 40) / 560;
    }
    update = vi.fn(); pages: any[] = [];
    updateScale = vi.fn(({ scaleFactor }: { scaleFactor: number; drawingDelay: number; origin: number[] }) => {
      this.currentScale = Math.round(this.currentScale * scaleFactor * 100) / 100;
    });
    pagesCapability = pendingPages();
    get pagesPromise() { return this.pagesCapability.promise; }
    setDocument = vi.fn((document: unknown) => {
      if (!document) {
        this.options.viewer.replaceChildren();
        this.pagesCapability = pendingPages();
      }
    });
    scrollPageIntoView = vi.fn((options: { pageNumber: number }) => { this.currentPageNumber = options.pageNumber; });
    getPageView(index: number) { return this.pages[index]; }
    getCachedPageViews() { return new Set(this.pages); }
    _getVisiblePages() { return { views: [{ view: this.pages[this.pageNumber - 1] }] }; }
    constructor(public options: any) {
      if (state.failConstructor) throw new Error("Cannot initialize viewer");
      state.viewers.push(this);
      for (let page = 1; page <= 2; page++) {
        const div = document.createElement("div"); div.className = "page"; div.dataset.pageNumber = String(page);
        div.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800 } as DOMRect);
        options.viewer.append(div);
        const owner = this;
        this.pages.push({ div, viewport: viewport(2), renderingState: 0, pdfPage: null, setPdfPage: vi.fn(),
          get width() { return 560 * owner.currentScale; }, get height() { return 800 * owner.currentScale; }, get scale() { return owner.currentScale; } });
      }
    }
  }
}));

function pendingPages() {
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// A real affine viewport model: native PDF origin is bottom-left; source origin top-left.
function viewport(scale = 1, rotation = 0): PageViewport {
  const toView = (x: number, y: number) => {
    const left = x - 10, top = 820 - y;
    if (rotation === 90) return [(800 - top) * scale, left * scale];
    if (rotation === 180) return [(600 - left) * scale, (800 - top) * scale];
    if (rotation === 270) return [top * scale, (600 - left) * scale];
    return [left * scale, top * scale];
  };
  const toPdf = (x: number, y: number) => {
    x /= scale; y /= scale;
    if (rotation === 90) return [y + 10, x + 20];
    if (rotation === 180) return [610 - x, y + 20];
    if (rotation === 270) return [610 - y, 820 - x];
    return [x + 10, 820 - y];
  };
  return { width: (rotation % 180 ? 800 : 600) * scale, height: (rotation % 180 ? 600 : 800) * scale, viewBox: [10, 20, 610, 820],
    clone: (options: { scale: number; rotation: number }) => viewport(options.scale, options.rotation),
    convertToViewportPoint: toView, convertToPdfPoint: toPdf } as unknown as PageViewport;
}

import { isAllowedPdfLink, pdfPointToSourceLocation, PdfViewerSession, sourceLocationToPdfPoint, type PdfFitMode } from "../src/client/pdfViewer";

let host: HTMLDivElement, session: PdfViewerSession | null;
const makeCallbacks = () => ({ onReady: vi.fn<() => void>(), onError: vi.fn<() => void>(),
  onZoom: vi.fn<(zoom: number, fitMode?: PdfFitMode) => void>(),
  onPageChange: vi.fn<(page: number, totalPages: number) => void>(),
  onFindResult: vi.fn(),
  onOutline: vi.fn(),
  onLocation: vi.fn<(location: { page: number; x: number; y: number }) => void>(),
  onDoubleClick: vi.fn<(location: { page: number; x: number; y: number }) => void>() });
let callbacks: ReturnType<typeof makeCallbacks>;
let pdf: PDFDocumentProxy;
const viewer = () => state.viewers.at(-1)!;
const emit = (name: string, event = {}) => viewer().options.eventBus.dispatch(name, event);
function flushFrames() {
  const frames = [...state.frames.values()]; state.frames.clear();
  for (const callback of frames) callback(0);
}
function create(options: { zoom: number; fitMode?: PdfFitMode; page?: number; location?: { page: number; x: number; y: number }; target?: { page: number; x: number; y: number; nonce: number } } = { zoom: 100 }) {
  session = new PdfViewerSession(host, pdf, callbacks, options);
  session.container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 700, width: 600, height: 700 } as DOMRect);
  Object.defineProperty(session.container, "clientWidth", { value: 600, configurable: true });
  Object.defineProperty(session.container, "clientHeight", { value: 700, configurable: true });
  return session;
}
function showPdf() {
  create(); emit("pagesinit"); viewer().pages[0].renderingState = 3;
  emit("pagerendered", { pageNumber: 1 }); session!.show(); flushFrames();
}
function bookmark(title: string, dest: unknown[]) {
  return { title, dest, items: [], bold: false, italic: false, color: new Uint8ClampedArray(3),
    url: null, unsafeUrl: undefined, newWindow: undefined, count: undefined };
}
function pinchWheel(deltaY: number, options: WheelEventInit = {}, target: EventTarget = session!.container) {
  const event = new WheelEvent("wheel", { cancelable: true, ctrlKey: true, deltaY, clientX: 210, clientY: 320, ...options });
  // happy-dom's WheelEvent extends UIEvent rather than MouseEvent.
  Object.assign(event, { ctrlKey: options.ctrlKey ?? true, shiftKey: options.shiftKey ?? false,
    clientX: options.clientX ?? 210, clientY: options.clientY ?? 320 });
  target.dispatchEvent(event); return event;
}
function gesture(type: string, scale = 1, target: EventTarget = session!.container) {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, { scale, clientX: 240, clientY: 350 });
  target.dispatchEvent(event); return event;
}

beforeEach(() => {
  state.viewers.length = state.observers.length = 0; state.frames.clear(); state.failConstructor = false;
  vi.stubGlobal("ResizeObserver", class {
    disconnect = vi.fn(); observe = vi.fn();
    constructor(public callback: () => void) { state.observers.push(this); }
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { const id = Math.random(); state.frames.set(id, callback); return id; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => state.frames.delete(id));
  callbacks = makeCallbacks();
  pdf = { numPages: 2, getPage: vi.fn(async () => ({ getViewport: () => viewport() })), getOutline: vi.fn(async () => null), cleanup: vi.fn() } as unknown as PDFDocumentProxy;
  host = document.createElement("div"); host.className = "pdf-viewer"; document.body.append(host); session = null;
});
afterEach(() => { session?.destroy(); host.remove(); vi.unstubAllGlobals(); });

describe("PDFViewer adapter", () => {
  it("fits the current page including preview padding and refits on both height and width changes", () => {
    showPdf();
    session!.container.style.padding = "14px 0 20px";
    session!.setZoom(100, "page");
    expect(viewer().currentScale).toBeCloseTo(666 / 800);
    expect(session!.zoomState()).toEqual({ zoom: expect.closeTo(83.25), fitMode: "page" });
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(expect.closeTo(83.25), "page");
    Object.defineProperty(session!.container, "clientHeight", { value: 500, configurable: true });
    state.observers[0].callback(); flushFrames();
    expect(viewer().currentScale).toBeCloseTo(466 / 800);
    Object.defineProperty(session!.container, "clientWidth", { value: 880, configurable: true });
    state.observers[0].callback(); flushFrames();
    expect(session!.zoomState()).toEqual({ zoom: expect.closeTo(466 / 800 / 1.5 * 100), fitMode: "page" });
    // Synchronizing the visible percentage must not reset a fitted pending PDF.
    session!.setZoom(90, "page");
    expect(viewer().currentScale).toBeCloseTo(466 / 800);
    session!.setZoom(75, null);
    expect(viewer().currentScale).toBeCloseTo(1.125);
    expect(session!.zoomState()).toEqual({ zoom: 75, fitMode: null });
    Object.defineProperty(session!.container, "clientHeight", { value: 400, configurable: true });
    state.observers[0].callback(); flushFrames();
    expect(viewer().currentScale).toBeCloseTo(1.125);
  });

  it("refits differently sized pages on navigation and leaves fit mode on a trackpad pinch", () => {
    showPdf();
    Object.defineProperty(viewer().pages[1], "height", { get: () => 1400 * viewer().currentScale });
    session!.setZoom(100, "page");
    expect(viewer().currentScale).toBeCloseTo(700 / 800);
    session!.goToPage(2);
    expect(viewer().currentScale).toBeCloseTo(700 / 1400);
    session!.goToPage(1);
    expect(viewer().currentScale).toBeCloseTo(700 / 800);
    pinchWheel(-10); flushFrames();
    expect(session!.zoomState().fitMode).toBeNull();
    const scale = viewer().currentScale;
    Object.defineProperty(session!.container, "clientHeight", { value: 400, configurable: true });
    state.observers[0].callback(); flushFrames();
    expect(viewer().currentScale).toBe(scale);
    session!.setZoom(100, "width");
    Object.defineProperty(viewer().pages[1], "width", { get: () => 1120 * viewer().currentScale });
    session!.goToPage(2);
    expect(viewer().currentScale).toBeCloseTo(.5);
    expect(session!.zoomState()).toEqual({ zoom: 100, fitMode: "width" });
  });

  it("uses native paging with bounded integer page numbers, retaining zoom and reporting scroll changes", () => {
    showPdf(); session!.setZoom(150);
    const scale = viewer().currentScale;
    expect(session!.pageState()).toEqual({ page: 1, totalPages: 2 });
    session!.goToPage(2);
    expect(session!.pageState()).toEqual({ page: 2, totalPages: 2 });
    expect(callbacks.onPageChange).toHaveBeenLastCalledWith(2, 2);
    expect(viewer().currentScale).toBe(scale);
    session!.goToPage(999);
    expect(viewer().currentPageNumber).toBe(2);
    session!.goToPage(0);
    expect(viewer().currentPageNumber).toBe(1);
    for (const invalid of [NaN, Infinity, 1.5]) session!.goToPage(invalid);
    expect(viewer().currentPageNumber).toBe(1);
    viewer().currentPageNumber = 2; // Native pagechanging also fires on scroll/link navigation.
    expect(callbacks.onPageChange).toHaveBeenLastCalledWith(2, 2);
    callbacks.onPageChange.mockClear();
    session!.destroy(); session!.goToPage(1); viewer().currentPageNumber = 1;
    expect(callbacks.onPageChange).not.toHaveBeenCalled();
  });

  it("does not navigate a pending viewer before its first visible page is published", () => {
    create(); emit("pagesinit");
    session!.goToPage(2);
    expect(viewer().currentPageNumber).toBe(1);
    expect(callbacks.onPageChange).not.toHaveBeenCalled();
  });

  it("loads bookmarks only for the shown PDF and jumps to an exact destination without applying its zoom", async () => {
    const outline = [bookmark("Introduction", [0, { name: "Fit" }]), bookmark("Methods", [0, { name: "XYZ" }, 10, 650, 2])];
    vi.mocked(pdf.getOutline).mockResolvedValue(outline);
    create(); emit("pagesinit");
    expect(pdf.getOutline).not.toHaveBeenCalled();
    viewer().pages[0].renderingState = 3; emit("pagerendered", { pageNumber: 1 }); session!.show();
    await vi.waitFor(() => expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 0));
    emit("updateviewarea", { location: { pageNumber: 1, top: 625, left: 10 } }); flushFrames();
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 1);
    emit("updateviewarea", { location: { pageNumber: 1, top: 760, left: 10 } }); flushFrames();
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 0);

    await session!.goToOutline(1);
    expect(viewer().scrollPageIntoView).toHaveBeenCalledWith({ pageNumber: 1, destArray: outline[1].dest, ignoreDestinationZoom: true });
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 1);
  });

  it("follows the last visible bookmark at the scroll limit but preserves an explicit clamped selection", async () => {
    const outline = [bookmark("Introduction", [0, { name: "Fit" }]), bookmark("Results", [1, { name: "Fit" }]),
      bookmark("Appendix", [1, { name: "XYZ" }, 10, 100, null])];
    vi.mocked(pdf.getOutline).mockResolvedValue(outline);
    showPdf();
    await vi.waitFor(() => expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 0));
    Object.defineProperty(session!.container, "scrollHeight", { value: 3200 });
    viewer().pages[1].div.getBoundingClientRect = () => ({ left: 0, right: 580, top: -900, bottom: 700 } as DOMRect);
    session!.container.scrollTop = 2480;
    const visible = { location: { pageNumber: 2, top: 380, left: 10 } };
    emit("updateviewarea", visible); flushFrames();
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 1);
    session!.container.scrollTop = 2500;
    emit("updateviewarea", visible); flushFrames();
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 2);
    await session!.goToOutline(1);
    emit("updateviewarea", visible); flushFrames();
    expect(callbacks.onOutline).toHaveBeenLastCalledWith(expect.any(Array), 1);
  });

  it("hides the outline rail when a visible wide page takes up the margin at the same zoom", async () => {
    vi.mocked(pdf.getOutline).mockResolvedValue([bookmark("Introduction", [0, { name: "Fit" }])]);
    showPdf();
    viewer().pages[0].div.getBoundingClientRect = () => ({ left: 26, right: 574, top: 0, bottom: 800 } as DOMRect);
    viewer().pages[1].div.getBoundingClientRect = () => ({ left: 0, right: 780, top: 0, bottom: 800 } as DOMRect);
    await vi.waitFor(() => expect(host.dataset.outlineRail).toBe("true"));
    session!.goToPage(2); emit("updateviewarea"); flushFrames();
    expect(host.dataset.outlineRail).toBeUndefined();
    expect(session!.zoomState().zoom).toBe(100);
    session!.goToPage(1); emit("updateviewarea"); flushFrames();
    expect(host.dataset.outlineRail).toBe("true");
  });

  it("defers text searches until requested and ignores results for closed or superseded queries", () => {
    vi.useFakeTimers();
    try {
      const query = (text: string) => ({ text, caseSensitive: true, wholeWord: true });
      create();
      const find = vi.fn(), close = vi.fn();
      viewer().options.eventBus.on("find", find);
      viewer().options.eventBus.on("findbarclose", close);
      session!.findText(query("not visible")); vi.runAllTimers();
      expect(find).not.toHaveBeenCalled();
      emit("pagesinit"); viewer().pages[0].renderingState = 3;
      emit("pagerendered", { pageNumber: 1 }); session!.show();
      session!.findText(query("draft")); session!.findText(query("paper"));
      expect(find).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: "paper", caseSensitive: true, entireWord: true, highlightAll: true, findPrevious: false }));
      emit("updatefindmatchescount", { matchesCount: { current: 1, total: 4 } });
      expect(callbacks.onFindResult).toHaveBeenLastCalledWith({ current: 1, total: 4 });
      session!.findText(query("paper"), "previous");
      expect(find).toHaveBeenLastCalledWith(expect.objectContaining({ query: "paper", type: "again", caseSensitive: true, entireWord: true, findPrevious: true }));
      emit("updatefindcontrolstate", { state: 2, rawQuery: "paper", matchesCount: { current: 4, total: 4 } });
      expect(callbacks.onFindResult).toHaveBeenLastCalledWith({ current: 4, total: 4 });
      callbacks.onFindResult.mockClear();
      session!.findText(query("other"));
      expect(close).toHaveBeenCalledOnce();
      expect(find).toHaveBeenLastCalledWith(expect.objectContaining({ query: "" }));
      emit("updatefindmatchescount", { matchesCount: { current: 1, total: 4 } });
      vi.runAllTimers();
      emit("updatefindcontrolstate", { state: 0, rawQuery: "paper", matchesCount: { current: 4, total: 4 } });
      expect(callbacks.onFindResult).not.toHaveBeenCalled();
      session!.findText(query("unsent"));
      session!.clearFind();
      vi.runAllTimers();
      expect(find.mock.calls.map(([event]) => event.query)).toEqual(["paper", "paper", "", "other", ""]);
      expect(viewer().scrollPageIntoView).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("prevents a delayed SyncTeX destination from overwriting an explicit page jump", async () => {
    showPdf();
    let resolve!: (value: Awaited<ReturnType<PDFDocumentProxy["getPage"]>>) => void;
    vi.mocked(pdf.getPage).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    session!.showTarget({ page: 2, x: 10, y: 20, nonce: 1 });
    session!.goToPage(1);
    resolve({ getViewport: () => viewport() } as Awaited<ReturnType<PDFDocumentProxy["getPage"]>>);
    await Promise.resolve();
    expect(viewer().scrollPageIntoView).not.toHaveBeenCalled();
    expect(viewer().currentPageNumber).toBe(1);
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it.each([0, 90, 180, 270])("converts source/PDF coordinates at rotation %i, including scale and page-box offsets", (rotation) => {
    const view = viewport(2.5, rotation);
    const point = sourceLocationToPdfPoint(view, 120, 250);
    expect(point).toEqual([130, 570]);
    const screen = view.convertToViewportPoint(...point);
    expect(pdfPointToSourceLocation(view, screen[0], screen[1])).toEqual([120, 250]);
  });

  it("uses the built-in viewer queue/cache, keeps annotations read-only and retains safe external links", () => {
    create();
    expect(viewer().options.renderingQueue).toBeUndefined();
    expect(viewer().options).toMatchObject({ annotationMode: 1, annotationEditorMode: -1, enableAutoLinking: false, maxCanvasPixels: 4096 ** 2 });
    const anchor = document.createElement("a");
    viewer().options.linkService.addLinkAttributes(anchor, "https://example.com/");
    expect(anchor.target).toBe("_blank"); expect(anchor.rel).toContain("noopener");
    viewer().options.linkService.addLinkAttributes(anchor, "javascript:alert(1)");
    expect(anchor.hasAttribute("href")).toBe(false);
  });

  it("waits for a visible, successfully painted page before publishing", () => {
    create(); emit("pagesinit"); emit("pagerendered", { pageNumber: 1 });
    expect(callbacks.onReady).not.toHaveBeenCalled();
    viewer().pages[0].renderingState = 3;
    emit("pagerendered", { pageNumber: 1, cssTransform: true });
    expect(callbacks.onReady).not.toHaveBeenCalled();
    emit("pagerendered", { pageNumber: 1 }); emit("pagerendered", { pageNumber: 1 });
    expect(callbacks.onReady).toHaveBeenCalledOnce();
    session!.show(); expect(session!.container.hasAttribute("aria-hidden")).toBe(false);
  });

  it("coalesces resize/scroll work per frame and restores fit-width-relative zoom", () => {
    create({ zoom: 150 }); emit("pagesinit");
    expect(viewer().currentScale).toBe(1.5);
    emit("updateviewarea"); emit("updateviewarea");
    expect(state.frames.size).toBe(1);
    flushFrames(); expect(callbacks.onLocation).toHaveBeenCalledOnce();
    viewer().currentScale = 1; session!.setZoom(100, "width");
    expect(viewer().currentScale).toBe(1); expect(session!.container.scrollLeft).toBe(0);
  });

  it("applies a single final scale per zoom and ignores height-only resize for scaling", () => {
    create({ zoom: 150 }); emit("pagesinit");
    expect(viewer().scaleChanges).toEqual([1.5]);
    viewer().scaleChanges.length = 0;
    state.observers[0].callback(); flushFrames();
    expect(viewer().scaleChanges).toEqual([]);
    expect(viewer().update).toHaveBeenCalled();
    Object.defineProperty(session!.container, "clientWidth", { value: 880, configurable: true });
    state.observers[0].callback(); state.observers[0].callback(); flushFrames();
    expect(viewer().scaleChanges).toEqual([2.25]);
    viewer().scaleChanges.length = 0;
    session!.setZoom(110);
    expect(viewer().scaleChanges).toEqual([1.65]);
    session!.setZoom(100, "width");
    expect(viewer().scaleChanges).toHaveLength(2);
    expect(viewer().scaleChanges[1]).toBeCloseTo(1.5);
  });

  it("coalesces trackpad pinch around the pointer and keeps React zoom synchronization from resetting its anchor", () => {
    showPdf();
    expect(pinchWheel(-5).defaultPrevented).toBe(true);
    pinchWheel(-5);
    expect(viewer().updateScale).not.toHaveBeenCalled();
    flushFrames();
    expect(viewer().updateScale).toHaveBeenCalledOnce();
    expect(viewer().updateScale).toHaveBeenCalledWith({ scaleFactor: expect.closeTo(Math.exp(.1)), drawingDelay: 150, origin: [210, 320] });
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(expect.closeTo(111));
    const changes = viewer().scaleChanges.length;
    session!.setZoom(callbacks.onZoom.mock.lastCall![0]);
    expect(viewer().scaleChanges).toHaveLength(changes);
  });

  it("keeps normal wheel scrolling and Shift+wheel horizontal panning independent of zoom", () => {
    showPdf();
    expect(pinchWheel(30, { ctrlKey: false }).defaultPrevented).toBe(false);
    expect(pinchWheel(30, { ctrlKey: false, shiftKey: true }).defaultPrevented).toBe(true);
    expect(session!.container.scrollLeft).toBe(30);
    flushFrames();
    expect(viewer().updateScale).not.toHaveBeenCalled();
    expect(callbacks.onZoom).not.toHaveBeenCalled();
  });

  it("captures pinch across toolbar and overlay descendants without changing their normal scrolling", () => {
    showPdf();
    const toolbar = document.createElement("button");
    const overlay = document.createElement("span");
    host.append(toolbar, overlay);
    for (const target of [toolbar, overlay]) {
      target.addEventListener("wheel", event => event.stopPropagation());
      expect(pinchWheel(-10, { bubbles: true }, target).defaultPrevented).toBe(true);
      flushFrames();
      expect(pinchWheel(30, { ctrlKey: false }, target).defaultPrevented).toBe(false);
      expect(pinchWheel(30, { ctrlKey: false, shiftKey: true }, target).defaultPrevented).toBe(false);
    }
    expect(viewer().updateScale).toHaveBeenCalledTimes(2);
    session!.destroy();
    expect(pinchWheel(-10, {}, toolbar).defaultPrevented).toBe(false);
  });

  it("handles page-targeted gestures only while the preview has focus and leaves explicit outside targets alone", () => {
    showPdf();
    const outside = document.createElement("input");
    document.body.append(outside);
    try {
      expect(pinchWheel(-10, {}, document).defaultPrevented).toBe(false);
      viewer().pages[0].div.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      expect(document.activeElement).toBe(session!.container);
      expect(pinchWheel(-10, {}, document).defaultPrevented).toBe(true);
      flushFrames();
      expect(callbacks.onZoom).toHaveBeenCalledOnce();
      expect(pinchWheel(-10, {}, outside).defaultPrevented).toBe(false);
      outside.focus();
      expect(pinchWheel(-10, {}, document).defaultPrevented).toBe(false);
      expect(gesture("gesturestart", 1, document.body).defaultPrevented).toBe(false);
      session!.container.focus();
      expect(gesture("gesturestart", 1, document.body).defaultPrevented).toBe(true);
      expect(gesture("gesturechange", 1.2, document).defaultPrevented).toBe(true);
      flushFrames();
      expect(callbacks.onZoom).toHaveBeenCalledTimes(2);
      expect(gesture("gestureend", 1, window).defaultPrevented).toBe(true);
    } finally { outside.remove(); }
  });

  it("keeps annotation inputs and toolbar controls focused while retaining preview gesture handling", () => {
    showPdf();
    const annotation = document.createElement("input");
    viewer().pages[0].div.append(annotation);
    annotation.focus();
    annotation.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    expect(document.activeElement).toBe(annotation);
    expect(pinchWheel(-10, {}, document.body).defaultPrevented).toBe(true);
    expect(pinchWheel(-10, {}, document.documentElement).defaultPrevented).toBe(true);
    const toolbar = document.createElement("button");
    host.append(toolbar); toolbar.focus();
    session!.show();
    expect(document.activeElement).toBe(toolbar);
  });

  it("retains PDF focus when a recompiled document replaces the displayed viewer", () => {
    showPdf();
    const previous = session!;
    previous.container.focus();
    try {
      create(); emit("pagesinit"); viewer().pages[0].renderingState = 3;
      emit("pagerendered", { pageNumber: 1 }); session!.show();
      expect(document.activeElement).toBe(session!.container);
      previous.destroy();
      expect(pinchWheel(-10, {}, document).defaultPrevented).toBe(true);
      flushFrames();
      expect(callbacks.onZoom).toHaveBeenCalledOnce();
    } finally { previous.destroy(); }
  });

  it("keeps pinch percentages relative to fit-width after resizing rather than native 96-DPI scale", () => {
    showPdf();
    Object.defineProperty(session!.container, "clientWidth", { value: 880, configurable: true });
    state.observers[0].callback(); flushFrames();
    expect(viewer().currentScale).toBe(1.5);
    pinchWheel(-10); flushFrames();
    expect(viewer().currentScale).toBe(1.66);
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(expect.closeTo(1.66 / 1.5 * 100));
    session!.setZoom(100, "width");
    expect(viewer().currentScale).toBeCloseTo(1.5);
  });

  it("translates the pinch origin when the preview sits beside the editor below the toolbar", () => {
    showPdf();
    session!.container.getBoundingClientRect = () => ({ left: 180, top: 120, width: 600, height: 700 } as DOMRect);
    Object.defineProperty(session!.container, "offsetLeft", { value: 10 });
    Object.defineProperty(session!.container, "offsetTop", { value: 20 });
    pinchWheel(-10); flushFrames();
    expect(viewer().updateScale).toHaveBeenLastCalledWith({ scaleFactor: expect.any(Number), drawingDelay: 150, origin: [40, 220] });
  });

  it.each([1, 2])("normalizes wheel delta mode %i and keeps zoom within existing limits", (deltaMode) => {
    showPdf();
    pinchWheel(-100, { deltaMode }); flushFrames();
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(200);
    pinchWheel(-100, { deltaMode }); flushFrames();
    expect(viewer().updateScale).toHaveBeenCalledOnce();
    pinchWheel(100, { deltaMode }); flushFrames();
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(10);
  });

  it("handles Safari's cumulative pinch scale without double-applying its Ctrl+wheel stream", () => {
    showPdf();
    expect(gesture("gesturestart").defaultPrevented).toBe(true);
    gesture("gesturechange", 1.2); flushFrames();
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(120);
    pinchWheel(-30);
    gesture("gesturechange", 1.4); flushFrames();
    expect(callbacks.onZoom).toHaveBeenLastCalledWith(140);
    expect(viewer().updateScale).toHaveBeenLastCalledWith({ scaleFactor: expect.closeTo(1.4 / 1.2), drawingDelay: 150, origin: [240, 350] });
    gesture("gestureend");
    pinchWheel(-10); flushFrames();
    expect(callbacks.onZoom.mock.lastCall![0]).toBeGreaterThan(140);
  });

  it("does not intercept pinch before publishing and cancels queued pinch on fit-width or destruction", () => {
    create(); emit("pagesinit");
    expect(pinchWheel(-20).defaultPrevented).toBe(false);
    expect(gesture("gesturestart").defaultPrevented).toBe(false);
    viewer().pages[0].renderingState = 3; emit("pagerendered", { pageNumber: 1 }); session!.show(); flushFrames();
    pinchWheel(-20); session!.setZoom(100, "width"); flushFrames();
    expect(viewer().updateScale).not.toHaveBeenCalled();
    pinchWheel(-20); session!.destroy(); flushFrames();
    expect(viewer().updateScale).not.toHaveBeenCalled();
    expect(callbacks.onZoom).not.toHaveBeenCalled();
    expect(pinchWheel(-20).defaultPrevented).toBe(false);
  });

  it("restores one independent page number after a page is reset or redrawn", () => {
    create(); emit("pagesinit");
    const page = viewer().pages[0].div;
    emit("pagerendered", { pageNumber: 1 }); emit("pagerendered", { pageNumber: 1 });
    expect(page.querySelectorAll(".pdf-page-number")).toHaveLength(1);
    expect(page.querySelector(".pdf-page-number")?.textContent).toBe("1");
    expect(page.querySelector(".pdf-page-number")?.getAttribute("aria-hidden")).toBe("true");
    page.replaceChildren(); emit("pagerendered", { pageNumber: 1 });
    expect(page.querySelectorAll(".pdf-page-number")).toHaveLength(1);
  });

  it("navigates to a pending target, marks it and ignores stale jumps after clearing the target", async () => {
    create({ zoom: 100, target: { page: 2, x: 80, y: 150, nonce: 1 } });
    emit("pagesinit");
    await Promise.resolve(); await Promise.resolve();
    expect(viewer().scrollPageIntoView).toHaveBeenLastCalledWith(expect.objectContaining({ pageNumber: 2, destArray: [null, { name: "XYZ" }, 90, 670, null], ignoreDestinationZoom: true }));
    expect(session!.container.querySelector(".pdf-sync-marker")?.parentElement?.dataset.pageNumber).toBe("2");
    viewer().scrollPageIntoView.mockClear();
    session!.showTarget({ page: 1, x: 1, y: 2, nonce: 2 }); session!.showTarget(null);
    await Promise.resolve();
    expect(viewer().scrollPageIntoView).not.toHaveBeenCalled();
    expect(session!.container.querySelector(".pdf-sync-marker")).toBeNull();
  });

  it.each(["target", "viewport"])("selects the initial %s page before scaling can start the native rendering queue", async (kind) => {
    let resolve!: (page: Awaited<ReturnType<PDFDocumentProxy["getPage"]>>) => void;
    vi.mocked(pdf.getPage).mockReturnValue(new Promise((done) => { resolve = done; }));
    const destination = { page: 2, x: 80, y: 150 };
    create({ zoom: 150, location: kind === "viewport" ? destination : { page: 1, x: 0, y: 0 },
      ...(kind === "target" ? { target: { ...destination, nonce: 1 } } : {}) });
    emit("pagesinit");
    // Do not wait for getPage(): the scale setter itself can schedule a draw.
    expect(viewer().currentPageNumber).toBe(2);
    expect(viewer().scalePages).toEqual([2]);
    viewer().pages[0].renderingState = 3;
    emit("pagerendered", { pageNumber: 1 });
    expect(callbacks.onReady).not.toHaveBeenCalled();
    resolve({ getViewport: () => viewport() } as Awaited<ReturnType<PDFDocumentProxy["getPage"]>>);
    await Promise.resolve(); await Promise.resolve();
    expect(viewer().scrollPageIntoView).toHaveBeenLastCalledWith(expect.objectContaining({ pageNumber: 2 }));
  });

  it("clamps a retained position when a recompiled document has fewer pages", async () => {
    create({ zoom: 100, location: { page: 30, x: 0, y: 0 } });
    emit("pagesinit");
    expect(viewer().currentPageNumber).toBe(2);
    await Promise.resolve(); await Promise.resolve();
    expect(pdf.getPage).toHaveBeenCalledWith(2);
    expect(viewer().scrollPageIntoView).toHaveBeenCalledWith(expect.objectContaining({ pageNumber: 2 }));
  });

  it("clamps a remembered page before its first render without a SyncTeX marker", () => {
    create({ zoom: 150, page: 30 });
    emit("pagesinit");
    expect(viewer().scalePages).toEqual([2]);
    expect(viewer().currentPageNumber).toBe(2);
    expect(session!.container.querySelector(".pdf-sync-marker")).toBeNull();
  });

  it("handles double-clicks in rendered pages but not on links or unrendered pages", () => {
    create(); emit("pagesinit"); viewer().pages[0].renderingState = 3; emit("pagerendered", { pageNumber: 1 });
    const page = viewer().pages[0].div;
    page.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 100, clientY: 200 }));
    expect(callbacks.onDoubleClick).toHaveBeenCalledWith({ page: 1, x: 50, y: 100 });
    const link = document.createElement("a"); page.append(link);
    link.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    viewer().pages[1].div.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(callbacks.onDoubleClick).toHaveBeenCalledOnce();
  });

  it("aborts observers/listeners and resets the viewer without destroying the shared document", () => {
    create(); emit("pagesinit"); emit("updateviewarea");
    session!.destroy(); session!.destroy();
    expect(viewer().options.abortSignal.aborted).toBe(true);
    expect(state.observers[0].disconnect).toHaveBeenCalledOnce();
    expect(viewer().setDocument).toHaveBeenLastCalledWith(null);
    expect(pdf.cleanup).not.toHaveBeenCalled();
    expect(host.children).toHaveLength(0); expect(state.frames.size).toBe(0);
    emit("pagerendered", { pageNumber: 1 }); expect(callbacks.onReady).not.toHaveBeenCalled();
  });

  it("cleans its temporary container when viewer construction fails", () => {
    state.failConstructor = true;
    expect(() => create()).toThrow("Cannot initialize viewer");
    expect(host.children).toHaveLength(0);
  });

  it("reports native initialization rejection even when fetching the first page succeeds", async () => {
    create();
    await expect(pdf.getPage(1)).resolves.toBeDefined();
    viewer().pagesCapability.reject(new Error("Cannot initialize page views"));
    await Promise.resolve();
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith();
    expect(callbacks.onReady).not.toHaveBeenCalled();
  });

  it("does not publish an initialized document before a visible page is painted", async () => {
    create(); emit("pagesinit");
    viewer().pagesCapability.resolve();
    await Promise.resolve();
    expect(callbacks.onReady).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    viewer().pages[0].renderingState = 3;
    emit("pagerendered", { pageNumber: 1 });
    expect(callbacks.onReady).toHaveBeenCalledOnce();
  });

  it("consumes late initialization rejection after the session is destroyed without reporting it", async () => {
    create();
    const initialization = viewer().pagesCapability;
    session!.destroy();
    initialization.reject(new Error("Old document failed to initialize"));
    await Promise.resolve();
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onReady).not.toHaveBeenCalled();
  });

  it("reports page fetch and render failures without exposing raw PDF errors", async () => {
    create(); emit("pagesinit");
    vi.mocked(pdf.getPage).mockRejectedValueOnce(new Error("HTTP range failed"));
    emit("pagechanging", { pageNumber: 2 }); await Promise.resolve();
    expect(callbacks.onError).toHaveBeenCalledWith();
    emit("pagerendered", { pageNumber: 1, error: new Error("Canvas unavailable") });
    expect(callbacks.onError).toHaveBeenCalledTimes(2);
    expect(callbacks.onReady).not.toHaveBeenCalled();
  });

  it.each(["https://example.com", "http://example.com", "mailto:a@example.com", "ftp://example.com"])("allows the external protocol in %s", (url) => expect(isAllowedPdfLink(url)).toBe(true));
  it.each(["javascript:alert(1)", "data:text/html,test", "file:///etc/passwd", "//example.com", "#anchor"])("rejects %s as an external URL", (url) => expect(isAllowedPdfLink(url)).toBe(false));
});
