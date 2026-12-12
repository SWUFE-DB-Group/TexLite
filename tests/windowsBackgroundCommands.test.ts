import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChktexService } from "../src/server/chktex.js";
import { openDatabase, type ProjectRow } from "../src/server/db.js";
import { ProjectGitService } from "../src/server/git.js";
import { HarperService } from "../src/server/harper.js";
import { inspectPdfFonts } from "../src/server/pdfFonts.js";
import { pdfToSource, sourceToPdf } from "../src/server/synctex.js";
import { TexcountService } from "../src/server/texcount.js";
import { createTestConfig } from "./helpers/testConfig.js";

const run = promisify(execFile);

// This console-subsystem executable acts as each tool without requiring TeX
// Live or a visible desktop. The control invocation below must detect an
// attached console when hiding is disabled.
const compileProbe = `
$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputType ConsoleApplication -OutputAssembly $env:TEXLITE_TEST_CONSOLE_EXE -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class ConsoleProbe {
  [DllImport("kernel32.dll")]
  private static extern uint GetConsoleCP();

  public static int Main(string[] args) {
    if (GetConsoleCP() != 0) {
      Console.Error.WriteLine("This process has an attached console.");
      return 19;
    }

    switch (args[0]) {
      case "--version": Console.WriteLine("console probe 1.0.0"); return 0;
      case "init": Directory.CreateDirectory(".git"); return 0;
      case "check-ref-format": return 0;
      case "symbolic-ref": Console.WriteLine("refs/heads/main"); return 0;
      case "status": return 0;
      case "log": return 128;
      case "lint": Console.WriteLine("[]"); return 0;
      case "-q":
        Console.In.ReadToEnd();
        Console.WriteLine("stdin|1|1|1|8|Test diagnostic");
        return 2;
      case "-total":
        Console.In.ReadToEnd();
        Console.WriteLine((Array.IndexOf(args, "-char") >= 0
          ? "__TEXLITE_TEXCOUNT_CHARS__|12" : "__TEXLITE_TEXCOUNT_WORDS__|3") + "|0|0|0|0|0|0");
        return 0;
      case "view": Console.WriteLine("Page:1\\nx:20\\ny:30"); return 0;
      case "edit": Console.WriteLine("Input:main.tex\\nLine:3\\nColumn:1"); return 0;
    }

    if (args[0].EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) {
      Console.WriteLine("name  type  encoding  emb sub uni object ID");
      Console.WriteLine("----  ----  --------  --- --- --- ---------");
      Console.WriteLine("CMR10 Type 1 Builtin yes no no 1 0");
      return 0;
    }
    return 7;
  }
}
'@
`;

describe.runIf(process.platform === "win32")("Windows background commands", () => {
  let root: string | undefined;
  let probe: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "texlite console test "));
    probe = path.join(root, "console probe.exe");
    // ConsoleApplication is supported by Windows PowerShell, not pwsh 7.
    const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(compileProbe, "utf16le").toString("base64")], {
      env: { ...process.env, TEXLITE_TEST_CONSOLE_EXE: probe }, windowsHide: true, timeout: 15_000
    });
    await fs.copyFile(probe, path.join(root, "pdffonts.exe"));
    await fs.copyFile(probe, path.join(root, "synctex.exe"));
    vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH ?? ""}`);
  }, 20_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (root) await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it("detects a console without windowsHide and succeeds with it", async () => {
    await expect(run(probe, ["--version"], { windowsHide: false, timeout: 5_000 }))
      .rejects.toMatchObject({ code: 19, stderr: expect.stringContaining("attached console") });
    await expect(run(probe, ["--version"], { windowsHide: true, timeout: 5_000 }))
      .resolves.toMatchObject({ stdout: expect.stringContaining("console probe 1.0.0") });
  });

  it("probes Git and runs local backup commands without a console", async () => {
    const config = createTestConfig(root!, { git: probe });
    const project: ProjectRow = {
      id: "paper", owner_id: "author", last_modified_by: null, name: "Paper", main_file: "main.tex", latexmkrc: null,
      engine: "xelatex", icon: null, icon_color: "slate", chktex_enabled: 0, tex_fmt_config: "", created_at: "", updated_at: ""
    };
    const db = openDatabase(config);
    try {
      const git = new ProjectGitService(config, db);
      await git.initialize(project, () => {});
      await expect(git.status(project)).resolves.toMatchObject({ initialized: true, branch: "main" });
    } finally {
      db.close();
    }
  }, 10_000);

  it("runs writing checks and returns their results without a console", async () => {
    const harper = new HarperService(probe);
    const chktex = new ChktexService(probe);
    try {
      await expect(harper.lint("This is a document.")).resolves.toEqual([]);
      await expect(chktex.lint("This is a document.")).resolves.toMatchObject([{ line: 1, message: "Test diagnostic" }]);
    } finally {
      await Promise.all([harper.dispose(), chktex.dispose()]);
    }
  }, 10_000);

  it("counts words, inspects PDF fonts, and runs SyncTeX without a console", async () => {
    const texcount = new TexcountService(probe);
    const pdf = path.join(root!, "main.pdf");
    try {
      await expect(texcount.countSource(root!, "A short document.")).resolves.toMatchObject({ totalWords: 3, totalCharacters: 12 });
      await expect(inspectPdfFonts(pdf)).resolves.toMatchObject({ fonts: [{ name: "CMR10" }] });
      await expect(sourceToPdf(root!, pdf, "main.tex", 3, 1)).resolves.toMatchObject({ page: 1, x: 20, y: 30 });
      await expect(pdfToSource(root!, pdf, 1, 20, 30)).resolves.toEqual({ input: path.join(root!, "main.tex"), line: 3, column: 1 });
    } finally {
      await texcount.dispose();
    }
  }, 15_000);
});
