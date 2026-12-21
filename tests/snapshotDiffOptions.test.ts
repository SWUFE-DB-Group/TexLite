import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseSnapshotDiffOptions } from "../src/shared/snapshotDiff";
import { checkSnapshotDiffIncludePaths, renderSnapshotDiff, snapshotDiffMarkupArgs } from "../src/server/snapshotDiff";
import { createTestConfig } from "./helpers/testConfig";

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

it("leaves automatic figure markup to latexdiff and preserves the default formula detail", () => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style: "UNDERLINE" })!))
    .toEqual(["--type=UNDERLINE", "--math-markup=coarse"]);
});

it("passes explicitly selected markup modes independently", () => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style: "CFONT", graphicsMarkup: "both", mathMarkup: "whole" })!))
    .toEqual(["--type=CFONT", "--math-markup=whole", "--graphics-markup=both"]);
  expect(parseSnapshotDiffOptions({ mathMarkup: false })).toBeNull();
  expect(parseSnapshotDiffOptions({ graphicsMarkup: null })).toBeNull();
});

it.each(["FONTSTRIKE", "BOLD"])("passes the supported %s style name directly to latexdiff", (style) => {
  expect(snapshotDiffMarkupArgs(parseSnapshotDiffOptions({ style })!)).toContain(`--type=${style}`);
});

it.each(["LUAUNDERLINE", "PDFCOMMENT", "CHANGEBAR", "INVISIBLE"])("rejects %s outside the supported styles", (style) => {
  expect(parseSnapshotDiffOptions({ style })).toBeNull();
});

it.each([
  "\\verbatiminput[\n]{../../../../etc/passwd}",
  "\\verbatiminput*[\nopt=1\n]\n{ ../secret }",
  "\\verbatiminput[a\\]{../../../../etc/passwd}",
  "\\verbatiminput[a\\[b\\]{../../../../etc/passwd}",
  "\\lstinputlisting[language=C,\nfirstline=1]{../secret.c}",
  "\\lstinputlisting[caption={[nested]\n}]{../secret.py}",
  "\\lstinputlisting[a\\]b]{../secret.py}",
  "\\input{a{b/../../../etc/passwd}",
  "\\input{ ../secret.tex }",
  "\\import{/etc/}{passwd}",
  "\\subimport{..}{secret}",
  "\\input{~/secret}"
])("rejects external include escape payload: %s", (source) => {
  expect(() => checkSnapshotDiffIncludePaths(source, "main.tex")).toThrow(
    expect.objectContaining({ statusCode: 422, code: "HISTORY_DIFF_EXTERNAL_INCLUDE" })
  );
});

it("allows safe relative includes including multiline options followed by macros with colons", () => {
  const safe = [
    "\\input{chapters/intro.tex}",
    "\\lstinputlisting[language=Python,\ncaption={[fig]\n}]{scripts/demo.py}",
    "\\newcommand{\\site}[1]{https://example.com/#1}",
    "\\subimport{sections/}{part1}"
  ].join("\n");
  expect(() => checkSnapshotDiffIncludePaths(safe, "main.tex")).not.toThrow();
});

