import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { describe, expect, it, vi } from "vitest";
import { latexLanguage } from "../src/client/latex";
import { findLatexMathRangeAt, supportsLatexMathHover } from "../src/client/latexMath";
import { findLatexMathRangeInState } from "../src/client/mathHover";

function rangeAt(source: string, text: string) {
  const position = source.indexOf(text);
  if (position < 0) throw new Error(`Missing ${text}`);
  return findLatexMathRangeAt(source, position);
}

describe("LaTeX math hover ranges", () => {
  it("previews inline math across source line breaks but not paragraphs", () => {
    expect(rangeAt("Text $a +\nb$ done", "b$")).toMatchObject({ source: "a +\nb", displayMode: false });
    expect(rangeAt("Text $a\n\nb$ done", "a")).toBeNull();
    expect(rangeAt(String.raw`Text $a\par b$ done`, "a")).toBeNull();
  });

  it.each(["Verbatim", "verbatim*", "tcblisting*", "filecontents", "luacode", "alltt"])("skips math inside %s", (environment) => {
    const source = `\\begin{${environment}}\n$hidden$ % \\end{${environment}}\n$visible$`;
    expect(rangeAt(source, "hidden")).toBeNull();
    expect(rangeAt(source, "visible")).toMatchObject({ source: "visible" });
  });

  it("ignores minted and listings inline math without hiding following formulas", () => {
    const source = String.raw`\mintinline{python}{$hidden$} \lstinline|$alsoHidden$| $visible$`;
    expect(rangeAt(source, "hidden")).toBeNull();
    expect(rangeAt(source, "alsoHidden")).toBeNull();
    expect(rangeAt(source, "visible")).toMatchObject({ source: "visible" });
  });
  it("finds inline and display delimiters without including them in preview source", () => {
    const source = String.raw`Inline $a^2 + b^2$ and \[\frac{1}{2}\].`;
    expect(rangeAt(source, "b^2")).toMatchObject({ source: "a^2 + b^2", displayMode: false });
    expect(rangeAt(source, "frac")).toMatchObject({ source: "\\frac{1}{2}", displayMode: true });
  });

  it("ignores escaped dollars, comments, and verbatim content", () => {
    const source = String.raw`Price \$5 and % $not-math$
\verb|$also-not-math$| but $x + y$.\begin{verbatim}$never$\end{verbatim}`;
    expect(rangeAt(source, "Price")).toBeNull();
    expect(rangeAt(source, "not-math")).toBeNull();
    expect(rangeAt(source, "also-not-math")).toBeNull();
    expect(rangeAt(source, "x + y")).toMatchObject({ source: "x + y", displayMode: false });
    expect(rangeAt(source, "never")).toBeNull();
  });

  it("handles common display environments and removes document-only labels", () => {
    const source = String.raw`\begin{align}
  a &= b \\ \label{eq:example}
  c &= d
\end{align}`;
    const range = rangeAt(source, "c &= d");
    expect(range?.displayMode).toBe(true);
    expect(range?.source).toContain("\\begin{aligned}");
    expect(range?.source).not.toContain("label");
  });

  it("does not turn an unmatched delimiter into a formula extending over later prose", () => {
    const source = "Unfinished $x + y\nLater prose without math.";
    expect(rangeAt(source, "Later prose")).toBeNull();
  });

  it("only enables hover previews in LaTeX source files", () => {
    for (const file of ["main.tex", "style.STY", "article.cls", "appendix.ltx"]) expect(supportsLatexMathHover(file)).toBe(true);
    for (const file of ["references.bib", "notes.txt", "figure.pdf"]) expect(supportsLatexMathHover(file)).toBe(false);
  });

  it("uses the LaTeX syntax tree for hover lookups without flattening the full document", () => {
    const source = `${"Ordinary paragraph with prose.\n".repeat(200)}Inline $a^2 + b^2$ and \\begin{equation}\\alpha + \\beta\\end{equation}\n\\begin{verbatim}$raw$\\end{verbatim}`;
    const state = EditorState.create({ doc: source, extensions: [latexLanguage] });
    expect(ensureSyntaxTree(state, state.doc.length, 300)).not.toBeNull();
    const flatten = vi.spyOn(state.doc, "toString");
    try {
      expect(findLatexMathRangeInState(state, 10)).toBeNull();
      expect(findLatexMathRangeInState(state, source.indexOf("raw"))).toBeNull();
      expect(findLatexMathRangeInState(state, source.indexOf("b^2"))).toMatchObject({
        source: "a^2 + b^2",
        displayMode: false
      });
      expect(findLatexMathRangeInState(state, source.indexOf("\\beta"))).toMatchObject({
        source: "\\alpha + \\beta",
        displayMode: true
      });
      expect(flatten).not.toHaveBeenCalled();
    } finally {
      flatten.mockRestore();
    }
  });

  it("ignores repeated unclosed math openers without losing later closed formulas", () => {
    const source = `${"\\( x ".repeat(400)}\n${"\\begin{equation} y ".repeat(200)}\nClosed $z + 1$.`;
    expect(findLatexMathRangeAt(source, source.indexOf("z + 1"))).toMatchObject({
      source: "z + 1",
      displayMode: false
    });
  });

  it("handles repeated unclosed math environments followed by a closing delimiter and inline math", () => {
    const source = `${"\\begin{equation} x\n".repeat(1_000)}\\end{equation}\n\n$z$`;
    const zPos = source.lastIndexOf("z");
    expect(findLatexMathRangeAt(source, zPos)).toMatchObject({ source: "z", displayMode: false });

    const state = EditorState.create({ doc: source, extensions: [latexLanguage] });
    expect(ensureSyntaxTree(state, state.doc.length, 500)).not.toBeNull();
    expect(findLatexMathRangeInState(state, zPos)).toMatchObject({ source: "z", displayMode: false });

    const nested = "\\begin{equation} a\n\\begin{equation} b \\end{equation}\n\\begin{equation} c \\end{equation}\n$z$";
    expect(findLatexMathRangeAt(nested, nested.indexOf(" b ") + 1)?.source.trim()).toBe("b");
    expect(findLatexMathRangeAt(nested, nested.indexOf(" c ") + 1)?.source.trim()).toBe("c");
    expect(findLatexMathRangeAt(nested, nested.lastIndexOf("z"))).toMatchObject({ source: "z", displayMode: false });

    const verbatimInside = "\\begin{equation} a\n\\begin{verbatim}\n\\end{equation}\n\\end{verbatim}\nb \\end{equation}";
    expect(findLatexMathRangeAt(verbatimInside, verbatimInside.indexOf("b "))?.source).toContain("b ");
  });
});
