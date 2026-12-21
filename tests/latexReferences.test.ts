import { describe, expect, it } from "vitest";
import { findBibtexEntryKeys } from "../src/shared/bibtexReferences.js";
import { latexOpaqueContextAt, maskLatexLiteralContent } from "../src/shared/latexLiterals.js";
import {
  findLatexBibliographyFiles,
  findLatexReferenceCompletion,
  findLatexReferenceCompletionForCommand,
  findLatexReferenceDefinitions,
  findLatexReferences,
  findLatexSourceIncludes,
  lineAndColumnAt
} from "../src/shared/latexReferences.js";

describe("LaTeX reference lexer", () => {
  it("ignores literal brackets in single-command completion", () => {
    const source = "\\cite[\\verb|]|]{foo";
    expect(findLatexReferenceCompletionForCommand(source, 5, "cite")).toEqual({ from: source.length - 3, query: "foo" });
  });

  it("keeps single keys intact and separates named hyperlink anchors from labels", () => {
    const source = String.raw`\label{a}\label{a,b}\hypertarget{a,b}{Anchor}
\ref{a,b}\hyperref[a,b]{Label}\hyperlink{a,b}{Anchor}\cref{a,b}\cite{a,b}`;
    expect(findLatexReferences(source).map(({ kind, key }) => [kind, key])).toEqual([
      ["label", "a,b"], ["label", "a,b"], ["hypertarget", "a,b"],
      ["label", "a"], ["label", "b"], ["citation", "a"], ["citation", "b"]
    ]);
    expect(findLatexReferenceDefinitions(source, "label").map(({ key }) => key)).toEqual(["a", "a,b"]);
    expect(findLatexReferenceDefinitions(source, "hypertarget").map(({ key }) => key)).toEqual(["a,b"]);
    expect(findLatexReferenceCompletion(String.raw`\ref{a,b`, "label")?.query).toBe("a,b");
    expect(findLatexReferenceCompletion(String.raw`\cref{a,b`, "label")?.query).toBe("b");
  });

  it("finds individual citation and label keys while ignoring comments", () => {
    const source = String.raw`% \cite{ignored}
See \citep[see][p. 4]{smith2025, doe2024} and \cref{fig:result, tab:summary}.`;

    const references = findLatexReferences(source);
    expect(references).toEqual([
      expect.objectContaining({ kind: "citation", command: "citep", key: "smith2025" }),
      expect.objectContaining({ kind: "citation", command: "citep", key: "doe2024" }),
      expect.objectContaining({ kind: "label", command: "cref", key: "fig:result" }),
      expect.objectContaining({ kind: "label", command: "cref", key: "tab:summary" })
    ]);

    for (const reference of references) {
      expect(source.slice(reference.from, reference.to)).toBe(reference.key);
    }
    const keyFrom = source.indexOf("doe2024");
    expect(references[1]).toMatchObject({ kind: "citation", key: "doe2024", from: keyFrom, to: keyFrom + "doe2024".length });
  });

  it("treats comments between citation keys as trivia rather than part of a key", () => {
    const source = String.raw`\cite{paper,% an explanatory comment
  other}`;
    expect(findLatexReferences(source).map((reference) => reference.key)).toEqual(["paper", "other"]);
  });

  it("finds source labels, in-file bibliography items, and BibTeX definitions", () => {
    const source = String.raw`% \label{ignored}
\section{Result}\label{sec:result}
\begin{thebibliography}{1}
\bibitem[Manual]{manual2026} Manual entry.
\end{thebibliography}`;
    const labels = findLatexReferenceDefinitions(source, "label");
    const bibitems = findLatexReferenceDefinitions(source, "citation");
    const bibtex = findLatexReferenceDefinitions(String.raw`% @article{ignored,
@article{smith2025,
  title = {A paper}
}
@string{ignored = "not a citation"}`, "citation", true);

    expect(labels).toEqual([expect.objectContaining({ key: "sec:result", source: "label", command: "label" })]);
    expect(bibitems).toEqual([expect.objectContaining({ key: "manual2026", source: "bibitem", command: "bibitem" })]);
    expect(bibtex).toEqual([expect.objectContaining({ key: "smith2025", source: "bibtex", command: "bibtex" })]);
  });

  it("finds nested and multi-key commands without consuming their outer arguments", () => {
    const source = [
      "\\caption[See \\citep{nested}]{Text \\cite{caption}}",
      "\\citep[see \\cite{note}]{outer}",
      "\\crefrange{eq:first}{eq:last} \\Cref{fig:a, fig:b}",
      "\\cites[see]{alpha}[also]{beta,gamma}"
    ].join("\n");

    expect(findLatexReferences(source).map((reference) => [reference.kind, reference.command, reference.key])).toEqual([
      ["citation", "citep", "nested"],
      ["citation", "cite", "caption"],
      ["citation", "cite", "note"],
      ["citation", "citep", "outer"],
      ["label", "crefrange", "eq:first"],
      ["label", "crefrange", "eq:last"],
      ["label", "Cref", "fig:a"],
      ["label", "Cref", "fig:b"],
      ["citation", "cites", "alpha"],
      ["citation", "cites", "beta"],
      ["citation", "cites", "gamma"]
    ]);
  });

  it("excludes macro parameters from definition targets while retaining fixed keys", () => {
    const source = String.raw`\newcommand{\figlabel}[1]{\label{fig:#1}}
\newcommand{\nested}[1]{\newcommand{\inner}[1]{\hypertarget{target:##1}{Text}}}
\newcommand{\manual}[1]{\bibitem{manual:#1} Text}
\newcommand{\fixed}{\label{fig:fixed}}
\label{fig:real}
\label{literal:\#1}
\bibitem{manual:real} Text`;

    expect(findLatexReferenceDefinitions(source, "label").map((entry) => entry.key))
      .toEqual(["fig:fixed", "fig:real", String.raw`literal:\#1`]);
    expect(findLatexReferenceDefinitions(source, "hypertarget")).toEqual([]);
    expect(findLatexReferenceDefinitions(source, "citation").map((entry) => entry.key))
      .toEqual(["manual:real"]);
  });

  it("does not treat citation-style configuration commands as citation keys", () => {
    const source = String.raw`\citestyle{authoryear}
\setcitestyle{round}
\AtEveryCite{\emph{setup}}
\DeclareCiteCommand{\smartcite}{}{}{}
\citetext{See \cite{nested-key}} and \citeauthor{author-key}.`;

    expect(findLatexReferences(source).map((reference) => [reference.command, reference.key])).toEqual([
      ["cite", "nested-key"],
      ["citeauthor", "author-key"]
    ]);
  });

  it("shares reference completion contexts with navigation", () => {
    const range = String.raw`\crefrange{fig:before}{fig:af`;
    const vpageref = String.raw`\vpageref[on the next page]{sec:res`;
    const hyperref = String.raw`\hyperref[tab:sum`;

    expect(findLatexReferenceCompletion(range, "label")).toEqual({
      from: range.lastIndexOf("fig:af"),
      query: "fig:af"
    });
    expect(findLatexReferenceCompletion(vpageref, "label")).toEqual({
      from: vpageref.lastIndexOf("sec:res"),
      query: "sec:res"
    });
    expect(findLatexReferenceCompletion(hyperref, "label")).toEqual({
      from: hyperref.lastIndexOf("tab:sum"),
      query: "tab:sum"
    });
    expect(findLatexReferenceCompletion(String.raw`\href{https://example.test}`, "label")).toBeNull();
  });

  it("does not offer citation completion for citation-style configuration commands", () => {
    expect(findLatexReferenceCompletion(String.raw`\setcitestyle{auth`, "citation")).toBeNull();
    expect(findLatexReferenceCompletion(String.raw`\citep{auth`, "citation")).toEqual({ from: 7, query: "auth" });
  });

  it("ignores reference-shaped text in comments and literal TeX forms", () => {
    const source = [
      "% \\cite{commented}",
      "\\verb|\\cite{inline}|",
      "\\lstinline|\\ref{listing}|",
      "\\begin{verbatim}",
      "\\cite{verbatim}",
      "\\label{verbatim-label}",
      "\\end{verbatim}",
      "\\begin{Verbatim}",
      "\\ref{fancyvrb}",
      "\\end{Verbatim}",
      "\\begin{minted}{tex}",
      "\\cite{minted}",
      "\\end{minted}",
      "\\cite{real}\\label{real-label}\\hyperref[real-label]{Jump}",
      "\\href{https://example.test}{not-a-label}"
    ].join("\n");

    expect(findLatexReferences(source).map((reference) => reference.key)).toEqual(["real", "real-label"]);
    expect(findLatexReferenceDefinitions(source, "label").map((definition) => definition.key)).toEqual(["real-label"]);
    expect(findLatexReferenceDefinitions([
      "@comment{ @article{fake, title = {Nope}} }",
      "@string{value = \"@article{alsofake, title = {Nope}}\"}",
      "@preamble{\"@book{preamblefake, title = {Nope}}\"}",
      "% @article{commented, title = {Nope}}",
      "@article{real, title = {A real entry}}"
    ].join("\n"), "citation", true).map((definition) => definition.key)).toEqual(["real"]);
  });

  it("keeps scanning BibTeX after quotes and percent signs inside braced values", () => {
    const source = [
      "% @article{top-level-comment, title = {Ignored}}",
      "@article{quoted-value,",
      "  title = {\"quoted},",
      "  url = {https://example.com/%20},",
      "}",
      "@article{after-braced-value, title = {Still visible}}",
      "@book(parenthesized,",
      "  title = {A title with ) and \"quotes},",
      "  note = \"A quoted ) value\"",
      ")"
    ].join("\n");

    expect(findLatexReferenceDefinitions(source, "citation", true).map((definition) => definition.key)).toEqual([
      "quoted-value",
      "after-braced-value",
      "parenthesized"
    ]);
  });

  it("protects quoted-value braces when finding parenthesized BibTeX entry boundaries", () => {
    const entries = [
      String.raw`@misc(simple, title="A {"} B")`,
      String.raw`@misc(nested, title="A {{"})} B", note={After the quote})`,
      String.raw`@misc(escaped, title="Bj{\"o}rn and \"quoted\" text")`,
      String.raw`@misc{following, title={Next entry}}`
    ];
    const source = entries.join("\n");
    const indexed = findBibtexEntryKeys(source);
    expect(indexed.map((entry) => entry.key)).toEqual(["simple", "nested", "escaped", "following"]);
    expect(indexed.map((entry) => source.slice(entry.entryFrom, entry.entryTo))).toEqual(entries);
    expect(findLatexReferenceDefinitions(source, "citation", true).map((entry) => entry.key))
      .toEqual(indexed.map((entry) => entry.key));
  });

  it("skips unpaired braces in BibTeX comments when finding entry boundaries", () => {
    const source = [
      "@article{commented,",
      "  title = {Hello},",
      "  % } comment with a closing brace",
      "  year = {2024}",
      "}",
      "@article{opened,",
      "  title = {World},",
      "  % { comment with an opening brace",
      "  year = {2025}",
      "}",
      "@article(parenthesized,",
      "  title = {Paren}, % ) comment",
      "  year = {2026}",
      ")"
    ].join("\n");
    expect(findBibtexEntryKeys(source).map((entry) => entry.key))
      .toEqual(["commented", "opened", "parenthesized"]);
  });

  it("uses TeX's raw inline verb delimiters before scanning later references", () => {
    const percentDelimiter = String.raw`\verb%literal% \cite{after-percent}`;
    const backslashBeforeDelimiter = String.raw`\verb|a\| \cite{after-pipe}`;
    expect(findLatexReferences(percentDelimiter).map((reference) => reference.key)).toEqual(["after-percent"]);
    expect(findLatexReferences(backslashBeforeDelimiter).map((reference) => reference.key)).toEqual(["after-pipe"]);
  });

  it("keeps literal-environment state across a long source prefix", () => {
    const source = [
      "\\begin{verbatim}",
      "x".repeat(4_096),
      "\\cite{not-a-reference}",
      "\\end{verbatim}",
      "\\cite{real-reference}"
    ].join("\n");

    expect(findLatexReferences(source).map((reference) => reference.key)).toEqual(["real-reference"]);
  });

  it("extracts source and bibliography dependencies from ordinary document commands", () => {
    const source = [
      "\\input{chapters/intro}",
      "\\import{appendix}{proof.tex}",
      "\\bibliography{references, extra}",
      "\\addbibresource[datatype=bibtex]{library.bib}"
    ].join("\n");

    expect(findLatexSourceIncludes(source).map((reference) => reference.path)).toEqual([
      "chapters/intro",
      "appendix/proof.tex"
    ]);
    expect(findLatexBibliographyFiles(source).map((reference) => reference.path)).toEqual([
      "references",
      "extra",
      "library.bib"
    ]);
  });

  it("supports common unbraced inputs and ignores comments inside path arguments", () => {
    const source = [
      "\\input chapters/intro",
      "\\input{appendices/% ignore this line",
      "proof}",
      "\\subinputfrom{appendices/}{supplement}",
      "\\bibliography{references, % explanatory comment",
      "  extra}",
      "\\addbibresource{library% line continuation",
      ".bib}"
    ].join("\n");

    const includes = findLatexSourceIncludes(source);
    expect(includes.map((reference) => reference.path)).toEqual([
      "chapters/intro",
      "appendices/proof",
      "appendices/supplement"
    ]);
    expect(source.slice(includes[1].from, includes[1].to)).toContain("% ignore this line");
    expect(includes[2]).toMatchObject({ command: "subinputfrom", directory: "appendices/" });
    expect(findLatexBibliographyFiles(source).map((reference) => reference.path))
      .toEqual(["references", "extra", "library.bib"]);
  });

  it("uses one-based source positions for navigation", () => {
    expect(lineAndColumnAt("first\nsecond\nthird", 6)).toEqual({ line: 2, column: 1 });
    expect(lineAndColumnAt("first\nsecond\nthird", 999)).toEqual({ line: 3, column: 6 });
  });

  it("preserves later references after many unclosed arguments and opaque literals", () => {
    const unclosedBrackets = "\\cite[ ".repeat(600);
    const unclosedBraces = "\\ref{ ".repeat(600);
    const source = `${unclosedBrackets}\n${unclosedBraces}\n\\verb|%| \\cite{after-verb}\n\\begin{verbatim}\n{\n\\end{verbatim}\n\\ref{after-verbatim}`;
    expect(findLatexReferences(source).map((reference) => reference.key)).toEqual([
      "after-verb",
      "after-verbatim"
    ]);
  });

  it("ignores references inside \\verb with command-name characters as delimiters", () => {
    for (const delimiter of ["|", ":", "-", "_", "1"]) {
      const source = `\\verb${delimiter}example \\ref{hidden}${delimiter} \\cite{outside}`;
      expect(findLatexReferences(source).map((reference) => reference.key)).toEqual(["outside"]);
      expect(maskLatexLiteralContent(source)).not.toContain("hidden");
      expect(maskLatexLiteralContent(source)).toContain("\\cite{outside}");
    }
  });

  it("still skips verbatim bodies after a long citation triggers the brace cache", () => {
    const longKeys = Array.from({ length: 60 }, (_, i) => `longcitationkey${i}`).join(", ");
    const source = `\\cite{${longKeys}}\n\n\\begin{verbatim}\n\\hyperref[hidden]{text}\n\\end{verbatim}\n\n\\ref{outside}`;
    const keys = findLatexReferences(source).map((reference) => reference.key);
    expect(keys).not.toContain("hidden");
    expect(keys).toContain("outside");
    expect(keys).toHaveLength(61);
  });

  it("masks repeated single-line and LF-only inline literals without rescanning to EOF", () => {
    const lfDoc = "\\verb|abc|\n".repeat(1_000);
    const maskedLf = maskLatexLiteralContent(lfDoc);
    expect(maskedLf).toBe("          \n".repeat(1_000));
    const singleLineDoc = "\\verb|abc| ".repeat(1_000);
    expect(maskLatexLiteralContent(singleLineDoc)).toBe("           ".repeat(1_000));
    const crlfVerbatim = "\\begin{verbatim}\r\nraw\r\n\\end{verbatim}\r\n\\cite{ok}";
    const maskedCrlf = maskLatexLiteralContent(crlfVerbatim);
    expect(maskedCrlf.length).toBe(crlfVerbatim.length);
    expect(maskedCrlf.endsWith("\r\n\\cite{ok}")).toBe(true);
    expect(maskedCrlf).not.toContain("raw");
  });

  it("keeps bracket caching exact after brace-protected brackets and very long optional arguments", () => {
    const source = [
      "\\cite[{[}]{short}",
      `\\cite[see % ${"x".repeat(9_000)}\n p. 5]{long}`,
      "\\cite[a {b [c} d]{after-brace}",
      "\\cite[see {\\cite[p. 2]{inner}}]{outer}"
    ].join("\n");
    expect(findLatexReferences(source).map((reference) => reference.key)).toEqual([
      "short",
      "long",
      "after-brace",
      "inner",
      "outer"
    ]);
  });

  it("handles long backslash runs and repeated unclosed citations in linear time", () => {
    const evenBackslashes = "\\\\".repeat(25_000);
    const evenSource = `${evenBackslashes}\\verb|secret| % comment`;
    const oddSource = `${evenBackslashes}\\\\verb|literal|`;
    const started = performance.now();
    const maskedEven = maskLatexLiteralContent(evenSource);
    const maskedOdd = maskLatexLiteralContent(oddSource);
    expect(latexOpaqueContextAt(evenSource, evenBackslashes.length + 7)).toBe("literal");
    expect(latexOpaqueContextAt(evenSource, evenSource.length)).toBe("comment");
    expect(latexOpaqueContextAt(oddSource, oddSource.length - 2)).toBeNull();
    expect(findLatexReferenceCompletion(`${"\\cite{".repeat(3_000)}target`, "citation")).toMatchObject({
      query: "target"
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(maskedEven).not.toContain("secret");
    expect(maskedOdd).toContain("literal");
  });

  it("skips nested dynamic paths without dropping static siblings or inventing root imports", () => {
    const depth = 3000;
    const input = "\\input{".repeat(depth) + "chapter" + "}".repeat(depth);
    const bib = "\\bibliography{".repeat(depth) + "refs" + "}".repeat(depth);
    expect(findLatexSourceIncludes(input).map(({ path }) => path)).toEqual(["chapter"]);
    expect(findLatexBibliographyFiles(bib).map(({ path }) => path)).toEqual(["refs"]);
    const source = "\\bibliography{one,\\choose{bad,alsoBad},two}\\import{\\dir{x}}{bad}\\import{}{ok}";
    expect(findLatexBibliographyFiles(source).map(({ path }) => path)).toEqual(["one", "two"]);
    expect(findLatexSourceIncludes(source).map(({ path }) => path)).toEqual(["ok"]);
  });

  it("preserves exact path ranges across leading, middle and trailing comments", () => {
    const source = "\\input{ % lead\n  folder/% middle\nfile.tex  % tail\n }";
    const [file] = findLatexSourceIncludes(source);
    expect(file.path).toBe("folder/file.tex");
    expect(source.slice(file.from, file.to)).toBe("folder/% middle\nfile.tex");
  });

  it("recovers nested inline literals on long unfinished lines and resets at newlines", () => {
    for (const opener of ["\\lstinline[", "\\mintinline{"]) {
      const prefix = opener.repeat(4000);
      const literal = opener === "\\lstinline[" ? "\\lstinline[a\\]b]|\\ref{hidden}|" : "\\mintinline{a\\}b}|\\ref{hidden}|";
      const source = prefix + literal + "\\ref{shown}\n\\ref{next}";
      expect(maskLatexLiteralContent(source)).toBe(prefix + " ".repeat(literal.length) + "\\ref{shown}\n\\ref{next}");
      expect(latexOpaqueContextAt(source, source.indexOf("hidden"))).toBe("literal");
      expect(findLatexReferences(source).map(({ key }) => key)).toEqual(["shown", "next"]);
    }
  });
});
