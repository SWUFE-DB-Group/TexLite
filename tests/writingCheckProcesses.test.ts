import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { ChktexService } from "../src/server/chktex.js";
import { HarperService } from "../src/server/harper.js";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: vi.fn()
}));

const actualWriteFile = vi.hoisted(() => ({ fn: null as null | typeof import("node:fs/promises").writeFile }));
vi.mock("node:fs/promises", async (original) => {
  const mod = await original<typeof import("node:fs/promises")>();
  actualWriteFile.fn = mod.writeFile;
  return { ...mod, writeFile: vi.fn((...args: Parameters<typeof mod.writeFile>) => mod.writeFile(...args)) };
});

beforeEach(() => {
  vi.mocked(spawn).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(writeFile).mockImplementation((...args) => actualWriteFile.fn!(...args));
});

it.each([
  { name: "Harper", command: "harper-fixture", create: (command: string) => new HarperService(command), lintOutput: "[]" },
  { name: "ChkTeX", command: "chktex-fixture", create: (command: string) => new ChktexService(command), lintOutput: "" }
])("requests hidden windows for $name version probes and writing checks", async ({ command, create, lintOutput }) => {
  vi.mocked(spawn).mockImplementation((_executable, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      child.stdout.end(args?.includes("--version") ? `${command} 1.0.0` : lintOutput);
      child.stderr.end();
      child.emit("close", 0);
    });
    return child as never;
  });

  const checker = create(command);
  try {
    await expect(checker.lint("Check this document.", "main.tex")).resolves.toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenNthCalledWith(1, command, ["--version"], expect.objectContaining({ windowsHide: true }));
    expect(spawn).toHaveBeenNthCalledWith(2, command, expect.any(Array), expect.objectContaining({ windowsHide: true }));
  } finally {
    await checker.dispose();
  }
});

it("unlinks partially written Harper temp files immediately when writeFile fails", async () => {
  vi.mocked(spawn).mockImplementation((_executable, args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      child.stdout.end(args?.includes("--version") ? "harper-fixture 1.0.0" : "[]");
      child.stderr.end();
      child.emit("close", 0);
    });
    return child as never;
  });

  let scratchDir = "";
  vi.mocked(writeFile).mockImplementationOnce(async (filePath, data, options) => {
    const target = String(filePath);
    scratchDir = path.dirname(target);
    // Simulate a partial write (e.g. ENOSPC after writing the first 5 bytes).
    await actualWriteFile.fn!(target, String(data).slice(0, 5), options);
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });

  const harper = new HarperService("harper-fixture");
  try {
    await expect(harper.lint("Confidential draft prose.", "main.tex")).rejects.toMatchObject({ code: "ENOSPC" });
    expect(scratchDir).not.toBe("");
    // The partially written file must already be deleted before dispose().
    expect(await readdir(scratchDir)).toEqual([]);
  } finally {
    await harper.dispose();
  }
});
