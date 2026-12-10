// The viewer distribution reads the core's pdfjsLib global during evaluation.
import { AnnotationEditorType, AnnotationMode, type PDFDocumentProxy, type PDFPageProxy, type PageViewport } from "pdfjs-dist";
import { EventBus, FindState, GenericL10n, LinkTarget, PDFFindController, PDFLinkService, PDFViewer, RenderingStates } from "pdfjs-dist/web/pdf_viewer.mjs";
import type { PDFViewerOptions } from "pdfjs-dist/types/web/pdf_viewer";
import "pdfjs-dist/web/pdf_viewer.css";
import { loadPdfOutline, PdfOutlineIndex, type PdfOutlineEntry } from "./pdfBookmarks";
import { PDF_MIN_ZOOM, PDF_MAX_ZOOM } from "./pdfViewMemory";

export interface PdfLocation { page: number; x: number; y: number }
export interface PdfTarget extends PdfLocation { nonce: number }
export type PdfFitMode = "width" | "page" | null;
export interface PdfZoomState { zoom: number; fitMode: PdfFitMode }
export interface PdfFindResult { current: number; total: number }
export interface PdfFindOptions { caseSensitive: boolean; wholeWord: boolean }
export interface PdfFindQuery extends PdfFindOptions { text: string }
export { PDF_MIN_ZOOM, PDF_MAX_ZOOM } from "./pdfViewMemory";

interface PageView {
  div: HTMLDivElement;
  viewport: PageViewport;
  renderingState: number;
  width: number;
  height: number;
  scale: number;
  pdfPage: PDFPageProxy | null;
  setPdfPage(page: PDFPageProxy): void;
}

interface PdfViewportStart { pageNumber: number; top: number; left: number }

interface PdfViewerCallbacks {
  onReady: () => void;
  onError: () => void;
  onLocation: (location: PdfLocation) => void;
  onTargetApplied?: (target: PdfTarget) => void;
  onDoubleClick: (location: PdfLocation) => void;
  onZoom: (zoom: number, fitMode?: PdfFitMode) => void;
  onPageChange: (page: number, totalPages: number) => void;
  onFindResult: (result: PdfFindResult) => void;
  onOutline: (entries: readonly PdfOutlineEntry[], activeId: number | null) => void;
}

// Safari exposes cumulative pinch scale through non-standard gesture events.
interface PdfGestureEvent extends Event { scale: number; clientX: number; clientY: number }

export function isAllowedPdfLink(url: string): boolean {
  return /^(?:https?|mailto|ftp):/i.test(url.trim());
}

/** Retain TexLite's explicit external-protocol allowlist on top of PDF.js. */
class SafePdfLinkService extends PDFLinkService {
  override addLinkAttributes(link: HTMLAnchorElement, url: string, newWindow = false): void {
    if (!isAllowedPdfLink(url)) {
      link.removeAttribute("href");
      link.onclick = () => false;
      return;
    }
    super.addLinkAttributes(link, url, newWindow);
  }
}

/** SyncTeX uses top-left points in the page's unrotated, scale-1 viewport. */
export function pdfPointToSourceLocation(viewport: PageViewport, x: number, y: number): [number, number] {
  const point = viewport.convertToPdfPoint(x, y);
  const [left, top] = viewport.clone({ scale: 1, rotation: 0 }).convertToViewportPoint(point[0], point[1]);
  return [left, top];
}

export function sourceLocationToPdfPoint(viewport: PageViewport, x: number, y: number): [number, number] {
  const [left, bottom] = viewport.clone({ scale: 1, rotation: 0 }).convertToPdfPoint(x, y);
  return [left, bottom];
}

