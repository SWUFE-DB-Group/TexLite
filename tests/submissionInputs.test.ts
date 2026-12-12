import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readSubmissionManifest, recordSubmissionInputs } from "../src/server/submissionPackage.js";

it("resolves mixed Windows recorder encodings and fails closed on ambiguous source names", async () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-recorder-"));
  try {
    const sourceDir = path.join(runRoot, "source");
    const outputDir = path.join(runRoot, "output");
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(outputDir);
    const sourcePaths = ["main.tex", "实验二报告.tex", "文献.bib"];
    const options = { runRoot, sourceDir, outputDir, sourcePaths, mainFile: "main.tex", latexmkrc: null };
    const record = async (name: Buffer) => {
      fs.writeFileSync(path.join(outputDir, "main.fls"), Buffer.concat([
        Buffer.from("PWD " + sourceDir + "\r\nINPUT ./main.tex\r\nINPUT ./"), name, Buffer.from(".tex\r\n")
      ]));
      await recordSubmissionInputs(options, true);
      return readSubmissionManifest(sourceDir, "main.tex");
    };
    fs.writeFileSync(path.join(outputDir, "main.fdb_latexmk"), '# Fdb version 4\r\n["bibtex main"]\r\n  "./文献.bib" 1 20 abc ""\r\n');
    const manifest = await record(Buffer.from("cab5d1e9b6feb1a8b8e6", "hex"));
    expect(manifest?.sources).toEqual([...sourcePaths].sort());
    sourcePaths.push("ʵ.tex", "实.tex");
    expect(await record(Buffer.from("cab5", "hex"))).toBeNull();
  } finally { fs.rmSync(runRoot, { recursive: true, force: true }); }
});
