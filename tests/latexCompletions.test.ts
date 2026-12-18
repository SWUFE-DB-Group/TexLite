import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { CompletionContext, type Completion } from "@codemirror/autocomplete";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { TFunction } from "i18next";
import { latexCompletions } from "../src/client/latexCompletions";
import { latexLanguage } from "../src/client/latexLanguage";
import type { LatexCompletionIndex } from "../src/client/types";

const t = ((key: string) => key) as TFunction;
const sharedSource = readFileSync(new URL("./fixtures/latex/completion-symbols.tex", import.meta.url), "utf8");
const index: LatexCompletionIndex = {
  commands: [], environments: [{ label: "figure", kind: "keyword", detail: "Environment" }],
  labels: [{ label: "fig:second", kind: "constant", detail: "Label" }],
  hypertargets: [{ label: "target,project", kind: "constant", detail: "Named anchor", source: "appendix.tex" }], citations: [],
  packages: [{ label: "amssymb", kind: "text", detail: "Package" }],
  classes: [{ label: "article", kind: "class", detail: "Document class" }],
  files: [{ label: "figure.png", kind: "text", detail: "Project file" }]
};

function complete(source: string, explicit = true, completionIndex: LatexCompletionIndex = index) {
  const state = EditorState.create({ doc: source, extensions: [latexLanguage] });
  return latexCompletions(new CompletionContext(state, source.length, explicit), t, completionIndex);
}