/** One viewer owns its DOM, queue and page cache, but never destroys the document. */
export class PdfViewerSession {
  readonly container: HTMLDivElement;
  private readonly interactionHost: HTMLElement;
  private readonly viewer: PDFViewer;
  private readonly linkService: PDFLinkService;
  private readonly events = new EventBus();
  private readonly abort = new AbortController();
  private readonly l10n = new GenericL10n("");
  private readonly document: PDFDocumentProxy;
  private readonly callbacks: PdfViewerCallbacks;
  private resize: ResizeObserver | null = null;
  private frame: number | null = null;
  private zoom = 100;
  private fitMode: PdfFitMode = null;
  private initialized = false;
  private ready = false;
  private destroyed = false;
  private navigation = 0;
  private target: PdfTarget | null = null;
  private marker: HTMLSpanElement | null = null;
  private initialNavigationPending = false;
  private fittedWidth = 0;
  private fittedHeight = 0;
  private zoomFrame: number | null = null;
  private pendingZoom: { zoom: number; origin: [number, number] } | null = null;
  private gestureStartZoom: number | null = null;
  private findTimer: number | null = null;
  private activeFind = "";
  private outline: PdfOutlineIndex | null = null;
  private outlineActive: number | null = null;
  private outlineViewport: PdfViewportStart | null = null;
  private outlineJump: { scrollTop: number; id: number } | null = null;
  private outlineRail: { width: number; inset: number } | null = null;

  // PDF.js reserves this amount for horizontal margins in page-width mode.
  private static readonly PAGE_WIDTH_PADDING = 40;

