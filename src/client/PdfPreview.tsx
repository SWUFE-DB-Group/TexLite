import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, LoaderCircle, Minus, Plus, RefreshCw, Search, X } from "lucide-react";
import { acquirePdfDocument, evictPdfDocument, type PdfDocumentLease, type PdfLoadingMode } from "./pdfDocuments";
import { PDF_MIN_ZOOM, PDF_MAX_ZOOM, PdfViewerSession, type PdfFindOptions, type PdfFindQuery, type PdfFindResult, type PdfFitMode, type PdfTarget, type PdfZoomState } from "./pdfViewer";
import { PdfZoomMenu } from "./PdfZoomMenu";
import { PdfOutline } from "./PdfOutline";
import type { PdfOutlineEntry } from "./pdfBookmarks";
import { formatShortcutKey } from "./shortcuts";
import type { PdfViewMemory } from "./pdfViewMemory";

export { evictPdfDocument, preloadPdf, preloadPdfRuntime, type PdfLoadingMode } from "./pdfDocuments";
export type { PdfTarget } from "./pdfViewer";

interface PreviewDocument {
  url: string;
  lease: PdfDocumentLease;
  session: PdfViewerSession | null;
  appliedTarget?: PdfTarget;
}

const pdfFindToggles = [["caseSensitive", "Aa", "matchCase"], ["wholeWord", "ab", "wholeWord"]] as const;

function dispose(document: PreviewDocument | null): void {
  if (!document) return;
  document.session?.destroy();
  document.lease.release();
}

