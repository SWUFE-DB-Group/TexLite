import { describe, expect, it, vi } from "vitest";
import { EditorState, Text, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { latexAutoPair, latexAutoPairAtCursor, latexAutoPairInput, latexSkippedBracePair } from "../src/client/latexAutoPairs";
import { latexEnvironmentBeginStart } from "../src/client/latexFolding";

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
});
