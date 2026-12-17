import { describe, expect, it } from "vitest";
import { joinLatexParagraphs } from "../src/client/latexParagraphs";
import { formatTexSource } from "../src/client/latexFormatterWorkerCore";

describe("LaTeX paragraph formatting", () => {
  it("joins prose after formatting and allows opting out", () => {
    const source = "\\begin{document}\nFirst line\nsecond line.\n\n中文，\n下一行。\n\\end{document}\n";
    const expected = "\\begin{document}\nFirst line second line.\n\n中文，下一行。\n\\end{document}\n";
    expect(formatTexSource(source, "wrap = false", "").output).toBe(expected);
    expect(formatTexSource(source, "wrap = false").output).toBe(source);
    expect(formatTexSource(expected, "wrap = false", "").output).toBe(expected);
  });

  it("keeps indentation, CRLF, inline commands, escaped percent signs and inline math", () => {
    const source = "  At 90\\%\r\n  accuracy $x$,\r\n  see also\r\n  \\cite{paper}.\r\n\r\n  𠀀\r\n  中文\r\n";
    expect(joinLatexParagraphs(source)).toBe("  At 90\\% accuracy $x$, see also \\cite{paper}.\r\n\r\n  𠀀中文\r\n");
  });

  it.each([
    "% comment", "text % comment", "line\\\\", "line\\newline", "\\par", "\\section{Heading}", "\\item Next",
    "\\[\na\nb\n\\]", "$$a+b$$", "\\newcommand{\\demo}{\none\ntwo\n}", "\\verb|%$|",
    "\\begin{verbatim}\nalpha\nbeta\n\\end{verbatim}", "\\begin{tabular}{l}\nalpha\nbeta\n\\end{tabular}",
    "\\begin{align}\na\nb\n\\end{align}", "% tex-fmt: off\nalpha\nbeta\n% tex-fmt: on"
  ])("keeps structural boundaries around %s", (block) => {
    const source = "Before\n" + block + "\nAfter\n";
    expect(joinLatexParagraphs(source)).toBe(source);
  });

  it("uses the unselected prefix for context without returning it", () => {
    for (const prefix of ["\\begin{minted}{js}\n", "\\begin{equation}\n", "\\[\n", "\\newcommand{\\foo}{\n"]) {
      expect(joinLatexParagraphs("one\ntwo", prefix)).toBe("one\ntwo");
    }
    expect(joinLatexParagraphs("one\ntwo", "\\begin{document}\nSome ")).toBe("one two");
    expect(joinLatexParagraphs("one\ntwo", "% comment ")).toBe("one\ntwo");
  });
});