export function PdfPreview({ toolbarHost, url, loadingMode, target, compiling = false, showOutline = true, viewMemory, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange }: {
  url: string;
  toolbarHost?: HTMLDivElement | null;
  loadingMode: PdfLoadingMode;
  target: PdfTarget | null;
  compiling?: boolean;
  showOutline?: boolean;
  viewMemory?: PdfViewMemory;
  onViewportLocation: (page: number, x: number, y: number) => void;
  onDoubleClickLocation?: (page: number, x: number, y: number) => void;
  onDisplayedUrlChange?: (url: string) => void;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const displayed = useRef<PreviewDocument | null>(null);
  const pending = useRef<PreviewDocument | null>(null);
  const [displayedUrl, setDisplayedUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [scale, setScale] = useState<PdfZoomState>(() => {
    const saved = viewMemory?.read();
    return saved ? { zoom: saved.zoom, fitMode: saved.fitMode } : { zoom: 100, fitMode: "width" };
  });
  const { zoom, fitMode } = scale;
  const [pagination, setPagination] = useState({ page: 0, totalPages: 0 });
  const [outline, setOutline] = useState<{ owner: PreviewDocument; entries: readonly PdfOutlineEntry[]; activeId: number | null } | null>(null);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const findId = useId();
  const findTrigger = useRef<HTMLButtonElement>(null);
  const findBar = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findOrigin = useRef<HTMLElement | null>(null);
  const composingFind = useRef(false);
  const findQuery = useRef<PdfFindQuery | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findDraft, setFindDraft] = useState("");
  const [findOptions, setFindOptions] = useState<PdfFindOptions>({ caseSensitive: false, wholeWord: false });
  const [findResult, setFindResult] = useState<PdfFindResult | null>(null);
  const latest = useRef({ url, target, scale, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange });
  latest.current = { url, target, scale, onViewportLocation, onDoubleClickLocation, onDisplayedUrlChange };

  useEffect(() => {
    let cancelled = false;
    const entry: PreviewDocument = { url, lease: acquirePdfDocument(url, loadingMode), session: null };
    pending.current = entry;
    setError(false);
    setLoading(true);
    const fail = () => {
      if (cancelled || (pending.current !== entry && displayed.current !== entry)) return;
      if (pending.current === entry) { pending.current = null; dispose(entry); }
      setError(true);
      setLoading(false);
    };
    void entry.lease.promise.then((document) => {
      if (cancelled || pending.current !== entry || !host.current) return;
      entry.session = new PdfViewerSession(host.current, document, {
        onReady: () => {
          if (cancelled || pending.current !== entry) return;
          const previous = displayed.current;
          pending.current = null;
          displayed.current = entry;
          entry.session?.show();
          setOutline(null);
          setFindResult(null);
          if (entry.session) {
            const pageState = entry.session.pageState();
            setPagination(pageState);
            latest.current.scale = entry.session.zoomState();
            setScale(latest.current.scale);
            viewMemory?.remember({ page: pageState.page, ...latest.current.scale });
            if (entry.appliedTarget) viewMemory?.visitTarget(entry.appliedTarget);
            if (findQuery.current) entry.session.findText(findQuery.current);
          }
          setPageInput(null);
          setDisplayedUrl(url);
          setLoading(false);
          setError(false);
          latest.current.onDisplayedUrlChange?.(url);
          dispose(previous);
        },
        onError: fail,
        onPageChange: (page, totalPages) => {
          if (displayed.current !== entry) return;
          setPagination({ page, totalPages });
          viewMemory?.remember({ page });
        },
        onTargetApplied: (appliedTarget) => {
          entry.appliedTarget = appliedTarget;
          if (displayed.current === entry) viewMemory?.visitTarget(appliedTarget);
        },
        onFindResult: (result) => {
          if (displayed.current === entry && findQuery.current) setFindResult(result);
        },
        onOutline: (entries, activeId) => {
          if (displayed.current === entry) setOutline({ owner: entry, entries, activeId });
        },
        onZoom: (value, mode = null) => {
          // The old PDF remains interactive while its replacement paints.
          // Carry its zoom forward without accepting stale SyncTeX positions.
          if (displayed.current !== entry) return;
          const nextScale = { zoom: value, fitMode: mode };
          latest.current.scale = nextScale;
          viewMemory?.remember(nextScale);
          setScale((current) => current.zoom === value && current.fitMode === mode ? current : nextScale);
        },
        onLocation: ({ page, x, y }) => {
          if (displayed.current === entry && latest.current.url === entry.url) {
            latest.current.onViewportLocation(page, x, y);
          }
        },
        onDoubleClick: ({ page, x, y }) => {
          if (displayed.current === entry && latest.current.url === entry.url) {
            latest.current.onDoubleClickLocation?.(page, x, y);
          }
        }
      }, {
        ...latest.current.scale,
        page: viewMemory?.read().page,
        location: displayed.current?.session?.location(),
        target: latest.current.target && viewMemory?.hasVisitedTarget(latest.current.target) ? null : latest.current.target
      });
    }).catch(fail);
    return () => {
      cancelled = true;
      if (pending.current === entry) { pending.current = null; dispose(entry); }
      // Keep the displayed document alive while the next request/render starts.
    };
  }, [url, loadingMode, retry, viewMemory]);

  useEffect(() => {
    displayed.current?.session?.setZoom(zoom, fitMode);
    pending.current?.session?.setZoom(zoom, fitMode);
  }, [zoom, fitMode]);

  useEffect(() => {
    if (target && viewMemory?.hasVisitedTarget(target)) return;
    if (displayed.current?.url === url) displayed.current.session?.showTarget(target);
    if (pending.current?.url === url) pending.current.session?.showTarget(target);
  }, [url, target?.nonce, viewMemory]);

  useEffect(() => () => {
    dispose(pending.current);
    dispose(displayed.current);
    pending.current = displayed.current = null;
    latest.current.onDisplayedUrlChange?.("");
  }, []);

  const retryDocument = () => {
    evictPdfDocument(url, loadingMode);
    setRetry((value) => value + 1);
  };
  const selectZoom = (value: number, mode: PdfFitMode) => {
    latest.current.scale = { zoom: value, fitMode: mode };
    viewMemory?.remember(latest.current.scale);
    setScale(latest.current.scale);
  };
  const changeZoom = (difference: number) => selectZoom(Math.max(Math.min(PDF_MIN_ZOOM, zoom), Math.min(PDF_MAX_ZOOM, zoom + difference)), null);
  const changePage = (difference: number) => {
    const session = displayed.current?.session;
    if (!session) return;
    setPageInput(null);
    session.goToPage(session.pageState().page + difference);
  };
  const commitPage = () => {
    if (pageInput !== null && /^\d+$/.test(pageInput.trim())) displayed.current?.session?.goToPage(Number(pageInput.trim()));
    setPageInput(null);
  };

  const openFind = (origin: HTMLElement | null) => {
    if (findOpen) {
      findInput.current?.focus({ preventScroll: true });
      findInput.current?.select();
      return;
    }
    findOrigin.current = origin;
    setFindOpen(true);
  };
  const closeFind = () => {
    if (findBar.current?.contains(document.activeElement)) {
      const origin = findOrigin.current;
      const focus = origin?.isConnected ? origin : findTrigger.current;
      focus?.focus({ preventScroll: true });
    }
    findOrigin.current = null;
    composingFind.current = false;
    findQuery.current = null;
    displayed.current?.session?.clearFind();
    setFindDraft("");
    setFindResult(null);
    setFindOpen(false);
  };
  const updateFind = (value: string, options = findOptions) => {
    setFindDraft(value);
    if (composingFind.current) return;
    const text = value.trim();
    const previous = findQuery.current;
    if (text === (previous?.text ?? "") && (!previous || (previous.caseSensitive === options.caseSensitive && previous.wholeWord === options.wholeWord))) return;
    const query = text ? { text, ...options } : null;
    findQuery.current = query;
    setFindResult(null);
    const session = displayed.current?.session;
    if (query) session?.findText(query);
    else session?.clearFind();
  };
  const stepFind = (direction: "next" | "previous") => {
    if (findQuery.current) displayed.current?.session?.findText(findQuery.current, direction);
  };
  const findKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // React can bubble events from portalled controls that aren't in this PDF.
    if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingFind.current) return;
    if (pagination.totalPages && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      openFind(event.target instanceof HTMLElement ? event.target : null);
    } else if (findOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  };
  const hasFindQuery = findDraft.trim() === findQuery.current?.text;
  const matches = hasFindQuery ? findResult : null;
  const findLabel = t("editor.pdfFind.label");

  const toolbar = <div className="pdf-toolbar" role="toolbar" aria-label={t("editor.pdfControls")}>
      <div className="pdf-page-controls">
        <button type="button" disabled={pagination.page <= 1} title={t("editor.pdfPreviousPage")} aria-label={t("editor.pdfPreviousPage")} onClick={() => changePage(-1)}><ChevronUp size={14} /></button>
        <button type="button" disabled={!pagination.totalPages || pagination.page >= pagination.totalPages} title={t("editor.pdfNextPage")} aria-label={t("editor.pdfNextPage")} onClick={() => changePage(1)}><ChevronDown size={14} /></button>
        <input className="pdf-page-input" type="text" inputMode="numeric" aria-label={t("editor.pdfPageNumber")} placeholder="—" disabled={!pagination.totalPages}
          style={{ width: `${Math.max(2, String(pagination.totalPages).length) + 1}ch` }}
          value={pageInput ?? (pagination.totalPages ? String(pagination.page) : "")}
          onChange={(event) => setPageInput(event.target.value)} onBlur={commitPage}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); commitPage(); }
            else if (event.key === "Escape") { event.preventDefault(); setPageInput(null); }
          }} />
        <span className="pdf-page-total">/ {pagination.totalPages || "—"}</span>
      </div>
      <div className="pdf-zoom-controls">
        <button disabled={zoom <= PDF_MIN_ZOOM} title={t("editor.pdfZoomOut")} aria-label={t("editor.pdfZoomOut")} onClick={() => changeZoom(-10)}><Minus size={14} /></button>
        <PdfZoomMenu zoom={zoom} fitMode={fitMode} onChange={selectZoom} />
        <button disabled={zoom >= PDF_MAX_ZOOM} title={t("editor.pdfZoomIn")} aria-label={t("editor.pdfZoomIn")} onClick={() => changeZoom(10)}><Plus size={14} /></button>
      </div>
      <button type="button" ref={findTrigger} className="pdf-find-trigger" disabled={!pagination.totalPages} aria-label={findLabel}
        title={`${findLabel} (${formatShortcutKey("F")})`} aria-expanded={findOpen} aria-controls={findOpen ? findId : undefined}
        onClick={(event) => findOpen ? closeFind() : openFind(event.currentTarget)}><Search size={15} aria-hidden="true" /></button>
      {showOutline && outline?.entries.length && stage.current ? <PdfOutline key={displayedUrl} stage={stage.current} entries={outline.entries} activeId={outline.activeId}
        onSelect={(id) => { if (displayed.current === outline.owner) void outline.owner.session?.goToOutline(id); }} /> : null}
    </div>;
  return <div className="pdf-viewer" onKeyDown={findKeyDown}>
    {toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar}
    {findOpen && <div className="pdf-find-bar" id={findId} ref={findBar} role="search" aria-label={findLabel}>
      <div className="pdf-find-field" data-no-results={matches?.total === 0 ? "true" : undefined}>
        <input ref={findInput} autoFocus type="text" inputMode="search" enterKeyHint="search" autoComplete="off" spellCheck={false}
          aria-label={findLabel} placeholder={t("editor.pdfFind.placeholder")} value={findDraft}
          onChange={(event) => updateFind(event.currentTarget.value)}
          onCompositionStart={() => { composingFind.current = true; }}
          onCompositionEnd={(event) => { composingFind.current = false; updateFind(event.currentTarget.value); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingFind.current) return;
            event.preventDefault();
            stepFind(event.shiftKey ? "previous" : "next");
          }} />
        <div className="pdf-find-tools">
          {pdfFindToggles.map(([option, symbol, labelKey]) => {
            const label = t(`editor.search.${labelKey}`);
            return <button type="button" key={option} name={option} aria-label={label} title={label}
              aria-pressed={findOptions[option]} onClick={() => {
                const options = { ...findOptions, [option]: !findOptions[option] };
                setFindOptions(options);
                updateFind(findDraft, options);
              }}>{symbol}</button>;
          })}
          <span className="pdf-find-status" role="status">
            {hasFindQuery && (matches ? matches.total > 0 ? <>
              <span aria-hidden="true">{matches.current} / {matches.total}</span>
              <span className="sr-only">{t("editor.pdfFind.position", { current: matches.current, total: matches.total })}</span>
            </> : t("editor.search.noMatches") : t("editor.pdfFind.searching"))}
          </span>
        </div>
      </div>
      <div className="pdf-find-actions">
        <button type="button" disabled={!matches?.total} aria-label={t("editor.pdfFind.previous")} title={`${t("editor.pdfFind.previous")} (Shift+Enter)`}
          onClick={() => stepFind("previous")}><ChevronUp size={15} aria-hidden="true" /></button>
        <button type="button" disabled={!matches?.total} aria-label={t("editor.pdfFind.next")} title={`${t("editor.pdfFind.next")} (Enter)`}
          onClick={() => stepFind("next")}><ChevronDown size={15} aria-hidden="true" /></button>
        <button type="button" aria-label={t("editor.pdfFind.close")} title={`${t("editor.pdfFind.close")} (Esc)`} onClick={closeFind}><X size={15} aria-hidden="true" /></button>
      </div>
    </div>}
    <div className="pdf-stage" ref={stage}>
      <div className="pdf-pages" ref={host} />
      {!displayedUrl && <div className="pdf-initial-state">
        {error ? <div className="preview-empty"><strong>{t("editor.pdfLoadFailed")}</strong><button type="button" onClick={retryDocument}><RefreshCw size={14} />{t("common.retry")}</button></div> :
          <div className="pdf-loading" role="status" aria-live="polite"><LoaderCircle className="spin" size={24} /><span>{t("editor.loadingPdf")}</span></div>}
      </div>}
      {compiling && <div className="pdf-compiling-overlay" role="status" aria-live="polite"><LoaderCircle className="spin" size={16} /><span>{t("editor.compiling")}</span></div>}
      {loading && displayedUrl && !compiling && <div className="pdf-loading-overlay" role="status" aria-live="polite"><LoaderCircle className="spin" size={16} /><span>{t("editor.loadingPdf")}</span></div>}
      {error && displayedUrl && <div className="pdf-load-error-overlay" role="status" aria-live="polite"><span>{t("editor.pdfLoadFailed")}</span><button type="button" onClick={retryDocument}><RefreshCw size={13} />{t("common.retry")}</button></div>}
    </div>
  </div>;
}
