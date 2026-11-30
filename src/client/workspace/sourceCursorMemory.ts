import { scopedStorageKey } from "../basePath";

export interface SourceCaret {
  line: number;
  column: number;
  viewport?: SourceViewport;
}

export interface SourceViewport {
  top: number;
  left: number;
  anchor?: { line: number; column: number; side: -1 | 1; offset: number };
}

const MAX_FILES = 200;

const withinPath = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
const validCoordinate = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Recent editor positions for one user and project within the current browser tab. */
export function createSourceCursorMemory(userId: string, projectId: string) {
  const key = scopedStorageKey(`texlite-source-carets:${JSON.stringify([userId, projectId])}`);
  const positions = new Map<string, SourceCaret>();
  const editors = new Map<string, object>();
  let timer: number | null = null;
  let dirty = false;
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "[]");
    if (Array.isArray(stored)) for (const entry of stored.slice(-MAX_FILES)) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
      const position = entry[1] as Partial<SourceCaret> | undefined;
      if (position && validCoordinate(position.line) && validCoordinate(position.column)) {
        const viewport = position.viewport;
        const anchor = viewport?.anchor;
        positions.set(entry[0], { line: position.line, column: position.column,
          ...(viewport && Number.isFinite(viewport.top) && viewport.top >= 0 && Number.isFinite(viewport.left)
            ? { viewport: { top: viewport.top, left: viewport.left,
              ...(anchor && validCoordinate(anchor.line) && validCoordinate(anchor.column)
                && (anchor.side === -1 || anchor.side === 1) && Number.isFinite(anchor.offset) ? { anchor } : {}) } } : {}) });
      }
    }
  } catch { /* Storage can be unavailable; still remember within the workspace. */ }

  const flush = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    if (!dirty) return;
    dirty = false;
    try { window.sessionStorage.setItem(key, JSON.stringify([...positions])); }
    catch { /* In-memory positions remain usable. */ }
  };

  const queueFlush = () => {
    dirty = true;
    if (timer === null && typeof window !== "undefined") timer = window.setTimeout(flush, 300);
  };

  return {
    get: (path: string) => positions.get(path),
    track(path: string) {
      // A moved/deleted editor can still receive updates before it unmounts.
      // Its writer must not recreate the old entry.
      const token = {};
      editors.set(path, token);
      const isCurrent = () => editors.get(path) === token;
      return {
        isCurrent,
        close: () => { if (isCurrent()) editors.delete(path); },
        remember(line: number, column: number, viewport?: SourceViewport) {
          if (!isCurrent()) return;
          const previous = positions.get(path);
          const scroll = viewport ?? previous?.viewport;
          const oldScroll = previous?.viewport;
          if (previous?.line === line && previous.column === column
            && oldScroll?.top === scroll?.top && oldScroll?.left === scroll?.left
            && oldScroll?.anchor?.line === scroll?.anchor?.line && oldScroll?.anchor?.column === scroll?.anchor?.column
            && oldScroll?.anchor?.side === scroll?.anchor?.side && oldScroll?.anchor?.offset === scroll?.anchor?.offset) return;
          positions.delete(path);
          positions.set(path, { line, column, ...(scroll ? { viewport: scroll } : {}) });
          if (positions.size > MAX_FILES) {
            const oldest = positions.keys().next().value;
            if (oldest !== undefined) positions.delete(oldest);
          }
          queueFlush();
        }
      };
    },
    move(source: string, destination: string) {
      if (source === destination) return;
      for (const path of editors.keys()) if (withinPath(source, path)) editors.delete(path);
      const moved = [...positions].filter(([path]) => withinPath(source, path));
      for (const [path] of moved) positions.delete(path);
      for (const [path, position] of moved) {
        positions.set(`${destination}${path.slice(source.length)}`, position);
      }
      if (moved.length) queueFlush();
    },
    remove(root: string) {
      for (const path of editors.keys()) if (withinPath(root, path)) editors.delete(path);
      for (const path of positions.keys()) {
        if (withinPath(root, path)) {
          positions.delete(path);
          queueFlush();
        }
      }
    },
    flush
  };
}

export type SourceCursorMemory = ReturnType<typeof createSourceCursorMemory>;
