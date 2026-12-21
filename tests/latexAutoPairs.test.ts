import { describe, expect, it, vi } from "vitest";
import { EditorState, Text, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { closeBrackets } from "@codemirror/autocomplete";
import { latexAutoPair, latexAutoPairAtCursor, latexAutoPairInput, latexSkippedBracePair } from "../src/client/latexAutoPairs";
import { findReusableLatexEnvironmentEnd, latexEnvironmentBeginStart } from "../src/client/latexFolding";
import { latexLanguage } from "../src/client/latexLanguage";
import { indexedLatexOpaqueAt, latexPairLiteralIndex } from "../src/client/latexPairLiteralIndex";
import { latexContextAt } from "../src/client/latex/context";
import { latexOpaqueContextAt } from "../src/shared/latexLiterals";

describe("LaTeX auto pairs", () => {
  it("does not flatten the document for ordinary input or skipped non-candidate braces", () => {
    const source = "Research prose.\n".repeat(20_000) + "Text }";
    const state = EditorState.create({ doc: source, selection: { anchor: source.length - 1 }, extensions: [latexSkippedBracePair] });
    const flatten = vi.spyOn(state.doc, "toString");
    const view = { state, composing: false } as unknown as EditorView;
    const insert = vi.fn();
    expect(latexAutoPairInput(view, source.length, source.length, "x", insert)).toBe(false);
    expect(latexAutoPairInput(view, 0, source.length, "\\begin{figure}", insert)).toBe(false);
    state.update({ selection: { anchor: source.length }, userEvent: "input" });
    expect(flatten).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    flatten.mockRestore();
  });

  it("checks literal context without flattening the document for real pairing candidates", () => {
    const source = "\\begin{verbatim}\n" + "Raw.\n".repeat(200) + "\\begin{figure";
    const state = EditorState.create({ doc: source });
    const flatten = vi.spyOn(state.doc, "toString");
    const insert = vi.fn();
    const view = { state, composing: false } as unknown as EditorView;
    expect(latexAutoPairInput(view, source.length, source.length, "}", insert)).toBe(false);
    expect(flatten).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    flatten.mockRestore();
  });

  it("emits one transaction and undoes input plus auto pair together", () => {
    const source = String.raw`\left`;
    let state = EditorState.create({ doc: source, selection: { anchor: source.length }, extensions: [history()] });
    const updates: Transaction[] = [];
    const view = {
      get state() { return state; },
      composing: false,
      dispatch(transaction: Transaction) { updates.push(transaction); state = transaction.state; }
    } as unknown as EditorView;
    expect(latexAutoPairInput(view, source.length, source.length, "(", () => state.update({
      changes: { from: source.length, insert: "(" }, selection: { anchor: source.length + 1 }, userEvent: "input.type"
    }))).toBe(true);
    expect(updates).toHaveLength(1);
    expect(state.doc.toString()).toBe(String.raw`\left(\right)`);
    expect(state.selection.main.head).toBe(source.length + 1);
    expect(undo(view)).toBe(true);
    expect(state.doc.toString()).toBe(source);
  });

  it("pairs skipped environment braces in the original transaction", () => {
    const source = String.raw`\begin{itemize}`;
    const state = EditorState.create({ doc: source, selection: { anchor: source.length - 1 }, extensions: [latexSkippedBracePair] });
    const transaction = state.update({ selection: { anchor: source.length }, userEvent: "input" });
    expect(transaction.newDoc.toString()).toBe(source + "\n  \n\\end{itemize}");
    expect(transaction.newSelection.main.head).toBe(source.length + 3);
  });

  it("pairs when closeBrackets steps over the brace by replacing it with itself", () => {
    const source = String.raw`\begin{itemize}`;
    const state = EditorState.create({ doc: source, selection: { anchor: source.length - 1 }, extensions: [latexSkippedBracePair] });
    const transaction = state.update({ changes: { from: source.length - 1, to: source.length, insert: "}" }, selection: { anchor: source.length }, userEvent: "input.type" });
    expect(transaction.newDoc.toString()).toBe(source + "\n  \n\\end{itemize}");
  });

  it("leaves the cursor on the begin line of an environment that takes arguments", () => {
    expect(latexAutoPairAtCursor("\\begin{tabular}", "\\begin{tabular}".length)).toEqual({ insert: "\n\t\n\\end{tabular}", cursorOffset: 0, kind: "environment" });
  });

  it("does not guess a closing delimiter for an invisible left delimiter", () => {
    const source = String.raw`\left`;
    expect(latexAutoPair(source, source.length, source.length, ".")).toBeNull();
  });
  it("closes an environment after the closing brace is typed", () => {
    const source = "\\begin{itemize";
    const pair = latexAutoPair(source, source.length, source.length, "}");
    expect(pair).toEqual({ insert: "\n\t\n\\end{itemize}", cursorOffset: 2, kind: "environment" });
  });

  it("keeps the existing indentation for the body and closing command", () => {
    const source = "  \\begin{center";
    const pair = latexAutoPair(source, source.length, source.length, "}");
    expect(pair).toEqual({ insert: "\n  \t\n  \\end{center}", cursorOffset: 4, kind: "environment" });
  });

  it("does not duplicate an immediately following closing environment", () => {
    const source = "\\begin{document\n\\end{document}";
    const from = "\\begin{document".length;
    expect(latexAutoPair(source, from, from, "}")).toBeNull();
  });

  it("ignores escaped left commands but pairs one following a line break", () => {
    for (const count of [2, 3, 4]) {
      const source = "\\".repeat(count) + "left";
      const expected = count === 3 ? "\\right)" : undefined;
      expect(latexAutoPair(source, source.length, source.length, "(")?.insert).toBe(expected);
      expect(latexAutoPairAtCursor(source + "(", source.length + 1)?.insert).toBe(expected);
      expect(latexAutoPairAtCursor(source + "( ", source.length + 2)).toBeNull();
    }
  });

  it("keeps an outer end even with an unclosed unrelated environment", () => {
    const prefix = "\\begin{itemize}\n\\begin{figure}\n  \\begin{itemize";
    const source = prefix + "\n\\end{itemize}";
    expect(latexAutoPair(source, prefix.length, prefix.length, "}")?.insert).toContain("\\end{itemize}");
  });

  it("does not reuse an outer closing environment for a nested completion", () => {
    const source = "\\begin{itemize}\n  \\begin{itemize\n\\end{itemize}";
    const from = source.indexOf("\n  \\begin{itemize") + "\n  \\begin{itemize".length;
    expect(latexAutoPair(source, from, from, "}")).toEqual({
      insert: "\n  \t\n  \\end{itemize}", cursorOffset: 4, kind: "environment"
    });
  });

  it("recognizes an existing matching close beyond the next line", () => {
    const source = "\\begin{figure\n  body\n\\end{figure}";
    const from = "\\begin{figure".length;
    expect(latexAutoPair(source, from, from, "}")).toBeNull();
    const skippedBraceSource = "\\begin{figure}\n  body\n\\end{figure}";
    expect(latexAutoPairAtCursor(skippedBraceSource, "\\begin{figure}".length)).toBeNull();
  });

  it("does not pair inside opaque source, but resumes after a completed inline literal", () => {
    const literal = "\\begin{lstlisting}\n\\begin{itemize";
    expect(latexAutoPair(literal, literal.length, literal.length, "}")).toBeNull();
    const afterInlineLiteral = String.raw`\verb|%|
\begin{itemize`;
    expect(latexAutoPair(afterInlineLiteral, afterInlineLiteral.length, afterInlineLiteral.length, "}"))
      .toMatchObject({ kind: "environment" });
  });

  it("can complete an environment after a close-bracket handler moves over its brace", () => {
    const source = "\\begin{itemize}";
    expect(latexAutoPairAtCursor(source, source.length)).toEqual({
      insert: "\n\t\n\\end{itemize}",
      cursorOffset: 2,
      kind: "environment"
    });
  });

  it("pairs scalable delimiters without affecting ordinary text", () => {
    const source = "\\left";
    expect(latexAutoPair(source, source.length, source.length, "(")).toEqual({
      insert: "\\right)",
      cursorOffset: 0,
      kind: "delimiter"
    });
    const text = "text \\begin{itemize";
    expect(latexAutoPair(text, text.length, text.length, "}")).toBeNull();
  });

  it("does not react to replacements", () => {
    const source = "\\begin{itemize";
    expect(latexAutoPair(source, 0, source.length, "}")).toBeNull();
  });

  it("does not insert duplicate environment or delimiter closers on trailing space or tab", () => {
    for (const key of [" ", "\t"]) {
      const tabular = "\\begin{tabular}\n\t\n\\end{tabular}";
      const cursor = "\\begin{tabular}".length;
      expect(latexAutoPair(tabular, cursor, cursor, key)).toBeNull();
      expect(latexAutoPair("\\begin{figure}", "\\begin{figure}".length, "\\begin{figure}".length, key)).toBeNull();
      expect(latexAutoPair("\\left(", "\\left(".length, "\\left(".length, key)).toBeNull();
    }
    const spaced = Text.of(["\\begin{tabular}   ", "\t", "\\end{tabular}"]);
    expect(latexEnvironmentBeginStart(spaced, "\\begin{tabular}   ".length)).toBe(0);
    expect(latexEnvironmentBeginStart(spaced, spaced.line(2).to)).toBeNull();
  });

  it("auto-pairs literal environments at top level and under closeBrackets(), but not inside an enclosing literal block", () => {
    expect(latexAutoPair("\\begin{verbatim", 15, 15, "}")).toEqual({
      insert: "\n\t\n\\end{verbatim}", cursorOffset: 2, kind: "environment"
    });
    expect(latexAutoPairAtCursor("  \\begin{minted}", 16)).toEqual({
      insert: "\n  \t\n  \\end{minted}", cursorOffset: 4, kind: "environment"
    });
    expect(latexAutoPair("\\begin{verbatim}\n\\begin{verbatim", 32, 32, "}")).toBeNull();

    const state = EditorState.create({
      doc: "\\begin{verbatim}",
      selection: { anchor: 15 },
      extensions: [latexLanguage, latexPairLiteralIndex, latexSkippedBracePair, closeBrackets()]
    });
    const stepped = state.update({ changes: { from: 15, to: 16, insert: "}" }, selection: { anchor: 16 }, userEvent: "input.type" });
    expect(stepped.state.doc.toString()).toBe("\\begin{verbatim}\n  \n\\end{verbatim}");
  });

  it("reuses the inner end in balanced nested same-name environments without inserting a duplicate, while still closing new nested begins", () => {
    const balancedNested = "\\begin{itemize}\n  \\item outer\n  \\begin{itemize\n    \\item inner\n  \\end{itemize}\n\\end{itemize}";
    const innerPos = balancedNested.indexOf("\\begin{itemize\n") + "\\begin{itemize".length;
    expect(latexAutoPair(balancedNested, innerPos, innerPos, "}")).toBeNull();

    const needsInnerEnd = "\\begin{itemize}\n  \\item outer\n  \\begin{itemize\n\\end{itemize}";
    const missingPos = needsInnerEnd.indexOf("\\begin{itemize\n") + "\\begin{itemize".length;
    expect(latexAutoPair(needsInnerEnd, missingPos, missingPos, "}")).toEqual({
      insert: "\n  \t\n  \\end{itemize}", cursorOffset: 4, kind: "environment"
    });
  });
});
describe("large-document literal fallback", () => {
  it("coalesces lookbehind for dense edits and skips commented-out markers on a single long line", () => {
    const line = "  Irregular text.\n";
    const state = EditorState.create({ doc: line.repeat(12_000), extensions: [latexPairLiteralIndex] });
    const edit = state.update({ changes: Array.from({ length: 12_000 }, (_, index) => ({
      from: index * line.length, to: index * line.length + 2
    })) });
    const slices = vi.spyOn(edit.newDoc, "sliceString");
    expect(indexedLatexOpaqueAt(edit.state, edit.newDoc.length)).toBe(false);
    expect(slices.mock.calls.length).toBeLessThan(8);

    const commented = EditorState.create({ doc: "% " + "\\begin{minted}".repeat(10_000) + "\nAvailable",
      extensions: [latexPairLiteralIndex] });
    expect(commented.field(latexPairLiteralIndex).size).toBe(0);
    expect(indexedLatexOpaqueAt(commented, commented.doc.length)).toBe(false);
  });

  it("keeps quoted minted end markers opaque in the index and the real language", () => {
    const source = '\\begin{minted}{python}\nx = "\\end{minted}"\n    inside\n\\end{minted}\noutside';
    const state = EditorState.create({ doc: source, extensions: [latexLanguage, latexPairLiteralIndex] });
    const inside = source.indexOf("inside") + 2;
    expect(indexedLatexOpaqueAt(state, inside)).toBe(true);
    expect(latexContextAt(state, inside).region).toBe("literal");
    expect(indexedLatexOpaqueAt(state, source.length)).toBe(false);
  });
  it("pairs immediately near the end of an unparsed document using the marker index", () => {
    const source = "Ordinary prose.\n".repeat(50_000) + "\\left";
    let state = EditorState.create({ doc: source, selection: { anchor: source.length }, extensions: [latexLanguage, latexPairLiteralIndex] });
    const view = { get state() { return state; }, composing: false, dispatch(tr: Transaction) { state = tr.state; } } as unknown as EditorView;
    expect(latexAutoPairInput(view, source.length, source.length, "(", () => state.update({
      changes: { from: source.length, insert: "(" }, selection: { anchor: source.length + 1 }, userEvent: "input.type"
    }))).toBe(true);
    expect(state.sliceDoc(state.doc.line(state.doc.lines).from)).toBe(String.raw`\left(\right)`);
  });

  it("tracks literal boundaries after insertions, including a marker split over multiple lines", () => {
    const prefix = "% \\begin{minted}\n\\verb|\\begin{verbatim}|\n";
    const source = prefix + "Ordinary prose.\n".repeat(50_000) + "\\left";
    let state = EditorState.create({ doc: source, extensions: [latexPairLiteralIndex] });
    expect(indexedLatexOpaqueAt(state, state.doc.length)).toBe(false);
    state = state.update({ changes: { from: prefix.length, insert: "\\begin% comment }\n{verbatim}\n" } }).state;
    expect(indexedLatexOpaqueAt(state, state.doc.length)).toBe(true);
    const from = state.doc.line(state.doc.lines).from;
    state = state.update({ changes: { from, insert: "\\end{verbatim}\n" } }).state;
    expect(indexedLatexOpaqueAt(state, state.doc.length)).toBe(false);
  });

  it("resumes real comment and inline parsing only after the raw close actually used", () => {
    for (const line of [
      "\\verb| \\end{verbatim} % | \\begin{verbatim}",
      "\\verb| \\end{verbatim} \\verb| \\begin{verbatim}|"
    ]) {
      const header = "\\begin{verbatim}\n";
      const state = EditorState.create({ doc: header + line + "\nnormal", extensions: [latexPairLiteralIndex] });
      expect(indexedLatexOpaqueAt(state, state.doc.length)).toBe(false);
      const withoutHeader = state.update({ changes: { from: 0, to: header.length } }).state;
      expect(indexedLatexOpaqueAt(withoutHeader, withoutHeader.doc.length)).toBe(true);
      const restored = withoutHeader.update({ changes: { from: 0, insert: header } }).state;
      expect(indexedLatexOpaqueAt(restored, restored.doc.length)).toBe(false);
    }
  });

  it("keeps a single indexed line for thousands of repeated raw closes across edits", () => {
    const line = "% " + "\\end{verbatim} ".repeat(4_000);
    const state = EditorState.create({ doc: line + "\nnormal", extensions: [latexPairLiteralIndex] });
    expect(state.field(latexPairLiteralIndex).size).toBe(1);
    const edited = state.update({ changes: { from: line.length, insert: " \\begin{verbatim}" } }).state;
    expect(indexedLatexOpaqueAt(edited, edited.doc.length)).toBe(false);
    const opened = edited.update({ changes: { from: 0, insert: "\\begin{verbatim}\n" } }).state;
    expect(indexedLatexOpaqueAt(opened, opened.doc.length)).toBe(true);
  });

  it("tracks literal openers after an inline closer preceded by %, \\verb, or another literal \\begin without false positives outside literal blocks", () => {
    for (const line of [
      "% \\end{verbatim} \\begin{verbatim}",
      "\\begin{lstlisting} \\end{verbatim} \\begin{verbatim}",
      "\\verb| \\end{verbatim} \\begin{verbatim}",
      "% \\end{lstlisting} \\end{verbatim} \\begin{verbatim}"
    ]) {
      const opened = `\\begin{verbatim}\n${line}\ninside second verbatim\n`;
      const state = EditorState.create({ doc: opened, extensions: [latexPairLiteralIndex] });
      expect(indexedLatexOpaqueAt(state, opened.indexOf("inside") + 2), line).toBe(true);
    }

    const commentedOnly = "% \\end{verbatim} \\begin{verbatim}\noutside normal prose\n";
    const commentedState = EditorState.create({ doc: commentedOnly, extensions: [latexPairLiteralIndex] });
    expect(indexedLatexOpaqueAt(commentedState, commentedOnly.indexOf("outside") + 2)).toBe(false);

    const nextLineComment = "\\begin{verbatim}\n\\end{verbatim}\n% \\end{verbatim} \\begin{verbatim}\noutside normal prose\n";
    const nextLineState = EditorState.create({ doc: nextLineComment, extensions: [latexPairLiteralIndex] });
    expect(indexedLatexOpaqueAt(nextLineState, nextLineComment.indexOf("outside") + 2)).toBe(false);

    const sameLineComment = "\\begin{verbatim}\nbody\n\\end{verbatim} % \\end{verbatim} \\begin{verbatim}\noutside normal prose\n";
    const sameLineState = EditorState.create({ doc: sameLineComment, extensions: [latexPairLiteralIndex] });
    expect(indexedLatexOpaqueAt(sameLineState, sameLineComment.indexOf("outside") + 2)).toBe(false);
  });

  it("ignores fake closing markers inside multiline literal environment headers", () => {
    const samples = [
      "\\begin%\n% \\end{verbatim}\n{verbatim}\n\\left",
      "\\begin%\n% \\end{verbatim} \\begin{verbatim}\n{verbatim}\n\\left",
      "\\begin%\n% \\end{verbatim}\n{verbatim} \\end{verbatim}\n\\left",
      "\\begin{verbatim%\n% \\end{verbatim}\n}\n\\left",
      "\\begin% \\end{verbatim}\n{verbatim}\n\\left\n\\end{verbatim}\noutside"
    ];
    for (const source of samples) {
      const state = EditorState.create({ doc: source, extensions: [latexPairLiteralIndex] });
      for (let pos = 0; pos <= source.length; pos += 1) {
        expect(indexedLatexOpaqueAt(state, pos), `${JSON.stringify(source)} @ ${pos}`)
          .toBe(Boolean(latexOpaqueContextAt(source, pos)));
      }
    }
  });

  it("avoids slicing lookahead windows for single-line environments while preserving multiline begin/end matching", () => {
    const repeated = "\\begin{equation}\nx\n\\end{equation}\n".repeat(1_000);
    const source = `${repeated}\\begin{itemize}\nbody\n\\end{itemize}\n`;
    const doc = Text.of(source.split("\n"));
    const sliceSpy = vi.spyOn(doc, "sliceString");
    const beginStart = source.indexOf("\\begin{itemize}");
    const afterBegin = beginStart + "\\begin{itemize}".length;
    const reusable = findReusableLatexEnvironmentEnd(doc, beginStart, afterBegin, "itemize");
    expect(reusable).toEqual({
      from: source.lastIndexOf("\\end{itemize}"),
      to: source.lastIndexOf("\\end{itemize}") + "\\end{itemize}".length
    });
    expect(sliceSpy).not.toHaveBeenCalled();
    sliceSpy.mockRestore();

    const multiline = "\\begin%\n{figure}\nbody\n\\end%\n{\n  figure%\n}\n";
    const multiDoc = Text.of(multiline.split("\n"));
    const multiAfter = multiline.indexOf("{figure}") + "{figure}".length;
    expect(findReusableLatexEnvironmentEnd(multiDoc, 0, multiAfter, "figure")).toEqual({
      from: multiline.indexOf("\\end%"),
      to: multiline.lastIndexOf("}") + 1
    });
  });
});
