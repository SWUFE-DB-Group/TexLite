import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractLatexSymbols } from "../src/shared/latexSymbols.js";

const source = readFileSync(new URL("./fixtures/latex/completion-symbols.tex", import.meta.url), "utf8");

describe("shared LaTeX completion symbols", () => {
  it("preserves command argument shapes and avoids snippets for unsupported xparse forms", () => {
    const { commands } = extractLatexSymbols(source);
    expect(commands.find((item) => item.label === "\\teamnote")).toMatchObject({ apply: "\\teamnote[${1}]{${2}}" });
    expect(commands.find((item) => item.label === "\\teamformat")).toMatchObject({ apply: "\\teamformat[${1}]{${2}}" });
    expect(commands.find((item) => item.label === "\\teamprimitive")).toMatchObject({ apply: "\\teamprimitive{${1}}{${2}}" });
    expect(commands.find((item) => item.label === "\\teamstar")).toBeDefined();
    expect(commands.find((item) => item.label === "\\teamstar")?.apply).toBeUndefined();
    expect(commands.map((item) => item.label)).toEqual(expect.arrayContaining(["\\teamargmax", "\\teamabs", "\\team_expl:n"]));
  });

  it("collects environments, packages, classes, and concrete reference definitions", () => {
    const symbols = extractLatexSymbols(source);
    expect(symbols.environments.map((item) => item.label)).toEqual(["teamdiscussion", "team:proof", "team.proof", "teamclaim"]);
    expect(symbols.packages.map((item) => item.label)).toEqual(["teamstyle", "localtools"]);
    expect(symbols.classes.map((item) => item.label)).toEqual(["teamclass"]);
    expect(symbols.labels.map((item) => item.label)).toEqual(["sec:team"]);
    expect(symbols.hypertargets.map((item) => item.label)).toEqual(["team-anchor"]);
    expect(symbols.citations.map((item) => item.label)).toEqual(["teammanual"]);
    expect(symbols.files.map((item) => item.label)).toEqual(["chapters/intro"]);
  });

  it("ignores comments and literal examples, including inline percent delimiters", () => {
    const symbols = extractLatexSymbols(source);
    const labels = Object.values(symbols).flat().map((item) => item.label);
    for (const label of [
      "\\commentfake", "\\literalfake", "\\inlinefake", "literalfakeenv", "literal-label", "literal-bibitem", "sec:#1", "old-use"
    ]) expect(labels).not.toContain(label);
    expect(symbols.commands.find((item) => item.label === "\\afterverb")).toMatchObject({ apply: "\\afterverb{${1}}" });
  });

  it("returns fresh source-neutral results without built-in commands", () => {
    const first = extractLatexSymbols(source);
    first.commands[0].source = "Current file";
    const second = extractLatexSymbols(source);
    expect(Object.values(second).flat().every((item) => item.source === undefined)).toBe(true);
    expect(second.commands.map((item) => item.label)).not.toContain("\\noindent");
    expect(second.commands.filter((item) => item.label === "\\textbf")).toHaveLength(1);
  });

  it("preserves declaration precedence and avoids re-parsing redefined declaration commands", () => {
    const sample = [
      "\\def\\shared#1{#1}",
      "\\newcommand{\\shared}[2][opt]{#1 #2}",
      "\\newtheorem{claimenv}{Claim}",
      "\\newenvironment{boxenv}{}{}",
      "\\renewcommand{\\newcommand}[1]{#1}\\notadef",
      "\\\\newcommand{\\escapedcmd}{1}",
      "\\\\NewDocumentCommand{\\escapedxparse}{m}{#1}",
      "\\\\\\newcommand{\\afterbreak}[1]{#1}",
      "\\NewDocumentCommand{\\realxparse}{m}{#1}"
    ].join("\n");
    const symbols = extractLatexSymbols(sample);
    expect(symbols.commands.find((item) => item.label === "\\shared")).toMatchObject({
      detail: "Project command (2 arguments)",
      apply: "\\shared[${1}]{${2}}"
    });
    expect(symbols.commands.map((item) => item.label)).toContain("\\newcommand");
    expect(symbols.commands.map((item) => item.label)).not.toContain("\\notadef");
    expect(symbols.commands.map((item) => item.label)).not.toContain("\\escapedcmd");
    expect(symbols.commands.map((item) => item.label)).not.toContain("\\escapedxparse");
    expect(symbols.commands.find((item) => item.label === "\\afterbreak")).toMatchObject({ apply: "\\afterbreak{${1}}" });
    expect(symbols.commands.find((item) => item.label === "\\realxparse")).toMatchObject({ apply: "\\realxparse{${1}}" });
    expect(symbols.environments.map((item) => item.label)).toEqual(["boxenv", "claimenv"]);
  });

  it("stays linear on long masked comments and repeated unclosed declarations", () => {
    const hugeComment = `% ${"x".repeat(100_000)}\n`;
    const adversarial = [
      `\\newcommand${hugeComment}not-a-command`,
      `\\usepackage[${"\\usepackage[".repeat(2_000)}]${" ".repeat(20_000)}x`,
      "\\NewDocumentCommand{".repeat(3_000),
      "\\NewDocumentCommand{\\broken}{".repeat(3_000),
      "\\input{".repeat(3_000),
      "\\newenvironment{".repeat(3_000),
      "\\newcommand{\\recovered}[1]{#1}",
      "\\NewDocumentCommand{\\xrecovered}{O{1} m}{#1 #2}",
      "\\usepackage{amsmath}",
      "\\input{sections/final}"
    ].join("\n");
    const started = performance.now();
    const symbols = extractLatexSymbols(adversarial);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(symbols.commands.find((item) => item.label === "\\recovered")).toMatchObject({ apply: "\\recovered{${1}}" });
    expect(symbols.commands.find((item) => item.label === "\\xrecovered")).toMatchObject({ apply: "\\xrecovered[${1}]{${2}}" });
    expect(symbols.packages.map((item) => item.label)).toContain("amsmath");
    expect(symbols.files.map((item) => item.label)).toContain("sections/final");
  });

  it("keeps invalid macro arities as bare completions and accepts nine arguments", () => {
    const { commands } = extractLatexSymbols([
      "\\newcommand{\\overflow}[4294967296]{x}",
      "\\newcommand{\\invalid}[10][x]{x}",
      "\\newcommand{\\maximum}[9][x]{#9}"
    ].join("\n"));
    expect(commands.map((item) => item.label)).toEqual(["\\overflow", "\\invalid", "\\maximum"]);
    for (const command of commands.slice(0, 2)) {
      expect(command.apply).toBeUndefined();
      expect(command.detail).toBe("Project command");
    }
    expect(commands[2].apply).toBe("\\maximum[${1}]{${2}}{${3}}{${4}}{${5}}{${6}}{${7}}{${8}}{${9}}");
  });

  it("shares nested xparse defaults and keeps interleaved file and package lookups independent", () => {
    const depth = 3000;
    const nested = "\\NewDocumentCommand{\\outer}{O{".repeat(depth)
      + "\\NewDocumentCommand{\\inner}{m}{#1}" + "}m}".repeat(depth);
    const mixed = "\\usepackage[\\input{a}".repeat(depth) + "]{" + " ".repeat(100_000);
    const symbols = extractLatexSymbols(nested + mixed);
    expect(symbols.commands.map((item) => item.apply)).toEqual(["\\outer[${1}]{${2}}", "\\inner{${1}}"]);
    expect(symbols.files.map((item) => item.label)).toEqual(["a"]);
    expect(symbols.packages).toEqual([]);
  });
});