describe("editor LaTeX completion source", () => {
  it.each([
    [String.raw`\usetikzlib`, String.raw`\usetikzlibrary`, "arrows.meta", "groupplots"],
    [String.raw`\usepgfplotslib`, String.raw`\usepgfplotslibrary`, "groupplots", "arrows.meta"]
  ])("completes %s and offers its own libraries", (prefix, command, expected, unrelated) => {
    let state = EditorState.create({ doc: prefix, extensions: [latexLanguage] });
    const commandResult = latexCompletions(new CompletionContext(state, prefix.length, false), t, index)!;
    const option = commandResult.options.find(item => item.label === command)!;
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, commandResult.from, prefix.length);
    const source = command + "{";
    expect(state.doc.toString()).toBe(source + "}");
    expect(state.selection.main.head).toBe(source.length);
    const result = latexCompletions(new CompletionContext(state, state.selection.main.head, false), t, index);
    expect(result?.from).toBe(source.length);
    expect(result?.options.map(item => item.label)).toContain(expected);
    expect(result?.options.map(item => item.label)).not.toContain(unrelated);
    expect(result?.validFor.test(expected)).toBe(true);
    expect(result?.validFor.test(expected + ",")).toBe(false);
  });

  it("only replaces the active drawing library, including a dotted suffix after the cursor", () => {
    const source = "\\usetikzlibrary{calc,% keep this comment, too\n  arrows.old, positioning}";
    const to = source.indexOf(".old");
    let state = EditorState.create({ doc: source, selection: { anchor: to }, extensions: [latexLanguage] });
    const result = latexCompletions(new CompletionContext(state, to, false), t, index)!;
    const option = result.options.find(item => item.label === "arrows.meta")!;
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, result.from, to);
    expect(state.doc.toString()).toBe(source.replace("arrows.old", "arrows.meta"));
  });

  it.each([String.raw`% \usetikzlibrary{arr`, String.raw`\verb|\usetikzlibrary{arr`])("does not complete drawing libraries inside %s", source => {
    expect(complete(source)).toBeNull();
  });

  it.each([
    [String.raw`\usepackage{amsmath, ams`, "amssymb", String.raw`\usepackage{amsmath, amssymb`],
    [String.raw`\RequirePackage[opt]{amsmath, ams`, "amssymb", String.raw`\RequirePackage[opt]{amsmath, amssymb`],
    [String.raw`\cref{fig:first, fig:`, "fig:second", String.raw`\cref{fig:first, fig:second`],
    [String.raw`\Cref{fig:first, fig:`, "fig:second", String.raw`\Cref{fig:first, fig:second`]
  ])("preserves earlier list entries in %s", (source, label, expected) => {
    const result = complete(source)!;
    expect(result.options.some((item) => item.label === label)).toBe(true);
    expect(source.slice(0, result.from) + label).toBe(expected);
    expect(result.validFor.test("item,")).toBe(false);
  });

  it.each([
    [String.raw`\crefrange{fig:first}{fig:`, "fig:second", String.raw`\crefrange{fig:first}{fig:second`],
    [String.raw`\vpageref[on the next page]{fig:`, "fig:second", String.raw`\vpageref[on the next page]{fig:second`],
    [String.raw`\hyperref[fig:`, "fig:second", String.raw`\hyperref[fig:second`]
  ])("completes a single label argument in %s", (source, label, expected) => {
    const result = complete(source)!;
    expect(result.options.some((item) => item.label === label)).toBe(true);
    expect(source.slice(0, result.from) + label).toBe(expected);
    expect(result.validFor.test("item,")).toBe(true);
  });

  it.each(["nocite", "citep*", "citet*", "Parencite", "Textcite", "Autocite", "Citeauthor"])("completes %s citations", (command) => {
    const source = `\\${command}[see]{one, tw`;
    expect(complete(source)?.from).toBe(source.lastIndexOf("tw"));
  });

  it.each([
    String.raw`\bibliography{anthology, cust`,
    "\\bibliography{anthology,% another database\n  cust"
  ])("completes only the active bibliography file in %s", (source) => {
    const result = complete(source, true, {
      ...index, files: [{ label: "custom", kind: "text", detail: "Project file" }]
    })!;
    expect(result.from).toBe(source.lastIndexOf("cust"));
    expect(result.options.map((item) => item.label)).toContain("custom");
    expect(source.slice(0, result.from) + "custom").toBe(source.slice(0, -4) + "custom");
    expect(result.validFor.test("custom, next")).toBe(false);
    expect(result.validFor.test("custom% comment")).toBe(false);
    expect(result.validFor.test("custom")).toBe(true);
  });

  it("retains commas in ordinary file paths", () => {
    const source = String.raw`\input{first,second`;
    const result = complete(source)!;
    expect(result.from).toBe(source.indexOf("first"));
    expect(result.validFor.test("first,second")).toBe(true);
  });

  it("completes subsequent multicite arguments", () => {
    const source = String.raw`\cites[see]{first}[p. 2]{seco`;
    expect(complete(source)?.from).toBe(source.lastIndexOf("seco"));
  });

  it("shares comment-aware citation parsing with reference navigation", () => {
    const source = String.raw`\bibitem{known} A local bibliography item.
\cite% a command comment
{known}
\cite{known,% a key comment
  kn`;
    const result = complete(source)!;
    expect(result.from).toBe(source.lastIndexOf("kn"));
    expect(result.options).toEqual(expect.arrayContaining([expect.objectContaining({ label: "known" })]));
  });

  it("shares label extraction with reference navigation", () => {
    const source = String.raw`\\label{escaped-label}
\label{visible-label}
\hypertarget{target-label}{Anchor}
\ref{vis`;
    const options = complete(source)!.options.map((option) => option.label);
    expect(options).toContain("visible-label");
    expect(options).not.toContain("escaped-label");
    expect(options).not.toContain("target-label");
    expect(options).not.toContain("target,project");
  });

  it("completes named anchors from live source and the project index only in the target argument", () => {
    const definitions = String.raw`\label{target,label}
\hypertarget{target,local}{Anchor}
`;
    const source = definitions + String.raw`\hyperlink{target,`;
    const result = complete(source)!;
    expect(result.options.map((option) => option.label)).toEqual(["target,local", "target,project"]);
    expect(result.from).toBe(source.lastIndexOf("target,"));
    expect(result.validFor.test("target,local")).toBe(true);
    expect(complete(definitions + String.raw`\hyperlink{target,local}{link text`, false)).toBeNull();
  });

  it("limits citation choices to project BibTeX entries and current-file bibitems", () => {
    const source = String.raw`\bibitem{current-manual} A manual bibliography entry.
\cite{cur`;
    const scopedIndex: LatexCompletionIndex = {
      ...index,
      citations: [
        { label: "linked-bib", detail: "BibTeX key", kind: "constant", source: "references.bib" },
        { label: "historical-use", detail: "Citation key", kind: "constant", source: "main.tex" },
        { label: "other-manual", detail: "Bibliography key", kind: "constant", source: "appendix.tex" }
      ]
    };
    const options = complete(source, true, scopedIndex)!.options.map((option) => option.label);
    expect(options).toEqual(expect.arrayContaining(["current-manual", "linked-bib"]));
    expect(options).not.toEqual(expect.arrayContaining(["historical-use", "other-manual"]));
  });

  it.each([
    [String.raw`\newcommand{\figlabel}[1]{\label{fig:#1}}
\label{fig:real}
\ref{`, "fig:real", "fig:#1"],
    [String.raw`\newcommand{\manual}[1]{\bibitem{manual:#1} Text}
\bibitem{manual:real} Text
\cite{`, "manual:real", "manual:#1"]
  ])("omits parameterized reference templates from editor completion", (source, realKey, templateKey) => {
    const options = complete(source)?.options.map((option) => option.label);
    expect(options).toContain(realKey);
    expect(options).not.toContain(templateKey);
  });

  it("does not interpret a separate group after a single citation as another citation argument", () => {
    expect(complete(String.raw`\cite{first} {ordinary`, false)).toBeNull();
  });

  it("does not offer arbitrary project files as document classes", () => {
    expect(complete(String.raw`\documentclass{`)?.options.map((item) => item.label)).toEqual(["article"]);
  });

  it.each([String.raw`\end{fig`, String.raw`\end{fig}`])("closes end completions without duplicating braces: %s", (source) => {
    let state = EditorState.create({ doc: source });
    const to = source.indexOf("fig") + 3;
    const result = latexCompletions(new CompletionContext(state, to, true), t, index)!;
    const option = result.options.find((entry) => entry.label === "figure")!;
    expect(typeof option.apply).toBe("function");
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, result.from, to);
    expect(state.doc.toString()).toBe(String.raw`\end{figure}`);
  });

  describe("completing inside existing source", () => {
    const accept = (marked: string, label: string) => {
      const to = marked.indexOf("|");
      const source = marked.replace("|", "");
      let state = EditorState.create({ doc: source, extensions: [latexLanguage] });
      const result = latexCompletions(new CompletionContext(state, to, true), t, { ...index,
        citations: [{ label: "knuth84", kind: "constant", detail: "BibTeX key", source: "refs.bib" }],
        commands: [{ label: "\\section", kind: "function", detail: "x", apply: "\\section{${title}}" }, { label: "\\emph", kind: "function", detail: "x", apply: "\\emph{${text}}" }] })!;
      const option = result.options.find((entry) => entry.label === label)!;
      const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
      (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, result.from, to);
      return state.doc.toString();
    };
    it.each([
      ["\\sec|tion{Intro}", "\\section", "\\section{Intro}"],
      ["\\em|{Intro}", "\\emph", "\\emph{Intro}"],
      ["\\cite{knu|th84, b}", "knuth84", "\\cite{knuth84, b}"],
      ["\\begin{fig|ure}\n\\end{figure}", "figure", "\\begin{figure}\n\\end{figure}"]
    ])("%s keeps the rest of the command", (marked, label, expected) => {
      expect(accept(marked, label)).toBe(expected);
    });
  });

  describe("file arguments", () => {
    const files = ["a.tex", "fig.png", "doc.pdf", "refs.bib", "pic.svg", "fig.tikz", "styles/my.bst", "my.bst", "sub/part.tex", "sub/other.png", "noext"];
    const fileIndex = { ...index, files: files.map((label) => ({ label, kind: "text" as const, detail: "Project file" })) };
    const labels = (source: string) => {
      const state = EditorState.create({ doc: source, extensions: [latexLanguage] });
      return latexCompletions(new CompletionContext(state, source.length, true), t, fileIndex)?.options.map((option) => option.label);
    };
    it.each([
      [String.raw`\includegraphics{`, ["doc.pdf", "fig.png", "noext", "sub/other.png"]],
      [String.raw`\input{`, ["a.tex", "fig.tikz", "noext", "sub/part.tex"]],
      [String.raw`\bibliography{`, ["noext", "refs.bib"]],
      [String.raw`\addbibresource{`, ["noext", "refs.bib"]],
      [String.raw`\includepdf[pages=-]{`, ["doc.pdf", "noext"]],
      [String.raw`\includesvg{`, ["noext", "pic.svg"]],
      [String.raw`\import{sub/}{`, ["part.tex"]],
      [String.raw`\inputminted{python}{`, files]
    ])("offers the right files for %s", (source, expected) => {
      expect(labels(source)?.slice().sort()).toEqual([...expected].sort());
    });
    it("does not offer files for the language argument of inputminted, or the directory of import", () => {
      expect(labels(String.raw`\inputminted{py`)).not.toContain("a.tex");
      expect(labels(String.raw`\import{su`)).not.toContain("a.tex");
    });
    it("offers standard and project bibliography styles", () => {
      expect(labels(String.raw`\bibliographystyle{`)).toEqual(expect.arrayContaining(["plain", "unsrt", "my", "styles/my"]));
    });
  });

  it("offers math commands first in math and after other commands in prose", () => {
    const boost = (source: string, label: string) => complete(source)!.options.find((option) => option.label === label)!.boost;
    expect(boost("$\\s", "\\sum")).toBeGreaterThan(0);
    expect(boost("Prose \\s", "\\sum")).toBeLessThan(0);
    expect(boost("$\\s", "\\section")).toBeUndefined();
  });

  it("keeps command menus free of descriptive text", () => {
    expect(complete(String.raw`\noind`)?.options.find((entry) => entry.label === "\\noindent")?.detail).toBeUndefined();
  });

  it.each(["includegraphics", "input", "include", "subfile", "bibliography", "addbibresource"])(
    "shows only paths, not redundant source descriptions, when completing %s", (command) => {
      const source = `\\input{chapters/prior.tex}\n\\${command}{fi`;
      const result = complete(source, true, {
        ...index,
        files: ["figures/result.pdf", "refs.bib"].map((label) => ({ label, kind: "text" as const, detail: "Project file", source: "Project" }))
      })!;
      expect(result.options.length).toBeGreaterThan(0);
      expect(result.options.every((entry) => entry.detail === undefined)).toBe(true);
      expect(result.options.every((entry) => entry.type === "text")).toBe(true);
    }
  );

  it.each(["figure", "itemize", "equation"])("completes a partially typed end inside a known %s environment", (name) => {
    const partial = name.slice(0, 3);
    let state = EditorState.create({ doc: `\\begin{${name}}\nText\n\\end{${partial}}`, extensions: [latexLanguage] });
    const to = state.doc.length - 1;
    const result = latexCompletions(new CompletionContext(state, to, false), t, {
      ...index, environments: [{ label: name, kind: "keyword", detail: "Environment" }]
    })!;
    expect(result).not.toBeNull();
    const option = result.options.find((entry) => entry.label === name)!;
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, result.from, to);
    expect(state.doc.toString()).toBe(`\\begin{${name}}\nText\n\\end{${name}}`);
  });

  it("does not complete inside literal source, but resumes after an inline percent delimiter", () => {
    expect(complete(String.raw`\begin{lstlisting}
\noind`)).toBeNull();
    expect(complete(String.raw`\begin{alltt}
\noind`)).toBeNull();
    expect(complete(String.raw`\verb|%| \noind`)?.options.some((entry) => entry.label === "\\noindent")).toBe(true);
  });

  it("builds local command snippets with optional arguments and ignores literal examples", () => {
    const source = String.raw`\newcommand{\note}[2][blue]{#2}
\NewDocumentCommand{\demo}{O{red} m}{#2}
\begin{verbatim}
\newcommand{\fake}[1]{#1}
\end{verbatim}
\not`;
    let state = EditorState.create({ doc: source, extensions: [latexLanguage] });
    const result = latexCompletions(new CompletionContext(state, state.doc.length, true), t, index)!;
    const note = result.options.find((entry) => entry.label === "\\note")!;
    expect(result.options.some((entry) => entry.label === "\\fake")).toBe(false);
    expect(typeof note.apply).toBe("function");
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (note.apply as Exclude<Completion["apply"], string | undefined>)(view, note, result.from, state.doc.length);
    expect(state.doc.toString()).toBe(source.slice(0, source.lastIndexOf("\\not")) + String.raw`\note[]{}`);

    const demoSource = source.slice(0, source.lastIndexOf("\\not")) + String.raw`\dem`;
    state = EditorState.create({ doc: demoSource, extensions: [latexLanguage] });
    const demoResult = latexCompletions(new CompletionContext(state, state.doc.length, true), t, index)!;
    const demo = demoResult.options.find((entry) => entry.label === "\\demo")!;
    (demo.apply as Exclude<Completion["apply"], string | undefined>)(view, demo, demoResult.from, state.doc.length);
    expect(state.doc.toString()).toBe(demoSource.slice(0, demoSource.lastIndexOf("\\dem")) + String.raw`\demo[]{}`);
  });

  it("recognizes project symbols in live source without waiting for the server index", () => {
    const state = EditorState.create({ doc: `${sharedSource}\n\\team`, extensions: [latexLanguage] });
    const options = latexCompletions(new CompletionContext(state, state.doc.length, false), t, null)!.options;
    expect(options.map((item) => item.label)).toEqual(expect.arrayContaining(["\\teamargmax", "\\teamabs", "\\team_expl:n"]));
    for (const label of ["\\commentfake", "\\literalfake", "\\inlinefake"]) {
      expect(options.map((item) => item.label)).not.toContain(label);
    }

    const environments = complete(`${sharedSource}\n\\begin{team`, true, { ...index, environments: [] })!.options.map((item) => item.label);
    expect(environments).toEqual(expect.arrayContaining(["teamdiscussion", "team:proof", "team.proof", "teamclaim"]));
    expect(complete(`${sharedSource}\n\\documentclass{team`, true, { ...index, classes: [] })!.options.map((item) => item.label)).toContain("teamclass");
    expect(complete(`${sharedSource}\n\\cite{team`)!.options.map((item) => item.label)).toEqual(["teammanual"]);
  });

  it("prefers the latest local argument shape over stale project completion data", () => {
    const source = String.raw`\newcommand{\teamnote}[2][blue]{#2}
\teamn`;
    let state = EditorState.create({ doc: source, extensions: [latexLanguage] });
    const result = latexCompletions(new CompletionContext(state, state.doc.length, true), t, {
      ...index, commands: [{ label: "\\teamnote", detail: "Project command", kind: "function", source: "main.tex", apply: "\\teamnote{${1}}" }]
    })!;
    const option = result.options.find((item) => item.label === "\\teamnote")!;
    const view = { get state() { return state; }, dispatch(spec: TransactionSpec) { state = state.update(spec).state; } } as unknown as EditorView;
    (option.apply as Exclude<Completion["apply"], string | undefined>)(view, option, result.from, state.doc.length);
    expect(state.doc.toString()).toBe(source.slice(0, source.lastIndexOf("\\teamn")) + String.raw`\teamnote[]{}`);
  });

  it("does not flatten the full document for symbol extraction while typing prose", () => {
    const state = EditorState.create({ doc: "Ordinary prose without a completion context." });
    const flatten = vi.spyOn(state.doc, "toString");
    expect(latexCompletions(new CompletionContext(state, state.doc.length, false), t, index)).toBeNull();
    expect(flatten).not.toHaveBeenCalled();
    flatten.mockRestore();
  });

  it.each([
    [String.raw`\includegraphics[width={0.4\textwidth}]{fig`, "figure.png"],
    ["\\includegraphics[width={0.4\\textwidth}]\n{fig", "figure.png"],
    ["\\includegraphics[width={0.4\\textwidth}] % note\n  {fig", "figure.png"],
    [String.raw`\usepackage[opt={x[y]}]{amsmath, ams`, "amssymb"],
    [String.raw`\documentclass[opt={x[y]}]{arti`, "article"],
    [String.raw`\begin{fig`, "figure"]
  ])("preserves candidate sources with structural context in %s", (source, expected) => {
    expect(complete(source)?.options.map((option) => option.label)).toContain(expected);
  });

  it.each([String.raw`% comment \noind`, String.raw`\lstinline{\noind`, String.raw`\\noind`])(
    "does not offer command completions in %s", (source) => {
      expect(complete(source)).toBeNull();
    }
  );

  it("keeps math command completions available", () => {
    expect(complete(String.raw`$\alph`)?.options.some((option) => option.label === "\\alpha")).toBe(true);
  });

  it("invalidates cached key suggestions when a TeX comment begins", () => {
    for (const source of [String.raw`\cite{pap`, String.raw`\ref{fig`, String.raw`\usepackage{ams`]) {
      const result = complete(source)!;
      expect(result.validFor.test("word%")).toBe(false);
    }
    expect(complete("\\cite{pap% comment")).toBeNull();
  });

  it("updates cursor classification after editing without carrying an earlier comment context", () => {
    let state = EditorState.create({ doc: String.raw`% \noind`, extensions: [latexLanguage] });
    expect(latexCompletions(new CompletionContext(state, state.doc.length, true), t, index)).toBeNull();
    state = state.update({ changes: { from: 0, to: 2 } }).state;
    expect(latexCompletions(new CompletionContext(state, state.doc.length, true), t, index)?.options.some((entry) => entry.label === "\\noindent")).toBe(true);
  });

  it("reuses cached project completion arrays across triggers, refreshes on locale change, and skips lookup in prose", () => {
    const prose = EditorState.create({ doc: "Ordinary prose", extensions: [latexLanguage] });
    const spyT = vi.fn(((key: string) => key) as unknown as typeof t) as unknown as typeof t;
    expect(latexCompletions(new CompletionContext(prose, prose.doc.length, false), spyT, index)).toBeNull();
    expect(spyT).not.toHaveBeenCalled();

    const first = EditorState.create({ doc: "\\cite{", extensions: [latexLanguage] });
    const second = EditorState.create({ doc: "Intro\n\\cite{", extensions: [latexLanguage] });
    const firstResult = latexCompletions(new CompletionContext(first, first.doc.length, false), t, index);
    const secondResult = latexCompletions(new CompletionContext(second, second.doc.length, false), t, index);
    expect(firstResult?.options).toBe(secondResult?.options);

    let prefix = "en:";
    const dynamicT = ((key: string) => `${prefix}${key}`) as unknown as typeof t;
    const beforeLocale = latexCompletions(new CompletionContext(first, first.doc.length, false), dynamicT, index);
    prefix = "zh:";
    const afterLocale = latexCompletions(new CompletionContext(first, first.doc.length, false), dynamicT, index);
    expect(afterLocale?.options).not.toBe(beforeLocale?.options);
  });
});
