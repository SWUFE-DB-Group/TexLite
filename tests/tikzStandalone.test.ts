import { describe, expect, it } from "vitest";
import { hasLatexDocumentClass } from "../src/shared/latexRoot";
import { isStandaloneTikz } from "../src/shared/tikzStandalone";

describe("standalone TikZ detection", () => {
  it("accepts a standalone document with the tikz option or a visible picture", () => {
    expect(isStandaloneTikz("\\documentclass[tikz,border=4pt]{standalone}\n\\begin{document}\\end{document}")).toBe(true);
    expect(isStandaloneTikz("\\documentclass[border=4pt]{standalone}\n\\begin{document}\n\\begin{tikzpicture}\\end{tikzpicture}\n\\end{document}")).toBe(true);
  });

  it("rejects main documents, standalone without TikZ, and commented-out declarations", () => {
    expect(isStandaloneTikz("\\documentclass{article}\n\\begin{tikzpicture}\\end{tikzpicture}")).toBe(false);
    expect(isStandaloneTikz("\\documentclass{standalone}\n\\begin{document}Text\\end{document}")).toBe(false);
    expect(isStandaloneTikz("% \\documentclass[tikz]{standalone}\n\\documentclass{article}")).toBe(false);
    expect(isStandaloneTikz("\\documentclass{standalone}\n% \\begin{tikzpicture}\n")).toBe(false);
    expect(isStandaloneTikz("\\\\documentclass[tikz]{standalone}")).toBe(false);
    expect(isStandaloneTikz("\\documentclass{standalone}\n\\\\begin{tikzpicture}\n")).toBe(false);
  });

  it("handles long masked comments and repeated unclosed documentclass options linearly", () => {
    const bigComment = `% ${"x".repeat(100_000)}\n`;
    const repeatedUnclosed = `${"\\documentclass[".repeat(4_000)}]${" ".repeat(20_000)}{${" ".repeat(20_000)}article} standalone`;
    const started = performance.now();
    expect(hasLatexDocumentClass(`\\documentclass${bigComment}x`)).toBe(false);
    expect(hasLatexDocumentClass(`\\documentclass${bigComment}{article}`)).toBe(true);
    expect(isStandaloneTikz(`\\documentclass${bigComment}standalone`)).toBe(false);
    expect(isStandaloneTikz(`\\documentclass[tikz]${bigComment}{standalone}`)).toBe(true);
    expect(isStandaloneTikz(repeatedUnclosed)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("handles interleaved declarations sharing the same closing option bracket", () => {
    const mixed = "\\documentclass[\\documentclass{a}".repeat(4000) + "]{" + " ".repeat(50_000) + "other} standalone";
    expect(isStandaloneTikz(mixed)).toBe(false);
    expect(isStandaloneTikz(mixed + "\\documentclass[tikz]{standalone}")).toBe(true);
  });
});
