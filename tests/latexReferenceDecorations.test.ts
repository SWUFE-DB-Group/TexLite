import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { findLatexReferences, scanLatexReferencesChunk, type LatexReferenceScanState } from "../src/shared/latexReferences";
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
  it("retries a citation when another command exhausted its viewport probe budget", () => {
    const prefix = "\\cite{first,\\cite{inner,";
    const source = prefix + "x".repeat(40_000) + "},last}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    cache.referencesThrough(doc, prefix.length, true, true);
    expect(cache.referencesThrough(doc, prefix.length, true, true).map(item => item.key)).toContain("first");
    expect(cache.referencesFor(doc)).toEqual(findLatexReferences(source));
  });

  it("resolves deeply merged bracket waiters without recursion or mutating checkpoints", () => {
    const prefix = "\\cite[{".repeat(12000) + "}".repeat(12000);
    const first = scanLatexReferencesChunk(prefix, 0, { openLiteralEnvironment: null }, false);
    const finish = () => scanLatexReferencesChunk("]{ok}", first.nextSafeOffset, first.state, true);
    expect(finish().references).toHaveLength(12000);
    expect(finish().references).toHaveLength(12000);
  });

  it("reprobes a retained pending citation without trusting the old closing brace", () => {
    const source = "\\cite{first,\n" + "more,\n".repeat(600) + "last}\n";
    for (const remove of [false, true]) {
      const state = EditorState.create({ doc: source });
      const cache = new LatexReferenceViewportCache();
      expect(cache.referencesThrough(state.doc, 1500, true, true)[0]?.key).toBe("first");
      const from = source.indexOf("}");
      const doc = state.update({ changes: { from, to: from + 1, insert: remove ? "" : "}!" } }).newDoc;
      cache.retainPrefix(state.doc, doc, from - 4);
      expect(cache.referenceAt(doc, 7, () => true)?.key).toBe(remove ? undefined : "first");
      expect(cache.referencesThrough(doc, 1200, true, true)[0]?.key).toBe(remove ? undefined : "first");
      expect(cache.cachedThrough(doc, 1100)?.[0]?.key).toBe(remove ? undefined : "first");
      expect(cache.referencesFor(doc)).toEqual(findLatexReferences(doc.toString()));
    }
  });

  it.each(["\\lstinline", "\\mintinline"])("keeps cut-off %s options opaque during argument lookahead", (command) => {
    const prefix = "\\cite{first," + command + "[}\\cite{ghost}";
    const source = prefix + "x".repeat(600) + "]" + (command === "\\mintinline" ? "{tex}" : "") + "|body|,last}";
    const doc = EditorState.create({ doc: source }).doc;
    const cache = new LatexReferenceViewportCache();
    expect(cache.referencesThrough(doc, prefix.length)).toEqual([]);
    expect(cache.referencesThrough(doc, prefix.length + 1, true, true).map(item => item.key)).toEqual(["first"]);
    expect(cache.referencesFor(doc)).toEqual(findLatexReferences(source));
  });

  it("restarts near a late edit without slicing the unchanged multi-megabyte prefix", () => {
    const prefix = "Ordinary prose with \\cite{other}.\n".repeat(45_000);
    const state = EditorState.create({ doc: prefix + "\\cite{before}" });
    const cache = new LatexReferenceViewportCache();
    cache.referencesFor(state.doc);
    const doc = state.update({ changes: { from: prefix.length + 6, to: state.doc.length - 1, insert: "after" } }).newDoc;
    cache.retainPrefix(state.doc, doc, prefix.length);
    const slice = vi.spyOn(doc, "sliceString");
    expect(cache.referenceAt(doc, prefix.length + 7, (reference) => reference.kind === "citation")?.key).toBe("after");
    expect(slice).toHaveBeenCalledOnce();
    expect(slice.mock.calls[0]![0]).toBeGreaterThan(prefix.length - 32_768);
  });

  it("reads a single long citation crossing click lookahead and rejects it if its closing brace is deleted", () => {
    const prefix = "Ordinary prose.\n".repeat(6_000);
    const command = "\\cite{first,\n" + Array.from({ length: 600 }, (_, index) => `  other_${index},\n`).join("") + "last}";
    const state = EditorState.create({ doc: prefix + command });
    const cache = new LatexReferenceViewportCache();
    cache.referencesFor(state.doc);
    const next = state.update({ changes: { from: prefix.length + 6, to: prefix.length + 11, insert: "fresh" } }).state;
    cache.retainPrefix(state.doc, next.doc, prefix.length);
    const position = prefix.length + 7;
    const citation = (reference: ReturnType<typeof findLatexReferences>[number]) => reference.kind === "citation";
    expect(cache.referenceAt(next.doc, position, citation)?.key).toBe("fresh");
    const unclosed = next.update({ changes: { from: next.doc.length - 1, to: next.doc.length } }).newDoc;
    cache.retainPrefix(next.doc, unclosed, next.doc.line(next.doc.lines).from);
    expect(cache.referenceAt(unclosed, position, citation)).toBeNull();
  });

  it.each(["\\begin{broken\n", "\\begin{%" + "x".repeat(6_000) + "\n"])(
    "bounds viewport scans of unfinished environment headers (%#)", (header) => {
      const source = header + "a\n".repeat(5_000) + "\\cite{real}\n".repeat(2_000);
      const { doc } = EditorState.create({ doc: source });
      const cache = new LatexReferenceViewportCache();
      const slice = vi.spyOn(doc, "sliceString");
      expect(cache.referencesThrough(doc, 5_500, true, true)).toEqual([]);
      expect(slice).toHaveBeenCalledExactlyOnceWith(0, 5_500);
      slice.mockRestore();
      expect(cache.referencesFor(doc)).toEqual(findLatexReferences(source));
    }
  );

  it.each(["{% note\nminted}", "{minted% note\n}"])("shares literal header parsing for %s", (header) => {
    const source = "\\begin" + header + "{tex}\n\\cite{fake}\n\\end{minted}\n\\cite{real}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    const expected = findLatexReferences(source);
    expect(expected.map((ref) => ref.key)).toEqual(["real"]);
    for (let end = 1; end <= source.length; end++) cache.referencesThrough(doc, end, true, true);
    expect(cache.referencesFor(doc)).toEqual(expected);
  });

  it.each([false, true])("retains a minted close across long trailing whitespace (already open %s)", (alreadyOpen) => {
    const prefix = "\\begin{minted}{tex}\n" + "code\n".repeat(100);
    const marker = "\\end{minted}" + " ".repeat(150);
    const source = prefix + marker + "\n\\cite{real}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    if (alreadyOpen) cache.referencesThrough(doc, prefix.length);
    cache.referencesThrough(doc, prefix.length + marker.length);
    expect(cache.referencesFor(doc).map((ref) => ref.key)).toEqual(["real"]);
  });

  it("handles dense non-literal commands before a split inline literal on the final line", () => {
    const prefix = "\\label{x}\\left(".repeat(4_000) + "\\mintinline{tex";
    const source = prefix + "}|\\cite{hidden}| \\cite{shown}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    cache.referencesThrough(doc, prefix.length, true, true);
    expect(cache.referencesFor(doc).map((ref) => ref.key)).toEqual(["shown"]);
  });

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

  it("does not take a partial minted code line for the closing marker of a chunk", () => {
    const source = '\\begin{minted}{python}\n' + "code\n".repeat(1_000)
      + '\\end{minted}"\n\\cite{hidden}\n\\end{minted}\n\\cite{visible}';
    const { doc } = EditorState.create({ doc: source });
    const endOfFakeMarker = source.indexOf('"');
    const cache = new LatexReferenceViewportCache();
    cache.referencesThrough(doc, endOfFakeMarker);
    expect(cache.referencesFor(doc).map((reference) => reference.key)).toEqual(["visible"]);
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

  it("does not pin safeOffset or duplicate keys after macro literal names, 4-arg hyperref, or bracketed prose after multicites", () => {
    const source = [
      "\\renewcommand{\\mintinline}{foo}",
      "\\let\\myverb\\verb",
      "\\hyperref{https://example.com}{cat}{name}{text}",
      "\\cites{a}{b} [1]",
      "\\cite[note] plain text",
      ...Array.from({ length: 1_200 }, (_, i) => `Ordinary prose line ${i} with \\cite{ref_${i}}.`)
    ].join("\n");
    const expected = findLatexReferences(source);
    const { doc } = EditorState.create({ doc: source });
    const sliceSpy = vi.spyOn(doc, "sliceString");
    const cache = new LatexReferenceViewportCache();

    let last: readonly ReturnType<typeof findLatexReferences>[number][] = [];
    for (let step = 1; step <= 12; step += 1) {
      const to = Math.floor((source.length * step) / 12);
      last = cache.referencesThrough(doc, to, true, true);
      const keys = last.map((ref) => `${ref.from}:${ref.to}:${ref.key}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
    expect(last).toEqual(expected);

    const totalSliced = sliceSpy.mock.calls.reduce(
      (sum, [from = 0, to = doc.length]) => sum + Math.max(0, to - from),
      0
    );
    expect(totalSliced).toBeLessThan(source.length * 2);
    sliceSpy.mockRestore();
  });

  it("deduplicates visible keys when a pending multicite crosses a viewport chunk boundary", () => {
    const source = `\\cites{first}{second}[see % ${"x".repeat(17_000)}\n]{third}\n\\ref{after}`;
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    const partial = cache.referencesThrough(doc, 16_384, true, true);
    expect(partial.map((ref) => ref.key)).toEqual(["first", "second"]);
    expect(cache.referencesFor(doc)).toEqual(findLatexReferences(source));
  });

  it.each(["{", "["])("shares pending %s stacks across checkpoints without mutating earlier scans", (opening) => {
    const chunk = ("\\cite" + opening + "x\n").repeat(50);
    let state: LatexReferenceScanState = { openLiteralEnvironment: null };
    const nodes = new Set<object>();
    for (let i = 0; i < 80; i++) {
      const result = scanLatexReferencesChunk(chunk, i * chunk.length, state, false);
      expect(result.nextSafeOffset).toBe((i + 1) * chunk.length);
      expect(result.pendingReferenceCommands!.length).toBeLessThanOrEqual(4);
      state = result.state;
      let node = state.pending?.braceWaiters ?? state.pending?.bracketFrames?.buckets;
      while (node && !nodes.has(node)) {
        nodes.add(node);
        node = node.previous;
      }
    }
    expect(nodes.size).toBe(4_000);
    const suffix = opening === "{" ? "}" : "]{key}";
    const finish = () => scanLatexReferencesChunk(suffix, 80 * chunk.length, state, true);
    const result = finish();
    expect(result.references.length + result.completedPendingArguments!.length).toBe(1);
    expect(finish().references).toEqual(result.references);
    expect(finish().completedPendingArguments).toEqual(result.completedPendingArguments);
  });

  it.each(["cites", "crefrange"])("shows both keys of a long %s before its second argument closes", (command) => {
    const source = "\\" + command + "{first}{second\n" + "% a note\n".repeat(200) + "}\n";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    const expected = findLatexReferences(source);
    expect(expected.map((reference) => reference.key)).toEqual(["first", "second"]);
    for (const end of [1_100, 1_400, doc.length]) {
      expect(cache.referencesThrough(doc, end, true, true)).toEqual(expected);
    }
  });

  it("resolves a split key list larger than the JS call argument limit", () => {
    const source = "\\cite{" + "a,".repeat(130_000) + "last}";
    const { doc } = EditorState.create({ doc: source });
    const cache = new LatexReferenceViewportCache();
    cache.referencesThrough(doc, 1_000, true, true);
    const keys = cache.referencesFor(doc);
    expect(keys).toHaveLength(130_001);
    expect(keys.at(-1)?.key).toBe("last");
  });

  it("keeps scrolling O(N) with completeViewport=true when an unclosed citation precedes a large document", () => {
    const source = [
      "\\cite{unfinished",
      ...Array.from({ length: 4_000 }, (_, i) => `Ordinary paragraph ${i} discussing \\cite{key_${i}} and \\ref{sec_${i}}.`)
    ].join("\n");
    const expected = findLatexReferences(source);
    const { doc } = EditorState.create({ doc: source });
    const sliceSpy = vi.spyOn(doc, "sliceString");
    const cache = new LatexReferenceViewportCache();

    let last: readonly ReturnType<typeof findLatexReferences>[number][] = [];
    for (let to = 2_000; to < doc.length; to += 2_000) {
      last = cache.referencesThrough(doc, to, true, true);
    }
    const callsBeforeFinalStep = sliceSpy.mock.calls.length;
    last = cache.referencesThrough(doc, doc.length, true, true);
    expect(last).toEqual(expected);

    const finalStepSliced = sliceSpy.mock.calls.slice(callsBeforeFinalStep).reduce(
      (sum, [from = 0, to = doc.length]) => sum + Math.max(0, to - from),
      0
    );
    expect(finalStepSliced).toBeLessThanOrEqual(16_384);

    const totalSliced = sliceSpy.mock.calls.reduce(
      (sum, [from = 0, to = doc.length]) => sum + Math.max(0, to - from),
      0
    );
    expect(totalSliced).toBeLessThan(source.length * 2);
    sliceSpy.mockRestore();
  });

  it("matches full scanning across arbitrary chunk splits with nested brackets, literals, and multi-arg pending references", () => {
    const cases = [
      "\\cite[{{[}]}}]{first}\n\\cite[{{[}}]{second}\n\\ref{after}",
      "\\cite{a,\n\\begin{verbatim}\n}\n\\end{verbatim}\nb}\n\\cite{c, \\verb|}|, d}",
      "\\cites{first}{second}\n[p. 3]{third}{fourth} prose \\ref{after}",
      "\\hyperref[sec:target]{Title}\n\\cite{outer, \\cite{inner}, tail}\n\\ref{end}"
    ];
    for (const source of cases) {
      const expected = findLatexReferences(source);
      const { doc } = EditorState.create({ doc: source });
      for (const step of [3, 7, 19]) {
        const cache = new LatexReferenceViewportCache();
        for (let to = step; to < doc.length; to += step) {
          cache.referencesThrough(doc, to, true, true);
        }
        expect(cache.referencesFor(doc), `${source} (step ${step})`).toEqual(expected);
      }
    }
  });
});