it("hides unchecked non-text assets from latexdiff --flatten and restores them before latexmk", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-diff-stash-"));
  tempDirs.push(root);
  const binDir = path.join(root, "bin");
  const diffRoot = path.join(root, "diff");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(diffRoot, "old"), { recursive: true });
  fs.mkdirSync(path.join(diffRoot, "new"), { recursive: true });

  const oldTex = "\\documentclass{article}\\begin{document}old\\end{document}\n";
  const newTex = "\\documentclass{article}\\begin{document}new\\end{document}\n";
  const fakePngPayload = "\\verbatiminput{../../../../etc/passwd}\n";
  fs.writeFileSync(path.join(diffRoot, "old", "main.tex"), oldTex);
  fs.writeFileSync(path.join(diffRoot, "new", "main.tex"), newTex);
  fs.writeFileSync(path.join(diffRoot, "old", "payload.png"), fakePngPayload);
  fs.writeFileSync(path.join(diffRoot, "new", "payload.png"), fakePngPayload);

  const observationsPath = path.join(root, "observations.json");
  const latexdiffScript = [
    "#!/usr/bin/env node",
    "import fs from \"node:fs\";",
    "import path from \"node:path\";",
    `const obs = ${JSON.stringify(observationsPath)};`,
    "const oldMain = process.argv.at(-2);",
    "const newMain = process.argv.at(-1);",
    "fs.writeFileSync(obs, JSON.stringify({",
    "  oldPngVisibleToLatexdiff: fs.existsSync(path.join(path.dirname(oldMain), \"payload.png\")),",
    "  newPngVisibleToLatexdiff: fs.existsSync(path.join(path.dirname(newMain), \"payload.png\"))",
    "}));",
    "process.stdout.write(fs.readFileSync(newMain, \"utf8\"));"
  ].join("\n");
  const fakeLatexdiff = path.join(binDir, process.platform === "win32" ? "latexdiff.mjs" : "latexdiff");
  fs.writeFileSync(fakeLatexdiff, latexdiffScript);
  fs.chmodSync(fakeLatexdiff, 0o700);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "latexdiff.cmd"), `@echo off\r\n"${process.execPath}" "${fakeLatexdiff}" %*\r\n`);
  }

  const latexmkScript = [
    "#!/usr/bin/env node",
    "import fs from \"node:fs\";",
    "import path from \"node:path\";",
    `const obsPath = ${JSON.stringify(observationsPath)};`,
    "const obs = JSON.parse(fs.readFileSync(obsPath, \"utf8\"));",
    "obs.newPngVisibleToLatexmk = fs.existsSync(path.join(process.cwd(), \"payload.png\"));",
    "fs.writeFileSync(obsPath, JSON.stringify(obs));",
    "const outDir = process.argv.find((arg) => arg.startsWith(\"-outdir=\")).slice(\"-outdir=\".length);",
    "fs.mkdirSync(outDir, { recursive: true });",
    "fs.writeFileSync(path.join(outDir, \"main.pdf\"), \"%PDF-1.4\\n\");"
  ].join("\n");
  const fakeLatexmkMjs = path.join(binDir, "fake-latexmk.mjs");
  fs.writeFileSync(fakeLatexmkMjs, latexmkScript);
  fs.chmodSync(fakeLatexmkMjs, 0o700);
  const fakeLatexmk = process.platform === "win32"
    ? path.join(binDir, "fake-latexmk.cmd")
    : fakeLatexmkMjs;
  if (process.platform === "win32") {
    fs.writeFileSync(fakeLatexmk, `@echo off\r\n"${process.execPath}" "${fakeLatexmkMjs}" %*\r\n`);
  }

  vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
  const config = createTestConfig(root, { latexmk: fakeLatexmk, allowedEngines: ["pdflatex"] });
  const before = {
    files: {
      "main.tex": { size: oldTex.length, textContent: true },
      "payload.png": { size: fakePngPayload.length, textContent: false }
    },
    settings: { mainFile: "main.tex", engine: "pdflatex" as const, latexmkrc: null }
  };
  const after = {
    files: {
      "main.tex": { size: newTex.length, textContent: true },
      "payload.png": { size: fakePngPayload.length, textContent: false }
    },
    settings: { mainFile: "main.tex", engine: "pdflatex" as const, latexmkrc: null }
  };

  let oldPngVisibleToSupply = false;
  const pdf = await renderSnapshotDiff(
    config, diffRoot, before, after, parseSnapshotDiffOptions({})!, new AbortController().signal,
    async () => {
      oldPngVisibleToSupply = fs.existsSync(path.join(diffRoot, "old", "payload.png"));
    }
  );
  expect(pdf.toString("utf8")).toBe("%PDF-1.4\n");
  expect(oldPngVisibleToSupply).toBe(true);
  expect(JSON.parse(fs.readFileSync(observationsPath, "utf8"))).toEqual({
    oldPngVisibleToLatexdiff: false,
    newPngVisibleToLatexdiff: false,
    newPngVisibleToLatexmk: true
  });
});
