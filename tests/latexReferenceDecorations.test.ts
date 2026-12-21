import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { findLatexReferences } from "../src/shared/latexReferences";
import {
  LatexReferenceViewportCache,
  referenceScanWindows
} from "../src/client/latexReferenceDecorations";

function windowAround(source: string, needle: string): { from: number; to: number } {
  const from = source.indexOf(needle);
  if (from < 0) throw new Error(`Missing ${needle}`);
  return { from, to: from + needle.length };
}

describe("LaTeX reference viewport cache", () => {
  it("avoids full fallback on a synchronous lookup across a long comment", () => {
    const source = "\\cite{first}\n%" + "x".repeat(60_000) + "\n\\cite{last}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    const slice = vi.spyOn(doc, "sliceString");
    expect(cache.referencesThrough(doc, 6_000, false).map((ref) => ref.key)).toEqual(["first"]);
    expect(slice).toHaveBeenCalledExactlyOnceWith(0, 6_000);
    slice.mockRestore();
    expect(cache.referencesFor(doc)).toEqual(findLatexReferences(source));
  });

  it("reuses bounded prefix coverage and extends it only when needed", () => {
    const source = "\\cite{first}\n" + "Paragraph.\n".repeat(600) + "\\cite{last}";
    const state = EditorState.create({ doc: source });
    const scan = vi.fn(findLatexReferences);
    const cache = new LatexReferenceViewportCache(scan);
    expect(cache.referencesThrough(state.doc, state.doc.line(1).to).map((reference) => reference.key)).toEqual(["first"]);
    expect(scan).toHaveBeenLastCalledWith("\\cite{first}");
    expect(cache.cachedThrough(state.doc, state.doc.line(1).to)).not.toBeNull();
    expect(cache.cachedThrough(state.doc, source.length)).toBeNull();
    cache.referencesThrough(state.doc, state.doc.line(1).to - 1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(cache.referencesFor(state.doc).map((reference) => reference.key)).toEqual(["first", "last"]);
    expect(scan).toHaveBeenCalledTimes(2);
    cache.clear();
    expect(cache.cachedThrough(state.doc, 0)).toBeNull();
  });

  it("scans an immutable document once across ordinary viewport changes", () => {
    const source = [
      "\\cite{intro}",
      ...Array.from({ length: 400 }, (_, index) => `Ordinary paragraph ${index}.`),
      "\\cite{middle}",
      ...Array.from({ length: 400 }, (_, index) => `More ordinary paragraph ${index}.`),
      "\\ref{appendix}"
    ].join("\n");
    const state = EditorState.create({ doc: source });
    const scan = vi.fn(findLatexReferences);
    const cache = new LatexReferenceViewportCache(scan);

    const firstWindow = referenceScanWindows(state.doc, [windowAround(source, "\\cite{middle}")], 0);
    expect(cache.referencesIn(state.doc, firstWindow).map((reference) => reference.key)).toEqual(["middle"]);

    const secondWindow = referenceScanWindows(state.doc, [windowAround(source, "\\ref{appendix}")], 0);
    expect(cache.referencesIn(state.doc, secondWindow).map((reference) => reference.key)).toEqual(["appendix"]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenLastCalledWith(source);

    const edited = state.update({ changes: { from: source.length, insert: "\n\\cite{new}" } }).state;
    const editedWindow = referenceScanWindows(edited.doc, [windowAround(edited.doc.toString(), "\\cite{new}")], 0);
    expect(cache.referencesIn(edited.doc, editedWindow).map((reference) => reference.key)).toEqual(["new"]);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("keeps literal-environment context when a far-away viewport is scanned", () => {
    const source = [
      "\\begin{verbatim}",
      "\\cite{hidden}",
      ...Array.from({ length: 300 }, () => "literal source"),
      "\\end{verbatim}",
      "\\cite{visible}"
    ].join("\n");
    const state = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    const windows = referenceScanWindows(state.doc, [windowAround(source, "\\cite{visible}")], 0);

    expect(cache.referencesIn(state.doc, windows).map((reference) => reference.key)).toEqual(["visible"]);
  });

  it("extends default viewport scans incrementally without reslicing committed prefixes", () => {
    const source = [
      "\\cite{first}",
      "\\cites[see]{a}\n  [p. 2]{b}",
      "\\cite{unclosed",
      "\\begin{verbatim}",
      "\\cite{hidden}",
      ...Array.from({ length: 400 }, (_, i) => `Literal line ${i} with padding text.`),
      "\\end{verbatim}",
      ...Array.from({ length: 400 }, (_, i) => `Ordinary paragraph ${i} with \\cite{ref${i}}.`),
      "\\verb|\\cite{inVerb}| \\ref{afterVerb}",
      "\\crefrange{fig:one}\n{fig:two}",
      "\\cite{last}"
    ].join("\n");
    const expected = findLatexReferences(source);
    const state = EditorState.create({ doc: source });
    const sliceSpy = vi.spyOn(state.doc, "sliceString");
    const cache = new LatexReferenceViewportCache();

    const steps = 20;
    let last: readonly ReturnType<typeof findLatexReferences>[number][] = [];
    for (let step = 1; step <= steps; step += 1) {
      const to = Math.floor((source.length * step) / steps);
      last = cache.referencesThrough(state.doc, to);
    }
    expect(last).toEqual(expected);

    // O(N^2) prefix rescanning over 20 equal steps would slice ~10.5x source.length.
    // Incremental scanning stays well below 2x even with an unclosed citation and verbatim block.
    const totalSliced = sliceSpy.mock.calls.reduce(
      (sum, [from = 0, to = state.doc.length]) => sum + Math.max(0, to - from),
      0
    );
    expect(totalSliced).toBeLessThan(source.length * 2);
    sliceSpy.mockRestore();
  });

  it("preserves references in a >4KB multiline citation spanning multiple scroll chunks", () => {
    const keys = Array.from({ length: 521 }, (_, i) => `paper_key_${String(i).padStart(4, "0")}`);
    const source = `\\cite{\n  ${keys.join(",\n  ")}\n}\n\\ref{after_long}`;
    const expected = findLatexReferences(source);
    const state = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();

    let last: readonly ReturnType<typeof findLatexReferences>[number][] = [];
    for (let step = 1; step <= 10; step += 1) {
      last = cache.referencesThrough(state.doc, Math.floor((source.length * step) / 10));
    }
    expect(last).toHaveLength(522);
    expect(last).toEqual(expected);
  });

  it("matches full and incremental scans after brace-protected brackets before a >8KB optional argument", () => {
    const source = `\\cite[{[}]{short}\n\\cite[see % ${"x".repeat(9_000)}\n p. 5]{long}`;
    const expected = findLatexReferences(source);
    expect(expected.map((reference) => reference.key)).toEqual(["short", "long"]);

    const state = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    for (const stop of [25, 2_000, 5_000, source.length]) {
      cache.referencesThrough(state.doc, stop);
    }
    expect(cache.referencesFor(state.doc)).toEqual(expected);
  });
});