  constructor(host: HTMLDivElement, document: PDFDocumentProxy, callbacks: PdfViewerCallbacks,
    options: { zoom: number; fitMode?: PdfFitMode; page?: number; location?: PdfLocation | null; target?: PdfTarget | null }) {
    this.document = document;
    this.callbacks = callbacks;
    this.zoom = options.fitMode === "width" ? 100 : options.zoom;
    this.fitMode = options.fitMode ?? null;
    this.target = options.target ?? null;
    this.interactionHost = host.closest<HTMLElement>(".pdf-viewer") ?? host;
    this.container = window.document.createElement("div");
    this.container.className = "pdf-document pdf-viewer-pending";
    this.container.tabIndex = 0;
    this.container.setAttribute("aria-hidden", "true");
    const pages = window.document.createElement("div");
    pages.className = "pdfViewer";
    this.container.append(pages);
    host.append(this.container);
    this.linkService = new SafePdfLinkService({
      eventBus: this.events, externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer", ignoreDestinationZoom: true
    });
    const findController = new PDFFindController({
      linkService: this.linkService, eventBus: this.events, updateMatchesCountOnProgress: false
    });
    // abortSignal is supported by this distribution but missing from its .d.ts.
    const viewerOptions: PDFViewerOptions & { abortSignal: AbortSignal } = {
      container: this.container, viewer: pages, eventBus: this.events, linkService: this.linkService, findController,
      l10n: this.l10n, abortSignal: this.abort.signal,
      annotationMode: AnnotationMode.ENABLE, annotationEditorMode: AnnotationEditorType.DISABLE,
      enableAutoLinking: false, maxCanvasPixels: 4096 * 4096, enableDetailCanvas: true
    };
    try {
      this.viewer = new PDFViewer(viewerOptions);
      this.initialize(options.location, options.page);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private initialize(initialLocation?: PdfLocation | null, initialPage = 1): void {
    this.linkService.setViewer(this.viewer);
    const listen = <T>(name: string, listener: (event: T) => void) =>
      this.events.on(name, listener, { signal: this.abort.signal });
    listen("pagesinit", () => {
      if (this.destroyed) return;
      this.initialized = true;
      const location = this.target ?? initialLocation;
      // Select the page before scaling starts the rendering queue.
      this.initialNavigationPending = Boolean(location);
      this.viewer.currentPageNumber = this.clampPageNumber(location?.page ?? initialPage);
      this.applyZoom();
      if (location) {
        void this.navigate(location, Boolean(this.target)).finally(() => {
          this.initialNavigationPending = false;
          if (!this.destroyed) { this.viewer.update(); this.checkReady(); }
        });
      }
      this.viewer.update();
    });
    listen("pagerendered", (event: { pageNumber: number; error?: unknown; cssTransform?: boolean }) => {
      if (this.destroyed) return;
      if (event.error) { this.callbacks.onError(); return; }
      this.updatePageNumber(event.pageNumber);
      this.updateMarker();
      if (!event.cssTransform) this.checkReady();
      this.scheduleUpdate();
    });
    listen("updateviewarea", ({ location }: { location?: PdfViewportStart }) => {
      if (location) this.outlineViewport = location;
      this.scheduleUpdate();
    });
    listen("pagechanging", ({ pageNumber }: { pageNumber: number }) => {
      if (this.destroyed) return;
      if (this.initialized && this.fitMode && !this.initialNavigationPending) this.applyZoom();
      this.callbacks.onPageChange(pageNumber, this.document.numPages);
      // Surface range/page-load failures as well as canvas render failures.
      void this.document.getPage(pageNumber).catch(() => {
        if (!this.destroyed) this.callbacks.onError();
      });
    });
    listen("updatefindmatchescount", ({ matchesCount }: { matchesCount: PdfFindResult }) => {
      if (this.activeFind) this.callbacks.onFindResult(matchesCount);
    });
    listen("updatefindcontrolstate", ({ state, rawQuery, matchesCount }: { state: number; rawQuery: string | null; matchesCount: PdfFindResult }) => {
      if (!this.activeFind || rawQuery !== this.activeFind) return;
      // The count event provides the final total after indexing. Subsequent
      // navigation only emits a control event, with the new match position.
      if (state === FindState.FOUND || state === FindState.WRAPPED || state === FindState.NOT_FOUND) this.callbacks.onFindResult(matchesCount);
    });
    this.container.addEventListener("dblclick", this.doubleClick, { signal: this.abort.signal });
    this.interactionHost.addEventListener("pointerdown", this.focusPreview, { capture: true, signal: this.abort.signal });
    // Capture cancelable zoom events before nested controls can stop propagation.
    // Scope them explicitly so editor/page zoom outside this preview stays native.
    const gestures = { capture: true, passive: false, signal: this.abort.signal };
    window.addEventListener("wheel", this.wheel, gestures);
    window.addEventListener("gesturestart", this.gestureStart, gestures);
    window.addEventListener("gesturechange", this.gestureChange, gestures);
    window.addEventListener("gestureend", this.gestureEnd, gestures);
    this.resize = new ResizeObserver(() => this.scheduleUpdate(true));
    this.resize.observe(this.container);
    this.linkService.setDocument(this.document);
    this.viewer.setDocument(this.document);
    // The native viewer catches initialization errors (including first-page
    // setup) internally and rejects pagesPromise instead of emitting an event.
    // Observe failures only: readiness still requires a visible painted page.
    void this.viewer.pagesPromise.catch(() => { if (!this.destroyed) this.callbacks.onError(); });
  }

  show(): void {
    const focusedViewer = window.document.activeElement?.closest(".pdf-document, .pdf-outline-layer, .pdf-outline-toolbar-trigger");
    this.container.classList.remove("pdf-viewer-pending");
    this.container.removeAttribute("aria-hidden");
    this.interactionHost.removeAttribute("data-outline-rail");
    if (focusedViewer && this.interactionHost.contains(focusedViewer)) this.container.focus({ preventScroll: true });
    this.scheduleUpdate();
    void this.readOutline();
  }

  setZoom(zoom: number, fitMode: PdfFitMode = null): void {
    // Fit percentages are computed per document. Don't replace a pending PDF's
    // fitted value with the old, still-visible PDF's React state.
    if (this.fitMode === fitMode && (fitMode !== null || this.zoom === zoom)) return;
    this.cancelGestureZoom();
    this.fitMode = fitMode;
    this.zoom = fitMode === "width" ? 100 : zoom;
    if (this.initialized) this.applyZoom();
  }

  zoomState(): PdfZoomState {
    return { zoom: this.zoom, fitMode: this.fitMode };
  }

  pageState(): { page: number; totalPages: number } {
    return { page: this.viewer.currentPageNumber, totalPages: this.document.numPages };
  }

  goToPage(page: number): void {
    if (!this.ready || this.destroyed || !Number.isInteger(page)) return;
    // Explicit paging supersedes a pending asynchronous SyncTeX jump.
    this.navigation += 1;
    this.outlineJump = null;
    this.viewer.currentPageNumber = this.clampPageNumber(page);
    this.viewer.update();
  }

  async goToOutline(id: number): Promise<void> {
    if (!this.isVisibleViewer()) return;
    const destination = this.outline?.entries.find((entry) => entry.id === id)?.destination;
    if (!destination) return;
    const page = this.pageView(destination.page);
    if (!page) return;
    const sequence = ++this.navigation;
    try {
      if (!page.pdfPage) {
        const pdfPage = await this.document.getPage(destination.page);
        if (this.destroyed || sequence !== this.navigation) return;
        if (!page.pdfPage) page.setPdfPage(pdfPage);
      }
      this.viewer.scrollPageIntoView({ pageNumber: destination.page, destArray: destination.array, ignoreDestinationZoom: true });
      // A jump near the end of a short PDF can be clamped by the scroll
      // container. Keep the chosen heading until the reader scrolls again.
      this.outlineJump = { id, scrollTop: this.container.scrollTop };
      this.updateOutlineActive();
      this.viewer.update();
    } catch { /* An unavailable bookmark should not replace an otherwise usable preview. */ }
  }

  findText(query: PdfFindQuery, direction?: "next" | "previous"): void {
    if (!this.isVisibleViewer()) return;
    const dispatch = () => {
      this.findTimer = null;
      this.navigation += 1; // An explicit PDF search takes priority over a pending SyncTeX jump.
      this.outlineJump = null;
      this.activeFind = query.text;
      this.dispatchFind(query, direction);
    };
    if (direction && query.text) {
      if (this.findTimer !== null) window.clearTimeout(this.findTimer);
      dispatch();
    } else {
      this.clearFind();
      if (query.text) this.findTimer = window.setTimeout(dispatch, 200);
    }
  }

  clearFind(): void {
    if (this.findTimer !== null) { window.clearTimeout(this.findTimer); this.findTimer = null; }
    if (!this.activeFind) return;
    this.activeFind = "";
    if (this.destroyed) return;
    // Clear the controller's query as well as its highlights. Its close event
    // alone can leave a match pending when text extraction is on the first page.
    this.dispatchFind({ text: "", caseSensitive: false, wholeWord: false });
    this.events.dispatch("findbarclose", { source: this });
  }

  private dispatchFind({ text, caseSensitive, wholeWord }: PdfFindQuery, direction?: "next" | "previous"): void {
    // A nonempty type runs immediately in PDF.js. Only "again" reuses
    // the previous selection; a fresh query starts at the current page.
    this.events.dispatch("find", { source: this, type: direction ? "again" : "query", query: text,
      caseSensitive, entireWord: wholeWord, matchDiacritics: false, highlightAll: true, findPrevious: direction === "previous" });
  }

  showTarget(target: PdfTarget | null): void {
    this.target = target;
    if (!target) { this.navigation += 1; this.marker?.remove(); this.marker = null; return; }
    this.outlineJump = null;
    if (this.initialized) void this.navigate(target, true);
  }

  location(): PdfLocation | null {
    if (!this.initialized || this.destroyed) return null;
    const bounds = this.container.getBoundingClientRect();
    const centerX = bounds.left + this.container.clientWidth / 2;
    const centerY = bounds.top + this.container.clientHeight / 2;
    let page = this.pageView(this.viewer.currentPageNumber);
    // The viewer's bounded cache includes rendered visible pages at low zoom.
    for (const candidate of this.viewer.getCachedPageViews() as Set<PageView>) {
      const rect = candidate.div.getBoundingClientRect();
      if (centerY >= rect.top && centerY <= rect.bottom) { page = candidate; break; }
    }
    if (!page) return null;
    const rect = page.div.getBoundingClientRect();
    const [x, y] = pdfPointToSourceLocation(page.viewport,
      Math.max(0, Math.min(page.viewport.width, centerX - rect.left)),
      Math.max(0, Math.min(page.viewport.height, centerY - rect.top)));
    return { page: Number(page.div.dataset.pageNumber), x, y };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.navigation += 1;
    this.clearFind();
    this.abort.abort();
    this.resize?.disconnect();
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    this.cancelGestureZoom();
    // null is the upstream reset API; its declaration incorrectly omits null.
    if (this.viewer) (this.viewer.setDocument as (document: PDFDocumentProxy | null) => void)(null);
    this.linkService.setDocument(null);
    void this.l10n.destroy();
    this.container.remove();
  }

  private pageView(pageNumber: number): PageView | null {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.viewer.pagesCount) return null;
    return this.viewer.getPageView(pageNumber - 1) as PageView | null;
  }

  private isVisible(element: HTMLElement): boolean {
    const page = element.getBoundingClientRect(), bounds = this.container.getBoundingClientRect();
    return page.bottom > bounds.top && page.top < bounds.bottom && page.right > bounds.left && page.left < bounds.right;
  }

  private checkReady(): void {
    if (this.ready || this.destroyed || this.initialNavigationPending) return;
    for (const number of [this.viewer.currentPageNumber, this.viewer.currentPageNumber - 1, this.viewer.currentPageNumber + 1]) {
      const page = this.pageView(number);
      if (page?.renderingState === RenderingStates.FINISHED && this.isVisible(page.div)) {
        this.ready = true;
        this.callbacks.onReady();
        return;
      }
    }
  }

  private applyZoom(): void {
    // Preserve TexLite's fit-width-relative percentage, not PDF.js's 96-DPI scale.
    const page = this.pageView(this.viewer.currentPageNumber);
    const width = this.container.clientWidth;
    if (!page || width <= PdfViewerSession.PAGE_WIDTH_PADDING) return;
    const fitScale = (width - PdfViewerSession.PAGE_WIDTH_PADDING) / page.width * page.scale;
    let scale = fitScale * this.zoom / 100;
    if (this.fitMode === "page") {
      const style = window.getComputedStyle(this.container);
      const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const height = this.container.clientHeight - padding;
      if (height <= 0) return;
      scale = Math.min(fitScale, height / page.height * page.scale);
      this.zoom = scale / fitScale * 100;
    }
    this.fittedWidth = width;
    this.fittedHeight = this.container.clientHeight;
    // Assign the final value once. Going through page-width first would cancel
    // and restart painting twice at every non-100% zoom or resize.
    if (Math.abs(this.viewer.currentScale - scale) > 1e-10) this.viewer.currentScale = scale;
    if (this.zoom <= 100) this.container.scrollLeft = 0;
    this.updateMarker();
    if (this.fitMode === "page") this.callbacks.onZoom(this.zoom, "page");
  }

  private updatePageNumber(pageNumber: number): void {
    const page = this.pageView(pageNumber);
    if (!page || page.div.querySelector(":scope > .pdf-page-number")) return;
    const number = window.document.createElement("span");
    number.className = "pdf-page-number";
    number.textContent = String(pageNumber);
    number.setAttribute("aria-hidden", "true");
    page.div.append(number);
  }

  private async readOutline(): Promise<void> {
    try {
      const entries = await loadPdfOutline(this.document, this.abort.signal);
      if (!entries.length || !this.isVisibleViewer()) return;
      this.outline = new PdfOutlineIndex(entries);
      this.updateOutlineRail();
      this.updateOutlineActive(true);
    } catch { /* Missing or malformed outline metadata is not a PDF load error. */ }
  }

  private updateOutlineRail(): void {
    // Percent zoom is relative to a particular page. A wider visible page
    // can reach the scrollbar even at 100%, leaving no room for the rail.
    const { views } = this.viewer._getVisiblePages() as { views: { view: PageView }[] };
    const viewportRight = this.container.getBoundingClientRect().left + this.container.clientLeft + this.container.clientWidth;
    let margin = Infinity;
    for (const { view } of views) margin = Math.min(margin, viewportRight - view.div.getBoundingClientRect().right);
    if (!Number.isFinite(margin) || margin < 19) {
      if (this.outlineRail) {
        this.outlineRail = null;
        this.interactionHost.removeAttribute("data-outline-rail");
      }
      return;
    }
    const edgeGap = Math.min(10, Math.floor(margin / 5));
    const inset = Math.max(0, this.container.offsetWidth - this.container.clientWidth) + edgeGap;
    const width = Math.min(28, Math.floor(margin) - edgeGap - 1);
    if (this.outlineRail?.width === width && this.outlineRail.inset === inset) return;
    this.outlineRail = { width, inset };
    this.interactionHost.style.setProperty("--pdf-outline-rail-inset", `${inset}px`);
    this.interactionHost.style.setProperty("--pdf-outline-rail-width", `${width}px`);
    this.interactionHost.setAttribute("data-outline-rail", "true");
  }

  private updateOutlineActive(publish = false): void {
    if (!this.outline) return;
    const location = this.outlineViewport;
    const page = location?.pageNumber ?? this.viewer.currentPageNumber;
    const viewport = this.pageView(page)?.viewport ?? null;
    const top = viewport && location ? viewport.convertToViewportPoint(location.left, location.top)[1] : 0;
    if (this.outlineJump && this.container.scrollTop !== this.outlineJump.scrollTop) this.outlineJump = null;
    let active = this.outlineJump?.id;
    if (active === undefined && this.container.scrollTop > 0
      && this.container.scrollHeight - this.container.clientHeight - this.container.scrollTop <= 2) {
      // The last heading may be visible but unable to reach the reading line
      // at the top of the viewport. Use the visible bottom only at the end.
      const lastPage = this.pageView(this.document.numPages);
      if (lastPage) {
        const bottom = this.container.getBoundingClientRect().top + this.container.clientTop + this.container.clientHeight;
        const visibleBottom = bottom - lastPage.div.getBoundingClientRect().top;
        if (visibleBottom > 0) {
          const last = this.outline.active(this.document.numPages, Math.min(visibleBottom, lastPage.viewport.height), lastPage.viewport);
          if (last !== null) active = last;
        }
      }
    }
    const next = active ?? this.outline.active(page, top + 18, viewport);
    if (!publish && next === this.outlineActive) return;
    this.outlineActive = next;
    this.callbacks.onOutline(this.outline.entries, next);
  }

  private resizePending = false;
  private scheduleUpdate(resize = false): void {
    if (this.destroyed) return;
    this.resizePending ||= resize;
    if (this.frame !== null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.destroyed || !this.initialized) return;
      if (this.resizePending) {
        this.resizePending = false;
        if (this.container.clientWidth !== this.fittedWidth || this.fitMode === "page" && this.container.clientHeight !== this.fittedHeight) this.applyZoom();
        this.viewer.update();
      }
      const location = this.location();
      if (location) this.callbacks.onLocation(location);
      if (this.outline && this.isVisibleViewer()) this.updateOutlineRail();
      this.updateOutlineActive();
    });
  }

  private async navigate(location: PdfLocation, mark: boolean): Promise<void> {
    const sequence = ++this.navigation;
    const target = mark ? this.target : null;
    const pageNumber = this.clampPageNumber(location.page);
    try {
      const page = await this.document.getPage(pageNumber);
      if (this.destroyed || sequence !== this.navigation) return;
      const [x, y] = sourceLocationToPdfPoint(page.getViewport({ scale: 1 }), location.x, location.y);
      this.viewer.scrollPageIntoView({ pageNumber, destArray: [null, { name: "XYZ" }, x, y, null],
        ignoreDestinationZoom: true, center: "both" });
      if (mark) this.updateMarker();
      this.viewer.update();
      if (target) this.callbacks.onTargetApplied?.(target);
    } catch { if (!this.destroyed && sequence === this.navigation) this.callbacks.onError(); }
  }

  private clampPageNumber(page: number): number {
    return Math.max(1, Math.min(this.document.numPages, page));
  }

  private updateMarker(): void {
    if (!this.target || this.destroyed) return;
    const page = this.pageView(this.target.page);
    if (!page) return;
    const point = sourceLocationToPdfPoint(page.viewport, this.target.x, this.target.y);
    const [x, y] = page.viewport.convertToViewportPoint(...point);
    this.marker ??= window.document.createElement("span");
    this.marker.className = "pdf-sync-marker";
    this.marker.style.left = `${x}px`;
    this.marker.style.top = `${y}px`;
    page.div.append(this.marker);
  }

  private doubleClick = (event: MouseEvent): void => {
    if (!this.ready || !(event.target instanceof Element) || event.target.closest("a, button, input, textarea")) return;
    const element = event.target.closest<HTMLElement>(".page[data-page-number]");
    const pageNumber = Number(element?.dataset.pageNumber);
    const page = this.pageView(pageNumber);
    if (!page || page.renderingState !== RenderingStates.FINISHED || !element || !this.container.contains(element)) return;
    const bounds = element.getBoundingClientRect();
    const [x, y] = pdfPointToSourceLocation(page.viewport, event.clientX - bounds.left, event.clientY - bounds.top);
    this.callbacks.onDoubleClick({ page: pageNumber, x, y });
  };

  private wheel = (event: WheelEvent): void => {
    if (event.defaultPrevented) return;
    if (event.ctrlKey && this.ownsZoomEvent(event)) {
      // Trackpad pinch is a Ctrl+wheel gesture in Chromium/Firefox. Keep
      // browser zoom outside the PDF and ordinary scrolling untouched.
      event.preventDefault();
      if (this.gestureStartZoom !== null) return; // Safari may emit both streams.
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.container.clientHeight : 1;
      this.queueGestureZoom((this.pendingZoom?.zoom ?? this.zoom) * Math.exp(-event.deltaY * units / 100), event.clientX, event.clientY);
      return;
    }
    if (!(event.target instanceof Node) || !this.container.contains(event.target)
      || !event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    this.container.scrollLeft += event.deltaY;
    this.scheduleUpdate();
  };

  private isVisibleViewer(): boolean {
    return this.ready && !this.destroyed && !this.container.classList.contains("pdf-viewer-pending");
  }

  private ownsZoomEvent(event: Event): boolean {
    if (!this.isVisibleViewer()) return false;
    if (event.target instanceof Node && this.interactionHost.contains(event.target)) return true;
    // Some browser gesture events target the page instead of the focused viewer.
    const document = window.document;
    return (event.target === window || event.target === document || event.target === document.body || event.target === document.documentElement)
      && this.interactionHost.contains(document.activeElement);
  }

  private focusPreview = (event: PointerEvent): void => {
    if (!this.isVisibleViewer() || event.button !== 0 || !(event.target instanceof Element)
      || event.target.closest("a, button, input, textarea, select, [contenteditable], .pdf-outline-panel")) return;
    this.container.focus({ preventScroll: true });
  };

  private gestureStart = (event: Event): void => {
    if (event.defaultPrevented || !this.ownsZoomEvent(event)) return;
    event.preventDefault();
    this.gestureStartZoom = this.pendingZoom?.zoom ?? this.zoom;
  };

  private gestureChange = (event: Event): void => {
    if (this.gestureStartZoom === null) return;
    event.preventDefault();
    const gesture = event as PdfGestureEvent;
    if (Number.isFinite(gesture.scale) && gesture.scale > 0) {
      this.queueGestureZoom(this.gestureStartZoom * gesture.scale, gesture.clientX, gesture.clientY);
    }
  };

  private gestureEnd = (event: Event): void => {
    if (this.gestureStartZoom === null) return;
    event.preventDefault();
    this.gestureStartZoom = null;
  };

  private queueGestureZoom(value: number, x: number, y: number): void {
    if (!Number.isFinite(value)) return;
    const bounds = this.container.getBoundingClientRect();
    this.pendingZoom = {
      zoom: Math.max(Math.min(PDF_MIN_ZOOM, this.zoom), Math.min(PDF_MAX_ZOOM, value)),
      origin: [Number.isFinite(x) && x >= bounds.left && x <= bounds.left + bounds.width ? x : bounds.left + bounds.width / 2,
        Number.isFinite(y) && y >= bounds.top && y <= bounds.top + bounds.height ? y : bounds.top + bounds.height / 2]
    };
    if (this.zoomFrame !== null) return;
    this.zoomFrame = window.requestAnimationFrame(() => {
      this.zoomFrame = null;
      const pending = this.pendingZoom;
      this.pendingZoom = null;
      const page = this.pageView(this.viewer.currentPageNumber);
      if (!pending || !page || !this.isVisibleViewer()) return;
      const fitScale = (this.container.clientWidth - PdfViewerSession.PAGE_WIDTH_PADDING) / page.width * page.scale;
      if (fitScale <= 0 || pending.zoom === this.zoom) return;
      // PDF.js subtracts the container's offset-parent coordinates, not its
      // client rect. Translate the gesture origin for our nested preview pane.
      const bounds = this.container.getBoundingClientRect();
      const origin = [pending.origin[0] - bounds.left + this.container.offsetLeft,
        pending.origin[1] - bounds.top + this.container.offsetTop];
      // Use the native pointer-anchored scaling and delayed rasterization;
      // don't restart expensive canvas painting for every wheel event.
      this.viewer.updateScale({ scaleFactor: fitScale * pending.zoom / 100 / this.viewer.currentScale,
        drawingDelay: 150, origin });
      this.zoom = this.viewer.currentScale / fitScale * 100;
      this.fitMode = null;
      this.updateMarker();
      this.callbacks.onZoom(this.zoom);
    });
  }

  private cancelGestureZoom(): void {
    if (this.zoomFrame !== null) window.cancelAnimationFrame(this.zoomFrame);
    this.zoomFrame = null;
    this.pendingZoom = null;
    this.gestureStartZoom = null;
  }
}
