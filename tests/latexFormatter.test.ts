import { describe, expect, it, vi } from "vitest";
import { isFormattableLatexFile, reindentLatexSelection, reloadTexFmt, preloadTexFmt } from "../src/client/latexFormatter";
import { formatTexSource, LatexFormatterWorkerError } from "../src/client/latexFormatterWorkerCore";
import { calculateLatexTextEdits } from "../src/client/formatterTextEdits";

describe("LaTeX formatting", () => {
  it("recognizes LaTeX source files", () => {
    expect(isFormattableLatexFile("main.tex")).toBe(true);
    expect(isFormattableLatexFile("styles/paper.STY")).toBe(true);
    expect(isFormattableLatexFile("paper.cls")).toBe(true);
    expect(isFormattableLatexFile("references.bib")).toBe(true);
  });

  it("creates minimal edits at the selected source offset", async () => {
    expect(calculateLatexTextEdits("Hello   world", "Hello world", 20)).toEqual([
      { from: 26, to: 28, replacement: "" }
    ]);
  });

  it("preserves every anchored line through large indentation and wrapping changes", () => {
    const before = "  anchored 😀 text\r\n".repeat(12_000);
    const after = "\tanchored 😀\ntext\n".repeat(12_000);
    const edits = calculateLatexTextEdits(before, after);
    let cursor = 0;
    const result: string[] = [];
    for (const edit of edits) {
      result.push(before.slice(cursor, edit.from), edit.replacement);
      cursor = edit.to;
    }
    expect(edits.every(edit => !/\S/.test(before.slice(edit.from, edit.to)))).toBe(true);
    expect(result.join("") + before.slice(cursor)).toBe(after);
  });

  it("uses efficiency cleanup to combine edits separated by a trivial equality", () => {
    expect(calculateLatexTextEdits("abXcd", "xyXzw")).toEqual([
      { from: 0, to: 5, replacement: "xyXzw" }
    ]);
  });

  it("replaces whole emoji at UTF-16 editor offsets", () => {
    expect(calculateLatexTextEdits("前 😀 后", "前 😁 后", 20)).toEqual([
      { from: 22, to: 24, replacement: "😁" }
    ]);
  });

  it("keeps unchanged Unicode text and whole-character edit boundaries after efficiency cleanup", () => {
    const source = "😁𠀁😁";
    const formatted = "😀𠀁a𠀀";
    const prefix = "outside 😀\n";
    const suffix = "\nuntouched";
    const edits = calculateLatexTextEdits(source, formatted, prefix.length);
    expect(edits).toEqual([
      { from: prefix.length, to: prefix.length + 2, replacement: "😀" },
      { from: prefix.length + 4, to: prefix.length + 6, replacement: "a𠀀" }
    ]);
    let result = prefix + source + suffix;
    for (const edit of [...edits].reverse()) {
      result = result.slice(0, edit.from) + edit.replacement + result.slice(edit.to);
      expect(() => encodeURIComponent(result)).not.toThrow();
    }
    expect(result).toBe(prefix + formatted + suffix);
  });

  it.each([
    ["\\section{标题}  😀\nText   here\n", "\\section{标题} 😀\nText here\n"],
    ["first\r\n  second\r\n", "first\nsecond\n"],
    ["", "\\label{new}\n"], ["removed", ""],
    ["中文 𠀀 unchanged", "中文 𠀁 rewritten"]
  ])("reconstructs the formatted selection with its surrounding text intact: %j", (source, formatted) => {
    const prefix = "outside 😀\n";
    const suffix = "\nuntouched";
    const edits = calculateLatexTextEdits(source, formatted, prefix.length);
    let result = prefix + source + suffix;
    for (const edit of [...edits].reverse()) {
      result = result.slice(0, edit.from) + edit.replacement + result.slice(edit.to);
    }
    expect(result).toBe(prefix + formatted + suffix);
  });

  it("formats LaTeX with the bundled tex-fmt worker engine", () => {
    expect(formatTexSource("\\documentclass{article}\n\\begin{document}\n  text\n\\end{document}\n", "")).toEqual({
      output: "\\documentclass{article}\n\\begin{document}\ntext\n\\end{document}\n",
      logs: ""
    });
  });

  it.each([undefined, ""])("preserves complete literal blocks in worker output (paragraph prefix %j)", (prefix) => {
    const verbatim = "\\begin{verbatim}\n\ta  \n\\end{verbatim}";
    const minted = "\\begin{minted}{python}\n\tdef foo():  \n\t\treturn True  \n\\end{minted}";
    const source = "\\begin{document}\n  Before.\n" + verbatim + "\n" + minted + "\n  After.\n\\end{document}\n";
    const { output } = formatTexSource(source, "", prefix);
    expect(output).toContain(verbatim);
    expect(output).toContain(minted);
    expect(output).toContain("\nBefore.\n");
    expect(output).toContain("\nAfter.\n");
  });

  it.each([undefined, ""])("preserves comment-separated headers and minted lines after a false terminator (%j)", (prefix) => {
    const verbatim = "\\begin% note\n{verbatim}\n\tunaltered  \n\\end{verbatim}";
    const minted = '\\begin{minted}{python}\nx = "\\end{minted}"\n\t y = 1  \n\\end{minted}';
    const source = "\\begin{document}\n  Before.\n" + verbatim + "\n" + minted + "\n  After.\n\\end{document}\n";
    const { output } = formatTexSource(source, "", prefix);
    expect(output).toContain(verbatim);
    expect(output).toContain(minted);
    expect(output).toContain("\nBefore.\n");
    expect(output).toContain("\nAfter.\n");
  });

  it("passes editor TOML options to tex-fmt", () => {
    expect(() => formatTexSource("\\section{Title}\n", "not valid =")).toThrow(LatexFormatterWorkerError);
    try {
      formatTexSource("\\section{Title}\n", "not valid =");
    } catch (error) {
      expect(error).toMatchObject({ kind: "format" });
      expect((error as Error).message).toContain("TOML");
    }
  });

  it("retains tex-fmt diagnostic logs for incomplete source", () => {
    const result = formatTexSource("\\begin{document}\n{x\n", "");
    expect(result.output).toBe("\\begin{document}\n{x\n");
    expect(result.logs).toContain("Indent does not return to zero");
  });

  it.each(["verbatim", "minted", "lstlisting"])("preserves %s blocks and CRLF blank lines", (env) => {
    const block = "  \\begin{" + env + "}" + (env === "minted" ? "{python}" : "")
      + "\r\n\tx  \r\n\r\n    y\r\n  \\end{" + env + "}";
    const source = "  Before\r\n\r\n" + block + "\r\n  After\r\n";
    const formatted = formatTexSource(source, "").output;
    expect(reindentLatexSelection(source, formatted)).toBe(source);
    expect(reindentLatexSelection(source, formatted.replace(/\n/g, "\r\n"))).toBe(source);
    expect(reindentLatexSelection("\tx  \n", "x\n", "\\begin{" + env + "}\n")).toBe("\tx  \n");
  });

  it("ignores late events from a terminated formatter during reload", async () => {
    class FakeWorker {
      static workers: FakeWorker[] = [];
      constructor() { FakeWorker.workers.push(this); }
      terminate = vi.fn();
      postMessage = vi.fn();
      onmessage!: (event: { data: unknown }) => void;
      onerror!: () => void;
      onmessageerror!: () => void;
    }
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", globalThis);
    try {
      const first = expect(preloadTexFmt()).rejects.toMatchObject({ kind: "load" });
      const retry = reloadTexFmt();
      await first;
      const [old, current] = FakeWorker.workers;
      old.onmessage({ data: { type: "ready" } });
      old.onerror();
      old.onmessageerror();
      expect(current.terminate).not.toHaveBeenCalled();
      expect(current.postMessage).not.toHaveBeenCalled();
      const concurrent = preloadTexFmt();
      current.onmessage({ data: { type: "ready" } });
      const { id } = current.postMessage.mock.calls[0][0];
      old.onmessage({ data: { id, ok: false, kind: "load" } });
      current.onmessage({ data: { id, ok: true, result: true } });
      expect(current.postMessage).toHaveBeenCalledTimes(1);
      await Promise.all([retry, concurrent]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reindents formatted selection output", () => {
    expect(reindentLatexSelection("    \\section{Title}\n", "\\section{Title}\n")).toBe("    \\section{Title}\n");
  });
});
