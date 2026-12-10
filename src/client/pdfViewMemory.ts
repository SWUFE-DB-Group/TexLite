import { scopedStorageKey } from "./basePath";
import type { PdfTarget, PdfZoomState } from "./pdfViewer";

export const PDF_MIN_ZOOM = 10;
export const PDF_MAX_ZOOM = 200;

interface PdfViewState extends PdfZoomState { page: number }

/** Reading state is per tab, user, project and compile root, not per output URL. */
export function createPdfViewMemory(userId: string, projectId: string, mainFile: string) {
  const key = scopedStorageKey(`texlite-pdf-view:${JSON.stringify([userId, projectId, mainFile])}`);
  let state: PdfViewState = { page: 1, zoom: 100, fitMode: "width" };
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) ?? "null") as Partial<PdfViewState> | null;
    if (saved && typeof saved.page === "number" && Number.isSafeInteger(saved.page) && saved.page > 0) state.page = saved.page;
    if (saved?.fitMode === "page") state.fitMode = "page";
    else if (saved?.fitMode === null && typeof saved.zoom === "number" && Number.isFinite(saved.zoom)) {
      state = { ...state, fitMode: null, zoom: Math.max(PDF_MIN_ZOOM, Math.min(PDF_MAX_ZOOM, saved.zoom)) };
    }
  } catch { /* The in-memory state still survives preview switches. */ }

  // SyncTeX jumps are transient. Do not replay one that already ran when
  // the preview remounts; a new jump must still take priority over memory.
  const visitedTargets = new WeakSet<PdfTarget>();
  return {
    key,
    read: () => state,
    remember(next: Partial<PdfViewState>) {
      const view = { ...state, ...next };
      if (view.fitMode !== null) view.zoom = 100;
      if (view.page === state.page && view.zoom === state.zoom && view.fitMode === state.fitMode) return;
      state = view;
      try { window.sessionStorage.setItem(key, JSON.stringify(view)); }
      catch { /* Keep the in-memory value when storage is blocked. */ }
    },
    hasVisitedTarget: (target: PdfTarget) => visitedTargets.has(target),
    visitTarget: (target: PdfTarget) => { visitedTargets.add(target); }
  };
}

export type PdfViewMemory = ReturnType<typeof createPdfViewMemory>;
