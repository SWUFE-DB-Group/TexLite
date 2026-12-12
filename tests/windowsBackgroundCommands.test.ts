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
// Live or a visible desktop. A hidden process can still have a console, so
// inspect libuv's window startup request rather than the console code page.
const compileProbe = `
$ErrorActionPreference = 'Stop'
Add-Type -Language CSharp -OutputType ConsoleApplication -OutputAssembly $env:TEXLITE_TEST_CONSOLE_EXE -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class ConsoleProbe {
  private const uint STARTF_USESHOWWINDOW = 1;
  private const ushort SW_HIDE = 0;

  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfo {
    public uint cb;
    public IntPtr lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
    public uint dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern void GetStartupInfoW(out StartupInfo info);

  public static int Main(string[] args) {
    StartupInfo info;
    GetStartupInfoW(out info);
    if ((info.dwFlags & STARTF_USESHOWWINDOW) == 0 || info.wShowWindow != SW_HIDE) {
      Console.Error.WriteLine("Missing hidden-window request: dwFlags={0}, wShowWindow={1}", info.dwFlags, info.wShowWindow);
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
      case "view":
        if (File.Exists("document.pdf") && (args[2] != "3:1:tl-1.tex" || args[4] != "document.pdf")) return 9;
        Console.WriteLine("Page:1\\nx:20\\ny:30"); return 0;
      case "edit":
        if (File.Exists("document.pdf")) {
          if (args[2] != "1:20:30:document.pdf") return 9;
          Console.WriteLine("Input:tl-1.tex\\nLine:3\\nColumn:1"); return 0;
        }
        Console.WriteLine("Input:main.tex\\nLine:3\\nColumn:1"); return 0;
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

  it("detects the hidden-window request only with windowsHide enabled", async () => {
    await expect(run(probe, ["--version"], { windowsHide: false, timeout: 5_000 }))
      .rejects.toMatchObject({ code: 19, stderr: expect.stringContaining("Missing hidden-window request") });
    await expect(run(probe, ["--version"], { windowsHide: true, timeout: 5_000 }))
      .resolves.toMatchObject({ stdout: expect.stringContaining("console probe 1.0.0") });
  });

  it("requests hidden windows for Git probes and local backup commands", async () => {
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

  it("requests hidden windows for writing checks and returns their results", async () => {
    const harper = new HarperService(probe);
    const chktex = new ChktexService(probe);
    try {
      await expect(harper.lint("This is a document.")).resolves.toEqual([]);
      await expect(chktex.lint("This is a document.")).resolves.toMatchObject([{ line: 1, message: "Test diagnostic" }]);
    } finally {
      await Promise.all([harper.dispose(), chktex.dispose()]);
    }
  }, 10_000);

  it("uses only ASCII arguments from the run's Unicode query directory", async () => {
    const directory = path.join(root!, "测试目录");
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "document.pdf"), "fixture");
    const file = "章节/实验二报告.tex";
    const pdf = path.join(root!, "实验二报告.pdf");
    const query = { directory, inputs: new Map([["tl-1.tex", file]]) };
    await expect(sourceToPdf(root!, pdf, file, 3, 1, query)).resolves.toMatchObject({ page: 1 });
    await expect(pdfToSource(root!, pdf, 1, 20, 30, query)).resolves.toMatchObject({ input: path.join(root!, file), line: 3 });
    query.inputs.clear();
    await expect(pdfToSource(root!, pdf, 1, 20, 30, query)).rejects.toMatchObject({ code: "SYNCTEX_FAILED" });
  });

  it("requests hidden windows for word counts, PDF font inspection, and SyncTeX", async () => {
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
