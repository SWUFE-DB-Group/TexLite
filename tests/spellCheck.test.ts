import { spawnSync } from "node:child_process";
import { access, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HarperLintSupersededError as ServerHarperLintSupersededError,
  HarperService,
  HarperUnavailableError,
  parseHarperCliOutput
} from "../src/server/harper";
import { ignoredLatexRanges, maskLatexSource } from "../src/shared/latexSpellMask";
import { HarperLintSupersededError, lintLatex, mapLatexLints, type RawHarperLint } from "../src/client/spellCheck";
import { supportsChktexChecks, supportsWritingChecks } from "../src/shared/writingChecks";

function scalarOffset(source: string, text: string): { start: number; end: number } {
  const index = source.indexOf(text);
  if (index < 0) throw new Error(`Missing ${text} in test source.`);
  const start = [...source.slice(0, index)].length;
  return { start, end: start + [...text].length };
}

function rawLint(source: string, text: string, kind = "Spelling", suggestions: string[] = []): RawHarperLint {
  const { start, end } = scalarOffset(source, text);
  return { start, end, problem: text, kind, message: `Issue in ${text}`, suggestions };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A deterministic CLI substitute for testing scheduler behaviour. */
class DelayedHarperService extends HarperService {
  probeRunCount = 0;
  readonly firstLintStarted = deferred();
  readonly lintArgs: string[][] = [];
  readonly lintSignals: Array<AbortSignal | undefined> = [];
  private readonly releaseFirstLint = deferred();
  private lintRuns = 0;

  get lintRunCount(): number {
    return this.lintRuns;
  }

  releaseFirstLintRun(): void {
    this.releaseFirstLint.resolve();
  }

  protected override async runCommand(
    args: string[],
    _timeoutMs: number,
    _outputLimit: number,
    signal?: AbortSignal
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    if (args[0] === "--version") {
      this.probeRunCount += 1;
      return { code: 0, stdout: "harper-cli test", stderr: "" };
    }
    this.lintRuns += 1;
    this.lintArgs.push(args);
    this.lintSignals.push(signal);
    if (this.lintRuns === 1) {
      this.firstLintStarted.resolve();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        void this.releaseFirstLint.promise.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    return { code: 0, stdout: "[]", stderr: "" };
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("Harper writing checks", () => {
  it("keeps different messages on the same range and merges suggestions for the same diagnostic", async () => {
    const source = "That short phrase needs revising.";
    const first = { ...rawLint(source, "short phrase", "Grammar", ["phrase"]), message: "Simplify the phrase." };
    const second = { ...first, kind: "Usage", message: "Clarify the intended word.", suggestions: ["word"] };
    const duplicate = { ...first, kind: "Usage", suggestions: ["phrase", "expression"] };
    const issues = await mapLatexLints(source, [], [first, second, duplicate]);
    expect(issues.map(({ kind, message, suggestions }) => ({ kind, message, suggestions }))).toEqual([
      { kind: "grammar", message: first.message, suggestions: ["phrase", "expression"] },
      { kind: "grammar", message: second.message, suggestions: ["word"] }
    ]);
  });

  it("reports command availability using the cached probe without running a writing check", async () => {
    const harper = new DelayedHarperService();
    try {
      const results = await Promise.all([harper.isAvailable(), harper.isAvailable()]);
      expect(results).toEqual([true, true]);
      expect(await harper.isAvailable()).toBe(true);
      expect(harper.probeRunCount).toBe(1);
      expect(harper.lintRunCount).toBe(0);
    } finally {
      await harper.dispose();
    }
    expect(await harper.isAvailable()).toBe(false);
  });

  it("always disables writing checks for BibTeX data and style files", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    expect(supportsWritingChecks("references.bib")).toBe(false);
    expect(supportsWritingChecks("REFERENCES.BIB")).toBe(false);
    expect(supportsWritingChecks("plain.bst")).toBe(false);
    expect(supportsWritingChecks("CUSTOM.BST")).toBe(false);
    expect(supportsWritingChecks("main.tex")).toBe(true);
    expect(supportsWritingChecks("notes.txt")).toBe(true);
    expect(supportsWritingChecks("README.md")).toBe(true);
    for (const path of ["settings.json", "config.yaml", "script.sh", "latexmkrc", "custom.unusual"]) {
      expect(supportsWritingChecks(path)).toBe(false);
    }
    expect(supportsChktexChecks("main.tex")).toBe(true);
    expect(supportsChktexChecks("style.sty")).toBe(true);
    expect(supportsChktexChecks("paper.bib")).toBe(false);
    await expect(lintLatex("project", "references.bib", "author = {Mispeled}"))
      .resolves.toEqual([]);
    await expect(lintLatex("project", "plain.bst", "FUNCTION {mispeled} {}"))
      .resolves.toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("linearly masks complex LaTeX syntax while preserving prose and Unicode scalar offsets", () => {
    const source = String.raw`\documentclass{article}
\usepackage[final]{acl}
\section{A mispeled heading}
Visible mispeled prose.
% comment mispeled 😀
\cite[compare]{missingCitation} \label{sec:mispeled} \ref{sec:mispeled}
\begin{axis}[
  width=\linewidth,
  draw=rqblue!80!black,
  colorbar,
]
\begin{scope}\node {mispeled};\end{scope}
\end{axis}
\begin{tabular}{p{2cm}llll}
mispeled
\end{tabular}
\verb|mispeled|
https://example.invalid/mispeled`;
    const masked = maskLatexSource(source);

    expect([...masked]).toHaveLength([...source].length);
    expect(masked).toContain("A mispeled heading");
    expect(masked).toContain("Visible mispeled prose.");
    for (const syntax of ["article", "acl", "final", "comment mispeled", "missingCitation", "sec:mispeled", "rqblue", "colorbar", "llll", "\\node", "https://example.invalid/mispeled"]) {
      expect(masked).not.toContain(syntax);
    }
  });

  it("handles escaped delimiters and unmatched math without swallowing later prose", () => {
    const source = String.raw`Before prose.
\\[-1mm]
After misspeled prose.
\[
  x = \text{mispeled}
\]
Inline $mispeled$ and \(also mispeled\).
The literal rate is 20\% and remains readable.
% ignored mispeled comment
\[ unfinished math
Later misspeled prose.`;
    const masked = maskLatexSource(source);

    expect(masked).not.toContain("-1mm");
    expect(masked).toContain("After misspeled prose.");
    expect(masked).not.toContain("x =");
    expect(masked).not.toContain("also mispeled");
    expect(masked).toContain("The literal rate is 20");
    expect(masked).not.toContain("ignored mispeled comment");
    expect(masked).toContain("Later misspeled prose.");
  });

  it("masks TikZ configuration and drawing syntax but keeps prose in ordinary nodes", () => {
    const source = String.raw`\usetikzlibrary{arrows.meta,decorations.pathmorphing}
\usepgfplotslibrary{groupplots}
\usepgflibrary{intersections}
\tikzset{mycustomstyle/.style={draw=stylecolor}}
\tikzstyle{diagramstyle}+=[label={optionlabel with ]}, draw=anothercolor]
\pgfkeys{/pgf/customkey=customvalue}
\begin{tikzpicture}
  \begin{scope}[localstyle]
    \node[very thick] (special-id) at (coordinate-id) {Ordinary node text; with \emph{emphasized text} and $mathidentifier$};
    \draw (special-id) -- node[above] {A path label} (2,0);
  \end{scope}
\end{tikzpicture}
\tikz[baseline] (coord 😀) -- node {Unbraced inline label} (endcoord); Following prose.
\tikz{\draw (leftcoord) -- (rightcoord); \node (inline-id) {Braced inline label};} More prose.`;
    const masked = maskLatexSource(source);

    for (const hidden of ["arrows.meta", "pathmorphing", "groupplots", "intersections", "mycustomstyle", "stylecolor",
      "diagramstyle", "optionlabel", "anothercolor", "customkey", "customvalue", "localstyle", "very thick", "special-id",
      "coordinate-id", "mathidentifier", "above", "baseline", "endcoord", "leftcoord", "inline-id", "\\emph"]) {
      expect(masked).not.toContain(hidden);
    }
    for (const visible of ["Ordinary node text; with", "emphasized text", "A path label", "Unbraced inline label",
      "Following prose.", "Braced inline label", "More prose."]) {
      expect(masked).toContain(visible);
    }
    expect([...masked]).toHaveLength([...source].length);
    expect(masked.split("\n")).toHaveLength(source.split("\n").length);
  });

  it("leaves surrounding prose visible after an incomplete drawing", () => {
    const source = String.raw`Before \tikz[baseline] (0,0) --
Ordinary prose must remain; even after an incomplete path.
\tikz (another-id) --

node descriptions remain prose; after a blank line.
\tikz{\node{Unclosed drawing label};
More ordinary prose remains.
\tikz

{A grouped paragraph remains prose.}`;
    const masked = maskLatexSource(source);
    expect(masked).not.toContain("baseline");
    for (const visible of ["Ordinary prose must remain;", "node descriptions remain prose;", "More ordinary prose remains.", "A grouped paragraph remains prose."]) {
      expect(masked).toContain(visible);
    }
  });

  it("keeps node prose after settings inside a braced TikZ drawing", () => {
    const source = String.raw`\tikz{
  \tikzset{box/.style={draw}}
  \node[box] {First misspeled label};
  \pgfkeys{/tikz/demo/.style={fill=blue}}
  \draw[demo] (0,0) -- node {Another misspeled label} (1,1);
  \tikzstyle{legacy} += [draw=red]
  \node[legacy] {A legacy style label};
}`;
    const masked = maskLatexSource(source);

    expect(masked).toContain("First misspeled label");
    expect(masked).toContain("Another misspeled label");
    expect(masked).toContain("A legacy style label");
    expect(masked).not.toContain("fill=blue");
  });

  it("recovers node prose after unsupported TikZ statements without exposing nested examples", () => {
    const source = String.raw`\tikz{
  \foreach \x in {1,2}
    \fill (\x,0) circle (1pt);
  \node {Misspeled after loop};
  \def\example#1{\node {Hidden macro example};}\node {Misspeled after definition};
  \customDrawing[style={\node {Hidden option example};}]{ignored argument; % };
    \node {Hidden argument example};}
  % \node {Hidden commented example};
  \node {Misspeled after custom statement};
}`;
    const masked = maskLatexSource(source);

    for (const prose of ["Misspeled after loop", "Misspeled after definition", "Misspeled after custom statement"]) {
      expect(masked).toContain(prose);
    }
    for (const hidden of ["Hidden macro example", "Hidden option example", "Hidden argument example", "Hidden commented example"]) {
      expect(masked).not.toContain(hidden);
    }
  });

  it("resumes at the same line after braced foreach bodies", () => {
    const source = String.raw`\tikz{\foreach \x in {1,2} {\fill (\x,0) circle (1pt);} \node {Misspeled after loop};}
\tikz{\foreach [count=\i] \x/\y in {1/2,3/4} {\node {Loop example};} \node {Misspeled after paired loop};}`;
    const masked = maskLatexSource(source);

    expect(masked).toContain("Misspeled after loop");
    expect(masked).toContain("Misspeled after paired loop");
    expect(masked).not.toContain("Loop example");
  });

  it("does not close a TikZ option or coordinate on delimiters inside braced values", () => {
    const source = String.raw`\tikz[baseline={bracket ] here}]{
  \node[stylekey={ignored ] here}] at ({ignored ) here}, 0) {Visible node};
}`;
    const masked = maskLatexSource(source);

    expect(masked).toContain("Visible node");
    expect(masked).not.toContain("bracket ] here");
    expect(masked).not.toContain("ignored ] here");
    expect(masked).not.toContain("ignored ) here");
  });

  it.each(["\n", "\r\n"])("keeps a paragraph after an unfinished inline path with a comment (%j)", (newline) => {
    const source = [
      String.raw`\tikz (0,0) -- % path comment`,
      "  ",
      "{A grouped paragraph}; More prose.",
      String.raw`\tikz[baseline] % comment after options`,
      "",
      "{Prose after the options.}",
      String.raw`\tikz (0,0) -- % a valid continuation`,
      String.raw`node {Visible path label} (endpoint);`
    ].join(newline);
    const masked = maskLatexSource(source);

    expect(masked).toContain("A grouped paragraph");
    expect(masked).toContain("Prose after the options.");
    expect(masked).toContain("Visible path label");
    expect(masked).not.toContain("endpoint");
  });

  it.each(["\n", "\r\n"])("does not match an unfinished inline coordinate or option across a paragraph (%j)", (newline) => {
    const source = [
      String.raw`\tikz (0,0) -- ( % unfinished coordinate`,
      "",
      "Ordinary prose (text) continues here); More.",
      String.raw`\tikz[ % unfinished options`,
      "",
      "Another paragraph] (0,0); Last.",
      String.raw`\tikz{\node at (0,`,
      "",
      "1) {Node in an explicitly braced drawing};}"
    ].join(newline);
    const masked = maskLatexSource(source);

    expect(masked).toContain("Ordinary prose (text) continues here); More.");
    expect(masked).toContain("Another paragraph] (0,0); Last.");
    expect(masked).toContain("Node in an explicitly braced drawing");
  });

  it.each([
    String.raw`\tikz{`, String.raw`\tikz (`, String.raw`\draw (`, String.raw`\tikz[`,
    String.raw`\usetikzlibrary{`, String.raw`\usepgfplotslibrary{`, String.raw`\usepgflibrary{`,
    String.raw`\tikzset{`, String.raw`\pgfkeys{`, String.raw`\pgfplotsset{`, String.raw`\tikzstyle{`
  ])(
    "reuses lookahead across repeated incomplete %s without missing a later drawing", (opening) => {
      const token = opening + "\n";
      const incomplete = token.repeat(Math.ceil(224_000 / token.length));
      const complete = String.raw`\usetikzlibrary{positioning}\tikz{\tikzset{mynewstyle/.style={draw}}\node[mynewstyle] (point) {Visible label};} Later prose.`;
      const source = incomplete + complete;
      const started = performance.now();
      const masked = maskLatexSource(source);
      const elapsed = performance.now() - started;
      const tail = masked.slice(-complete.length);

      expect(masked).toHaveLength(source.length);
      expect(tail).toContain("Visible label");
      expect(tail).toContain("Later prose.");
      expect(tail).not.toContain("positioning");
      expect(tail).not.toContain("mynewstyle");
      expect(tail).not.toContain("point");
      expect(elapsed).toBeLessThan(750);
    });

  it("keeps a long, explicitly braced style declaration opaque", () => {
    const settings = "mykey/.style={draw=customcolor},".repeat(1_100);
    const source = "\\tikzset{" + settings + "} Nearby prose.";
    const masked = maskLatexSource(source);

    expect(masked.includes("customcolor")).toBe(false);
    expect(masked.endsWith(" Nearby prose.")).toBe(true);
  });

  it("recognizes picture fragments without interpreting a normal path command as drawing syntax", () => {
    const source = String.raw`\draw[stylekey] (pointname) -- node {Visible fragment label} (0,0);
\path{literal-path}; Outside prose still visible.`;
    const masked = maskLatexSource(source);
    for (const hidden of ["stylekey", "pointname", "literal-path"]) expect(masked).not.toContain(hidden);
    expect(masked).toContain("Visible fragment label");
    expect(masked).toContain("Outside prose still visible.");
  });

  it("masks common inline code, macro definitions, and non-prose environment variants", () => {
    const source = String.raw`\texttt{isValid} \Verb|mispeledVerb| \lstinline|mispeledLstinline| \mintinline{python}|mispeledMintinline| \mintinline{python}{mispeledMintBrace}
\newcommand{\sys}[1][default]{\texttt{mispeledMacro #1}}
\NewDocumentCommand{\tool}{m}{\texttt{mispeledDocumentCommand #1}}
\DeclareMathOperator{\argmax}{mispeledOperator}
\begin{verbatim*}
mispeledVerbatim
\end{verbatim*}
\begin{cases}
mispeledCases & x > 0 \\
\end{cases}
\begin{aligned}
mispeledAligned &= x
\end{aligned}
Visible misspeled prose.`;
    const masked = maskLatexSource(source);

    for (const hidden of [
      "isValid", "mispeledVerb", "mispeledLstinline", "mispeledMintinline", "mispeledMintBrace", "mispeledMacro",
      "mispeledDocumentCommand", "mispeledOperator", "mispeledVerbatim", "mispeledCases", "mispeledAligned"
    ]) expect(masked).not.toContain(hidden);
    expect(masked).toContain("Visible misspeled prose.");
  });

  it("keeps an incomplete inline literal command on its own line", () => {
    const source = String.raw`\verb|mispeled literal code
Visible | misspeled prose.
\lstinline!another mispeled literal
Later ! wrng prose.
\lstinline{unclosed braced literal
Visible } misspeled braced prose.`;
    const masked = maskLatexSource(source);

    expect(masked).not.toContain("mispeled literal code");
    expect(masked).not.toContain("another mispeled literal");
    expect(masked).not.toContain("unclosed braced literal");
    expect(masked).toContain("Visible | misspeled prose.");
    expect(masked).toContain("Later ! wrng prose.");
    expect(masked).toContain("Visible } misspeled braced prose.");
  });

  it("keeps comments, literal commands, and literal environments from leaking into prose", () => {
    const source = String.raw`\newcommand{\first}% A comment containing a fake closing brace }
{mispeledMacroAfterComment}
\newcommand{\second}{% Another fake closing brace }
mispeledMacroBody}
\Verb[formatcom=\small]|mispeledVerbOption|
\lstinline[language=Python]{mispeledLstBraces} Visible misspeled prose.
\begin{verbatim*}
$ literal math marker and mispeledVerbatim
\end{verbatim*}
After $x$ misspeled prose.`;
    const masked = maskLatexSource(source);

    for (const hidden of [
      "mispeledMacroAfterComment", "mispeledMacroBody", "mispeledVerbOption", "mispeledLstBraces", "mispeledVerbatim", "literal math marker"
    ]) expect(masked).not.toContain(hidden);
    expect(masked).toContain("Visible misspeled prose.");
    expect(masked).toContain("After ");
    expect(masked).toContain("misspeled prose.");
    expect(masked).not.toContain("$x$");
  });

  it("preserves ordered masks, literal percent signs, and nested ordinary environments", () => {
    const source = String.raw`\documentclass% comment
{article}
\begin{axis}% comment
mispeledAxis
\end{axis}
\mintinline{python}{x % 2} Visible misspeled prose.
\verb%code% More misspeled prose.
\begin{tabular}{l}
\begin{tabular}{l}inner\end{tabular}
mispeledOuter
\end{tabular}
\begin{align}
% \end{align}
mispeledMath = x
\end{align}
Final prose.`;
    const masked = maskLatexSource(source);
    for (const hidden of ["documentclass", "begin", "article", "mispeledAxis", "mispeledOuter", "mispeledMath", "code", "x % 2"]) {
      expect(masked).not.toContain(hidden);
    }
    for (const prose of ["Visible misspeled prose.", "More misspeled prose.", "Final prose."]) expect(masked).toContain(prose);
    expect([...masked]).toHaveLength([...source].length);
  });

  it("does not backtrack on repeated LaTeX line-break options or unmatched math", () => {
    const lineBreaks = `${String.raw`\\[-1mm]`}\n`.repeat(4_000);
    const unclosedMath = `${String.raw`\[`} x\n`.repeat(4_000);
    const source = `${lineBreaks}${unclosedMath}Final misspeled prose.`;
    const started = performance.now();
    const masked = maskLatexSource(source);

    expect(masked).toHaveLength(source.length);
    expect(masked).toContain("Final misspeled prose.");
    expect(masked).not.toContain("-1mm");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("does not swallow prose between math half-open intervals or let unclosed TikZ options cross \\end", () => {
    const source = [
      String.raw`Let $x \in \left[0, 1\right)$ and $z \in [0, 1)$. Visible misspeled prose one. Later $y \in \left(0, 1\right]$.`,
      String.raw`\begin{equation}`,
      String.raw`  a \in \left[0, 1\right)`,
      String.raw`\end{equation}`,
      String.raw`Visible misspeled prose two.`,
      String.raw`\begin{equation}`,
      String.raw`  b \in \left(0, 1\right]`,
      String.raw`\end{equation}`,
      String.raw`\begin{tikzpicture}`,
      String.raw`\draw[unclosed`,
      String.raw`\end{tikzpicture}`,
      String.raw`Visible misspeled prose three] after picture.`,
      String.raw`\begin{tikzpicture}[unclosed`,
      String.raw`\node {Inside label};`,
      String.raw`\end{tikzpicture}`,
      String.raw`Visible misspeled prose four] after second picture.`,
      String.raw`\tikzstyle{box}=[draw=red`,
      "",
      String.raw`Visible misspeled prose five] after blank line.`
    ].join("\n");
    const masked = maskLatexSource(source);

    for (const prose of [
      "Visible misspeled prose one.",
      "Visible misspeled prose two.",
      "Visible misspeled prose three] after picture.",
      "Visible misspeled prose four] after second picture.",
      "Visible misspeled prose five] after blank line."
    ]) expect(masked).toContain(prose);
  });

  it.each([
    [String.raw`$\left[ a, b \right)$ prose`, ""],
    [String.raw`\cite[`, ""],
    [String.raw`\texttt{`, ""],
    [String.raw`\begin{`, ""],
    [String.raw`\newcommand{`, ""],
    [String.raw`\end{`, "\\begin{verbatim}\n"]
  ])("stays linear on repeated unclosed %s without backtracking", (pattern, prefix) => {
    const source = `${prefix}${`${pattern}\n`.repeat(4_000)}Tail misspeled prose.`;
    const started = performance.now();
    const masked = maskLatexSource(source);

    expect(masked).toHaveLength(source.length);
    expect(masked).toContain("Tail misspeled prose.");
    expect(performance.now() - started).toBeLessThan(750);
  });

  it("never splits UTF-16 surrogate pairs in ignored LaTeX ranges", () => {
    const source = "\\😀 \\𠀀 \\verb😀code😀 hello";
    const ranges = ignoredLatexRanges(source);
    const isLowSurrogate = (index: number) => {
      const code = source.charCodeAt(index);
      return code >= 0xdc00 && code <= 0xdfff;
    };
    for (const { from, to } of ranges) {
      expect(from).toBeGreaterThanOrEqual(0);
      expect(to).toBeLessThanOrEqual(source.length);
      expect(isLowSurrogate(from)).toBe(false);
      if (to < source.length) expect(isLowSurrogate(to)).toBe(false);
    }
    const masked = maskLatexSource(source);
    expect([...masked]).toHaveLength([...source].length);
    expect(masked).not.toContain("code");
    expect(masked).toContain("hello");
  });

  it("maps native TeX diagnostics in prose and drawing labels", async () => {
    const source = String.raw`\section{A misspeled heading}
Visible misspeled prose.
% ignored misspeled comment
\cite{missingCitation} \label{sec:reference}
\begin{axis}[colorbar,draw=rqblue!80!black]
\node (hidden 😀) {visible misspeled label};
\end{axis}`;
    const prose = "misspeled prose";
    const label = "misspeled label";
    const issues = await mapLatexLints(source, [], [rawLint(source, prose), rawLint(source, label)]);

    expect(issues).toEqual([
      expect.objectContaining({ word: prose, kind: "spelling" }),
      expect.objectContaining({ word: label, from: source.indexOf(label), kind: "spelling" })
    ]);
  });

  it("drops diagnostics produced by masked LaTeX placeholders", async () => {
    const source = String.raw`\documentclass{article}
\date{\today}
Visible wrng prose.`;
    const placeholder = { start: 0, end: "                       ".length, problem: "                       ", kind: "Formatting", message: "French spaces", suggestions: [" "] };
    const datePlaceholder = { start: source.indexOf("\\date"), end: source.indexOf("\\date") + "      ".length, problem: "      ", kind: "Formatting", message: "Repeated spaces", suggestions: [" "] };

    expect(await mapLatexLints(source, [], [placeholder, datePlaceholder])).toEqual([]);
  });

  it("honours the project dictionary after Harper returns its diagnostics", async () => {
    const source = "TexLite wrng";
    const lints = [rawLint(source, "TexLite"), rawLint(source, "wrng")];
    expect((await mapLatexLints(source, [], lints)).map((issue) => issue.word)).toEqual(["TexLite", "wrng"]);
    expect((await mapLatexLints(source, ["TexLite"], lints)).map((issue) => issue.word)).toEqual(["wrng"]);
  });

  it("does not reuse a client result across different LaTeX file types", async () => {
    const source = "TexLite wrng";
    const texLints = [rawLint(source, "wrng")];
    const styLints = [rawLint(source, "TexLite")];

    expect((await mapLatexLints(source, [], texLints, "main.tex")).map((issue) => issue.word)).toEqual(["wrng"]);
    expect((await mapLatexLints(source, [], styLints, "theme.sty")).map((issue) => issue.word)).toEqual(["TexLite"]);
  });

  it("submits a newer revision before an older request resolves", async () => {
    const requests: Array<{ source: string; clientId: string; sequence: number }> = [];
    let resolveFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => { resolveFirst = resolve; });
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { source?: string; clientId?: string; sequence?: number };
      const source = body.source ?? "";
      requests.push({ source, clientId: body.clientId ?? "", sequence: body.sequence ?? 0 });
      if (source === "Firstt sentence.") await firstResponse;
      const word = source.split(" ")[0] || "word";
      return Response.json({ lints: [rawLint(source, word)] });
    });
    const active = lintLatex("project", "main.tex", "Firstt sentence.");
    expect(requests).toHaveLength(1);
    const latest = lintLatex("project", "main.tex", "Secondd sentence.");

    // This assertion runs while the first network response is deliberately
    // held back. The current source must not wait behind it in the browser.
    expect(requests.map((request) => request.source)).toEqual(["Firstt sentence.", "Secondd sentence."]);
    expect(requests[1].clientId).toBe(requests[0].clientId);
    expect(requests[1].sequence).toBe(requests[0].sequence + 1);
    expect(requests[0].clientId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);

    resolveFirst();
    await expect(active).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ word: "Firstt" })]));
    await expect(latest).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ word: "Secondd" })]));
  });

  it("treats a server-side supersession as a normal stale writing check", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      code: "SPELLCHECK_SUPERSEDED",
      error: "A newer writing check replaced this request."
    }, { status: 409 }));

    await expect(lintLatex("project", "main.tex", "Obsolete sentence.")).rejects.toBeInstanceOf(HarperLintSupersededError);
  });

  it("skips stale waiting host checks while preserving the newest revision", async () => {
    const harper = new DelayedHarperService();
    try {
      const active = harper.lint("First source.", "main.tex", "project\0session\0main.tex");
      await harper.firstLintStarted.promise;
      const obsolete = harper.lint("Second source.", "main.tex", "project\0session\0main.tex");
      const obsoleteExpectation = expect(obsolete).rejects.toBeInstanceOf(ServerHarperLintSupersededError);
      const latest = harper.lint("Third source.", "main.tex", "project\0session\0main.tex");

      await obsoleteExpectation;
      harper.releaseFirstLintRun();
      await expect(active).resolves.toEqual([]);
      await expect(latest).resolves.toEqual([]);
      expect(harper.lintRunCount).toBe(2);
    } finally {
      await harper.dispose();
    }
  });

  it("rejects a delayed older sequence without replacing the newest queued revision", async () => {
    const harper = new DelayedHarperService();
    const lane = "project\0user\0page-a\0main.tex";
    try {
      const running = harper.lint("First source.", "main.tex", lane, 1);
      await harper.firstLintStarted.promise;
      const newest = harper.lint("Newest source.", "main.tex", lane, 3);
      // Network delivery can invert request order: sequence 2 arrives after
      // the current sequence 3 was already accepted by the scheduler.
      const delayedOlder = harper.lint("Delayed older source.", "main.tex", lane, 2);

      await expect(delayedOlder).rejects.toBeInstanceOf(ServerHarperLintSupersededError);
      harper.releaseFirstLintRun();
      await expect(Promise.all([running, newest])).resolves.toEqual([[], []]);
      expect(harper.lintRunCount).toBe(2);
    } finally {
      await harper.dispose();
    }
  });

  it("allows an idempotent retry but rejects conflicting content with the same sequence", async () => {
    const harper = new DelayedHarperService();
    const lane = "project\0user\0page-a\0main.tex";
    try {
      const blocker = harper.lint("Blocking source.", "main.tex", "project\0user\0blocker\0main.tex", 1);
      await harper.firstLintStarted.promise;
      const current = harper.lint("Current source.", "main.tex", lane, 7);
      const retry = harper.lint("Current source.", "main.tex", lane, 7);
      const conflictingRetry = harper.lint("Conflicting source.", "main.tex", lane, 7);

      await expect(conflictingRetry).rejects.toBeInstanceOf(ServerHarperLintSupersededError);
      harper.releaseFirstLintRun();
      await expect(Promise.all([blocker, current, retry])).resolves.toEqual([[], [], []]);
      expect(harper.lintRunCount).toBe(2);
    } finally {
      await harper.dispose();
    }
  });

  it("keeps separate browser pages under one login from superseding each other", async () => {
    const harper = new DelayedHarperService();
    try {
      const blocker = harper.lint("Blocking source.", "main.tex", "project\0user\0blocker\0main.tex", 1);
      await harper.firstLintStarted.promise;
      // These lanes represent two tabs using the same authenticated cookie
      // (same project and user) but distinct page-local client IDs.
      const firstCollaborator = harper.lint("Shared source.", "main.tex", "project\0user\0page-a\0main.tex", 1);
      const secondCollaborator = harper.lint("Shared source.", "main.tex", "project\0user\0page-b\0main.tex", 1);
      const newerFirstCollaborator = harper.lint("Newer source.", "main.tex", "project\0user\0page-a\0main.tex", 2);

      harper.releaseFirstLintRun();
      await expect(Promise.all([blocker, firstCollaborator, secondCollaborator, newerFirstCollaborator]))
        .resolves.toEqual([[], [], [], []]);
      expect(harper.lintRunCount).toBe(3);
    } finally {
      await harper.dispose();
    }
  });

  it("coalesces identical in-flight checks even when their source is too large to cache", async () => {
    const harper = new DelayedHarperService();
    const largeSource = `Visible ${"prose ".repeat(100_000)}`;
    try {
      const active = harper.lint(largeSource, "main.tex", "project\0session-a\0main.tex");
      await harper.firstLintStarted.promise;
      const duplicate = harper.lint(largeSource, "main.tex", "project\0session-b\0main.tex");

      harper.releaseFirstLintRun();
      await expect(Promise.all([active, duplicate])).resolves.toEqual([[], []]);
      expect(harper.lintRunCount).toBe(1);
    } finally {
      await harper.dispose();
    }
  });

  it("runs distinct browser lanes concurrently without blocking behind a slow check", async () => {
    const harper = new DelayedHarperService();
    try {
      const slowLane = harper.lint("Slow lane document.", "main.tex", "project\0user-a\0tab-1\0main.tex", 1);
      await harper.firstLintStarted.promise;

      // Another user/tab completes immediately even while the first lane is still blocked.
      await expect(harper.lint("Fast lane document.", "main.tex", "project\0user-b\0tab-2\0main.tex", 1)).resolves.toEqual([]);
      expect(harper.lintRunCount).toBe(2);

      harper.releaseFirstLintRun();
      await expect(slowLane).resolves.toEqual([]);
    } finally {
      await harper.dispose();
    }
  });

  it("aborts a running Harper check only when all waiting callers abort and reuses its scratch dir", async () => {
    const harper = new DelayedHarperService();
    let scratchDir = "";
    try {
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = harper.lint("Abortable shared doc.", "main.tex", "project\0user\0tab-a\0main.tex", 1, firstController.signal);
      await harper.firstLintStarted.promise;
      const second = harper.lint("Abortable shared doc.", "main.tex", "project\0user\0tab-b\0main.tex", 1, secondController.signal);

      // Aborting one tab keeps the shared run alive for the surviving tab.
      firstController.abort();
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      expect(harper.lintSignals[0]?.aborted).toBe(false);

      // Aborting the last tab cancels the running subprocess immediately.
      secondController.abort();
      await expect(second).rejects.toMatchObject({ name: "AbortError" });
      expect(harper.lintSignals[0]?.aborted).toBe(true);

      // Consecutive checks reuse the same private scratch directory and recover if pruned.
      await expect(harper.lint("First scratch check.", "main.tex", "project\0user\0tab-c\0main.tex", 1)).resolves.toEqual([]);
      await expect(harper.lint("Second scratch check.", "main.tex", "project\0user\0tab-c\0main.tex", 2)).resolves.toEqual([]);
      const firstInput = harper.lintArgs[1]?.at(-1) ?? "";
      const secondInput = harper.lintArgs[2]?.at(-1) ?? "";
      scratchDir = path.dirname(firstInput);
      expect(path.dirname(secondInput)).toBe(scratchDir);
      expect(firstInput).not.toBe(secondInput);
      await expect(access(firstInput)).rejects.toThrow();

      // Simulate an external temp-dir cleaner deleting the scratch dir while
      // three concurrent checks run across distinct lanes: all three must share
      // one recreated directory instead of leaving orphan directories behind.
      await rm(scratchDir, { recursive: true, force: true });
      await expect(Promise.all([
        harper.lint("Recovered concurrent 1.", "main.tex", "project\0user\0tab-c\0main.tex", 3),
        harper.lint("Recovered concurrent 2.", "main.tex", "project\0user\0tab-d\0main.tex", 1),
        harper.lint("Recovered concurrent 3.", "main.tex", "project\0user\0tab-e\0main.tex", 1)
      ])).resolves.toEqual([[], [], []]);
      const recoveredDirs = new Set(harper.lintArgs.slice(3, 6).map((args) => path.dirname(args.at(-1) ?? "")));
      expect(recoveredDirs.size).toBe(1);
      const [recoveredDir] = [...recoveredDirs];
      expect(recoveredDir).not.toBe(scratchDir);
      scratchDir = recoveredDir;
    } finally {
      harper.releaseFirstLintRun();
      await harper.dispose();
    }
    if (scratchDir) await expect(access(scratchDir)).rejects.toThrow();
  });

  it("starts a shared queued Harper check as soon as an idle lane joins, without unbinding the busy lane", async () => {
    const harper = new DelayedHarperService();
    try {
      const laneA = "project\0user-a\0shared-order\0main.tex";
      const laneB = "project\0user-b\0shared-order\0main.tex";
      const runningX = harper.lint("Doc X slow", "main.tex", laneA, 1);
      await harper.firstLintStarted.promise;

      // Lane A queues Doc Y behind its busy Doc X; then idle Lane B joins Doc Y.
      const queuedByA = harper.lint("Doc Y shared", "main.tex", laneA, 2);
      const sharedByB = harper.lint("Doc Y shared", "main.tex", laneB, 1);

      // Doc Y must run immediately for idle Lane B without waiting for Doc X or A cancelling Y.
      await expect(Promise.all([queuedByA, sharedByB])).resolves.toEqual([[], []]);
      expect(harper.lintRunCount).toBe(2);

      // Lane A is still bound to running Doc X, so a later Doc Z waits behind Doc X
      // and can still be superseded by Doc W before Doc X finishes.
      const obsoleteZ = harper.lint("Doc Z obsolete", "main.tex", laneA, 3);
      const obsoleteExpectation = expect(obsoleteZ).rejects.toBeInstanceOf(ServerHarperLintSupersededError);
      const latestW = harper.lint("Doc W latest", "main.tex", laneA, 4);
      await obsoleteExpectation;
      expect(harper.lintRunCount).toBe(2);

      harper.releaseFirstLintRun();
      await expect(Promise.all([runningX, latestW])).resolves.toEqual([[], []]);
      expect(harper.lintRunCount).toBe(3);
    } finally {
      harper.releaseFirstLintRun();
      await harper.dispose();
    }
  });

  it("forwards AbortSignal from lintLatex and rejects already-aborted requests without fetching", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => Response.json({ lints: [] }));
    vi.stubGlobal("fetch", fetch);

    const activeController = new AbortController();
    await expect(lintLatex("project", "main.tex", "Abort signal probe.", [], activeController.signal)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(activeController.signal);

    const aborted = new AbortController();
    aborted.abort();
    await expect(lintLatex("project", "main.tex", "Uncached aborted probe.", [], aborted.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("maps Unicode scalar offsets and preserves grammar suggestions", async () => {
    const source = "中文。 😀 Their going to the store.";
    const issue = (await mapLatexLints(source, [], [rawLint(source, "Their", "Grammar", ["They're"]) ]))[0];
    expect(issue).toMatchObject({ word: "Their", kind: "grammar", from: 7, to: 12, suggestions: ["They're"] });
  });

  it("keeps Harper scalar positions aligned after an astral character in masked LaTeX", async () => {
    const source = "% ignored 😀 misspeled comment\nVisible wrng prose.";
    const masked = maskLatexSource(source);
    const { start, end } = scalarOffset(source, "wrng");

    expect([...masked]).toHaveLength([...source].length);
    expect(masked).not.toContain("misspeled comment");
    const [issue] = await mapLatexLints(source, [], [{ start, end, problem: "wrng", kind: "Spelling", message: "Issue", suggestions: [] }]);
    expect(issue).toMatchObject({ word: "wrng", from: source.indexOf("wrng") });
  });

  it("parses Harper CLI JSON and retains directly applicable replacements", () => {
    const output = JSON.stringify([{
      file: "document.tex",
      lints: [
        {
          kind: "Spelling", message: "Did you mean to spell `wrng` this way?", matched_text: "wrng",
          span: { char_start: 4, char_end: 8 },
          suggestions: ["Replace with: “wrong”", "Replace with: “wrong”", "Ignore this issue"]
        },
        { kind: "Spelling", span: { char_start: "bad", char_end: 8 } }
      ]
    }]);

    expect(parseHarperCliOutput(output)).toEqual([{
      start: 4, end: 8, problem: "wrng", kind: "Spelling",
      message: "Did you mean to spell `wrng` this way?", suggestions: ["wrong"]
    }]);
  });

  it("treats a missing optional host command as a recoverable service error", async () => {
    const harper = new HarperService("texlite-test-missing-harper-command");
    try {
      expect(await harper.isAvailable()).toBe(false);
      expect(await harper.isAvailable()).toBe(false);
      await expect(harper.lint("A misspeled sentence.", "main.tex")).rejects.toBeInstanceOf(HarperUnavailableError);
    } finally {
      await harper.dispose();
    }
  });
});

const hostHarperAvailable = spawnSync("harper-cli", ["--version"], { stdio: "ignore" }).status === 0;
const nativeHarperIt = hostHarperAvailable ? it : it.skip;

describe("optional host Harper integration", () => {
  nativeHarperIt("uses Harper's native TeX parser for comments, citations, math, and TikZ", async () => {
    const harper = new HarperService();
    const source = String.raw`\section{Title}
This sentence has wrng prose.
% commment 😀 wrng
After the comment, typoo prose remains visible.
\cite{badcitation} \label{badlabel} \ref{badref}
\begin{axis}[colorbar,draw=rqblue!80!black]
\node {wrng};
\end{axis}
Inline $wrng$ math.
\texttt{isValid} \Verb|mispeledVerb| \lstinline|mispeledLstinline|
\mintinline{python}{mispeledMint}
\newcommand{\tool}{mispeledMacro}
\begin{verbatim*}
mispeledVerbatim
\end{verbatim*}
\begin{cases}
mispeledCases & x > 0
\end{cases}`;
    try {
      await harper.preload();
      const lints = await harper.lint(source, "main.tex");
      expect(lints.map((lint) => lint.problem)).toContain("wrng");
      expect(lints.map((lint) => lint.problem)).toContain("typoo");
      expect(lints.map((lint) => lint.problem)).not.toContain("badcitation");
      expect(lints.map((lint) => lint.problem)).not.toContain("rqblue");
      for (const hidden of ["isValid", "mispeledVerb", "mispeledLstinline", "mispeledMint", "mispeledMacro", "mispeledVerbatim", "mispeledCases"]) {
        expect(lints.map((lint) => lint.problem)).not.toContain(hidden);
      }
      const issues = await mapLatexLints(source, [], lints);
      expect(issues.find((issue) => issue.word === "wrng")).toMatchObject({ from: source.indexOf("wrng") });
      expect(issues.find((issue) => issue.word === "typoo")).toMatchObject({ from: source.indexOf("typoo") });
    } finally {
      await harper.dispose();
    }
  });
});
