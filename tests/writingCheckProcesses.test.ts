import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { ChktexService } from "../src/server/chktex.js";
import { HarperService } from "../src/server/harper.js";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: vi.fn()
}));

beforeEach(() => { vi.mocked(spawn).mockReset(); });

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
