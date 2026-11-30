import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectTemplateCache } from "../src/server/projectTemplateCache.js";
import { downloadProjectTemplate } from "../src/server/projectTemplateDownload.js";

vi.mock("../src/server/projectTemplateDownload.js", async (original) => ({ ...await original<typeof import("../src/server/projectTemplateDownload.js")>(), downloadProjectTemplate: vi.fn() }));
let directory: string, now: number;
const url = "https://example.org/template.zip";
const archive = Buffer.from("validated archive");
const downloadable = () => ({ archive, cacheUntil: now + 7 * 24 * 60 * 60_000 });
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-template-cache-"));
  now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.mocked(downloadProjectTemplate).mockReset().mockImplementation(async () => downloadable());
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

describe("template ZIP cache", () => {
  it("reuses validated downloads across service restarts but does not cache an unvalidated download", async () => {
    const cache = new ProjectTemplateCache(directory, 1024);
    fs.writeFileSync(path.join(directory, "f".repeat(64) + ".zip"), "orphaned archive");
    await cache.download(url); await cache.download(url);
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(downloadProjectTemplate).toHaveBeenCalledTimes(2);
    await cache.store(url, downloadable());
    expect(await new ProjectTemplateCache(directory, 1024).download(url + "#ignored")).toEqual({ archive, cached: true, cacheUntil: null });
    expect(downloadProjectTemplate).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(directory).every((file) => /^[a-f0-9]{64}\.(?:zip|json)$/.test(file))).toBe(true);
  });

  it("expires after seven days without extending lifetime on reads, and removes other expired cache files on use", async () => {
    const cache = new ProjectTemplateCache(directory, 1024);
    await cache.store(url, downloadable()); await cache.store("https://other.example.org/file", downloadable());
    now += 6 * 24 * 60 * 60_000;
    expect(await cache.download(url)).toEqual({ archive, cached: true, cacheUntil: null }); expect(downloadProjectTemplate).not.toHaveBeenCalled();
    now += 24 * 60 * 60_000 + 1;
    vi.mocked(downloadProjectTemplate).mockResolvedValueOnce({ archive: Buffer.from("updated archive"), cacheUntil: null });
    expect(await cache.download(url)).toEqual({ archive: Buffer.from("updated archive"), cached: false, cacheUntil: null });
    expect(downloadProjectTemplate).toHaveBeenCalledOnce();
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it("does not reuse corrupted bytes or entries above a lowered limit", async () => {
    const cache = new ProjectTemplateCache(directory, 1024);
    await cache.store(url, downloadable());
    const file = fs.readdirSync(directory).find((name) => name.endsWith(".zip"))!;
    fs.writeFileSync(path.join(directory, file), Buffer.alloc(archive.length));
    expect(await cache.download(url)).toEqual({ ...downloadable(), cached: false });
    expect(downloadProjectTemplate).toHaveBeenCalledTimes(1);
    await cache.store(url, downloadable());
    await new ProjectTemplateCache(directory, 1).download(url);
    expect(downloadProjectTemplate).toHaveBeenCalledTimes(2);
  });

  it("expires at the origin's shorter deadline even without running periodic cleanup", async () => {
    const cache = new ProjectTemplateCache(directory, 1024);
    await cache.store(url, { archive, cacheUntil: now + 15_000 });
    expect((await cache.download(url)).cached).toBe(true);
    now += 15_000;
    expect((await cache.download(url)).cached).toBe(false);
    expect(downloadProjectTemplate).toHaveBeenCalledOnce();
  });

  it("ignores legacy archives and never stores request-local, expired or query-bearing downloads", async () => {
    const key = createHash("sha256").update(url).digest("hex");
    fs.writeFileSync(path.join(directory, `${key}.zip`), archive);
    fs.writeFileSync(path.join(directory, `${key}.json`), JSON.stringify({
      expiresAt: now + 60_000, size: archive.length, sha256: createHash("sha256").update(archive).digest("hex")
    }));
    const cache = new ProjectTemplateCache(directory, 1024);
    expect((await cache.download(url)).cached).toBe(false);
    await cache.store(url, { archive, cacheUntil: null });
    await cache.store(url, { archive, cacheUntil: now });
    const signed = `${url}?token=anything`;
    await cache.store(signed, downloadable());
    await cache.download(signed);
    expect(downloadProjectTemplate).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});
