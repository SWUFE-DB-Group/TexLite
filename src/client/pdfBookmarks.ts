import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";

type OutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];
type DestinationKind = "XYZ" | "Fit" | "FitB" | "FitH" | "FitBH" | "FitV" | "FitBV" | "FitR";

export interface PdfOutlineDestination {
  page: number;
  array: [unknown, { name: DestinationKind }, ...(number | null)[]];
}

export interface PdfOutlineEntry {
  id: number;
  title: string;
  depth: number;
  destination: PdfOutlineDestination | null;
}

const destinationCoordinates: Record<DestinationKind, number> = {
  XYZ: 3, Fit: 0, FitB: 0, FitH: 1, FitBH: 1, FitV: 1, FitBV: 1, FitR: 4
};

/** Resolve bookmark destinations without loading page text or painting any pages. */
export async function loadPdfOutline(document: PDFDocumentProxy, signal: AbortSignal): Promise<PdfOutlineEntry[]> {
  const roots = await document.getOutline();
  if (!roots?.length || signal.aborted) return [];
  const rows: (PdfOutlineEntry & { parent: number | null; target: OutlineNode["dest"] })[] = [];
  const stack: { node: OutlineNode; parent: number | null; depth: number }[] = roots.slice().reverse().map((node) => ({ node, parent: null, depth: 0 }));
  while (stack.length) {
    const { node, parent, depth } = stack.pop()!;
    const title = node.title.trim();
    let childParent = parent;
    if (title) {
      childParent = rows.length;
      rows.push({ id: childParent, parent, depth, title, destination: null, target: node.url || node.unsafeUrl ? null : node.dest });
    }
    for (let i = node.items.length - 1; i >= 0; i--) stack.push({ node: node.items[i], parent: childParent, depth: depth + Number(Boolean(title)) });
  }

  const named = new Map<string, Promise<unknown[] | null>>();
  const pages = new Map<string, Promise<number>>();
  const resolve = async (target: OutlineNode["dest"]): Promise<PdfOutlineDestination | null> => {
    try {
      if (typeof target === "string" && !named.has(target)) named.set(target, document.getDestination(target));
      const array: unknown = typeof target === "string" ? await named.get(target) : target;
      if (!Array.isArray(array) || signal.aborted) return null;
      const [ref, kind, ...coords] = array;
      const name = kind?.name as DestinationKind;
      if (!Object.hasOwn(destinationCoordinates, name) || coords.length !== destinationCoordinates[name]
        || coords.some((coord) => !Number.isFinite(coord) && (coord !== null || name === "FitR"))) return null;
      let page = 0;
      if (Number.isInteger(ref)) page = ref + 1; // Explicit PDF page indexes are zero-based.
      else if (ref && Number.isInteger(ref.num) && Number.isInteger(ref.gen)) {
        const key = `${ref.num}:${ref.gen}`;
        page = document.cachedPageNumber(ref) ?? 0;
        if (!page) {
          if (!pages.has(key)) pages.set(key, document.getPageIndex(ref));
          page = (await pages.get(key)!) + 1;
        }
      }
      return page > 0 && page <= document.numPages ? { page, array: [ref, { name }, ...coords] } : null;
    } catch { return null; } // A malformed bookmark must not fail the whole preview.
  };
  for (let i = 0; i < rows.length && !signal.aborted; i += 8) {
    await Promise.all(rows.slice(i, i + 8).map(async (row) => { row.destination = await resolve(row.target); }));
  }
  if (signal.aborted) return [];

  // Keep internal destinations and their ancestors. Never turn external PDF
  // actions into outline links, but let a parent label group internal children.
  const kept = new Set<number>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.destination && !kept.has(row.id)) continue;
    kept.add(row.id);
    if (row.parent !== null) kept.add(row.parent);
  }
  return rows.filter((row) => kept.has(row.id)).map(({ id, title, depth, destination }) => ({ id, title, depth, destination }));
}

function outlineTop({ array: [, { name }, a, b, c, d] }: PdfOutlineDestination, viewport: PageViewport): number {
  const [left, bottom, right, top] = viewport.viewBox;
  const y = (x: number, value: number) => Math.max(0, viewport.convertToViewportPoint(x, value)[1]);
  if (name === "XYZ" && (a != null || b != null)) return y(a ?? left, b ?? top);
  if ((name === "FitH" || name === "FitBH") && a != null) return Math.min(y(left, a), y(right, a));
  if ((name === "FitV" || name === "FitBV") && a != null) return Math.min(y(a, bottom), y(a, top));
  if (name === "FitR") return Math.min(y(a!, b!), y(c!, d!));
  return 0;
}

/** Resolve the reading marker without scanning the entire outline on scroll. */
export class PdfOutlineIndex {
  private readonly byPage = new Map<number, { id: number; destination: PdfOutlineDestination }[]>();
  private readonly pages: number[];

  constructor(readonly entries: readonly PdfOutlineEntry[]) {
    for (const { id, destination } of entries) {
      if (!destination) continue;
      const items = this.byPage.get(destination.page) ?? [];
      items.push({ id, destination });
      this.byPage.set(destination.page, items);
    }
    this.pages = [...this.byPage.keys()].sort((a, b) => a - b);
  }

  active(page: number, top: number, viewport: PageViewport | null): number | null {
    let start = 0, end = this.pages.length;
    while (start < end) {
      const middle = (start + end) >>> 1;
      if (this.pages[middle] < page) start = middle + 1;
      else end = middle;
    }
    const prior = this.byPage.get(this.pages[start - 1])?.at(-1)?.id ?? null;
    const items = this.byPage.get(page);
    if (!items) return prior;
    if (!viewport) return items[0].id;
    let selected = prior, nearest = -Infinity;
    for (const { id, destination } of items) {
      const offset = outlineTop(destination, viewport);
      if (offset <= top && offset >= nearest) { selected = id; nearest = offset; }
    }
    // At the beginning of the first bookmarked page, show its first heading
    // even if it begins below the top margin. A prior section still wins on later pages.
    return selected ?? items[0].id;
  }
}
