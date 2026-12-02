import type { PDFDocumentProxy, PageViewport } from "pdfjs-dist";
import { describe, expect, it, vi } from "vitest";
import { loadPdfOutline, PdfOutlineIndex, type PdfOutlineEntry } from "../src/client/pdfBookmarks";

describe("PDF bookmarks", () => {
  it("resolves named and explicit destinations, keeping nested internal entries without external actions", async () => {
    const ref = { num: 33, gen: 0 };
    const title = (title: string, dest: unknown, items: unknown[] = [], url?: string) => ({ title, dest, items, url });
    const pdf = {
      numPages: 4,
      getOutline: vi.fn(async () => [title("Overview", [0, { name: "Fit" }]), title("Methods", null, [
        title("Participants", "sec.participants"), title("Same anchor", "sec.participants"), title("Protocol", [ref, { name: "FitH" }, 400]),
        title("Bad coordinates", [1, { name: "XYZ" }, "wrong", 472, null]), title("Missing page", [20, { name: "Fit" }]),
        title("External link", null, [], "https://example.com")
      ])]),
      getDestination: vi.fn(async () => [ref, { name: "XYZ" }, 21, 600, 1.5]),
      cachedPageNumber: vi.fn(() => null),
      getPageIndex: vi.fn(async () => 2),
      getPage: vi.fn()
    };
    const entries = await loadPdfOutline(pdf as unknown as PDFDocumentProxy, new AbortController().signal);
    expect(entries.map(({ title, depth, destination }) => [title, depth, destination?.page])).toEqual([
      ["Overview", 0, 1], ["Methods", 0, undefined], ["Participants", 1, 3], ["Same anchor", 1, 3], ["Protocol", 1, 3]
    ]);
    expect(entries[2].destination?.array).toEqual([ref, { name: "XYZ" }, 21, 600, 1.5]);
    expect(pdf.getDestination).toHaveBeenCalledExactlyOnceWith("sec.participants");
    expect(pdf.getPageIndex).toHaveBeenCalledExactlyOnceWith(ref);
    expect(pdf.getPage).not.toHaveBeenCalled();
  });

  it("stops publishing bookmarks when the document is replaced during resolution", async () => {
    const controller = new AbortController();
    const pdf = {
      numPages: 1,
      getOutline: vi.fn(async () => [{ title: "Chapter", dest: "one", items: [] }]),
      getDestination: vi.fn(async () => { controller.abort(); return [0, { name: "Fit" }]; })
    };
    expect(await loadPdfOutline(pdf as unknown as PDFDocumentProxy, controller.signal)).toEqual([]);
  });

  it("follows distinct anchors on the same page, using the active viewport orientation", () => {
    const entries: PdfOutlineEntry[] = [
      { id: 0, title: "Introduction", depth: 0, destination: { page: 1, array: [0, { name: "XYZ" }, 20, 700, null] } },
      { id: 1, title: "Results", depth: 0, destination: { page: 3, array: [2, { name: "XYZ" }, 100, 600, null] } },
      { id: 2, title: "Comparison", depth: 1, destination: { page: 3, array: [2, { name: "XYZ" }, 500, 400, null] } }
    ];
    const index = new PdfOutlineIndex(entries);
    const portrait = { viewBox: [0, 0, 600, 800], convertToViewportPoint: (x: number, y: number) => [x, 800 - y] } as PageViewport;
    const rotated = { viewBox: [0, 0, 600, 800], convertToViewportPoint: (x: number, y: number) => [y, x] } as PageViewport;
    expect(index.active(1, 0, portrait)).toBe(0);
    expect(index.active(2, 100, portrait)).toBe(0);
    expect(index.active(3, 100, portrait)).toBe(0);
    expect(index.active(3, 250, portrait)).toBe(1);
    expect(index.active(3, 420, portrait)).toBe(2);
    expect(index.active(3, 420, rotated)).toBe(1);
    expect(index.active(4, 0, null)).toBe(2);
  });
});
