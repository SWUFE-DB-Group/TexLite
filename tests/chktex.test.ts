import { afterEach, describe, expect, it, vi } from "vitest";
import { clearChktexCache, lintChktex, mapChktexLints } from "../src/client/chktex";
import { ChktexService, parseChktexOutput } from "../src/server/chktex";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class ControlledChktexService extends ChktexService {
  readonly startedSignals: Array<AbortSignal | undefined> = [];
  readonly firstStarted = deferred();
  private readonly releaseFirst = deferred();
  private runs = 0;

  releaseFirstRun(): void {
    this.releaseFirst.resolve();
  }

  protected override async runCommand(
    args: string[],
    _input: string,
    _timeoutMs: number,
    _outputLimit: number,
    signal?: AbortSignal
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    if (args[0] === "--version") return { code: 0, stdout: "ChkTeX v1.7.8", stderr: "" };
    this.runs += 1;
    this.startedSignals.push(signal);
    if (this.runs === 1) {
      this.firstStarted.resolve();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        void this.releaseFirst.promise.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    return { code: 0, stdout: "", stderr: "" };
  }
}

describe("ChkTeX diagnostics", () => {
  afterEach(() => {
    clearChktexCache();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends a page-local client id and an increasing sequence with every check", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => Response.json({ issues: [] }));
    vi.stubGlobal("fetch", fetch);
    await lintChktex("project", "main.tex", "First source.");
    await lintChktex("project", "main.tex", "Second source.");
    const [first, second] = fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)));
    expect(first).toMatchObject({ path: "main.tex", source: "First source.", clientId: expect.stringMatching(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i), sequence: expect.any(Number) });
    expect(first.sequence).toBeGreaterThan(0);
    expect(second).toMatchObject({ path: "main.tex", source: "Second source.", clientId: first.clientId, sequence: first.sequence + 1 });
  });

  it("caches successful results per project/path/source and forwards AbortSignal", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) =>
      Response.json({ issues: [{ line: 1, column: 6, length: 2, number: 8, message: "Use an en dash." }] }));
    vi.stubGlobal("fetch", fetch);

    const controller = new AbortController();
    const first = await lintChktex("cache-proj", "main.tex", "Word -- word.", controller.signal);
    const second = await lintChktex("cache-proj", "main.tex", "Word -- word.");
    expect(first).toEqual(second);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);

    // A different project with identical content does not reuse the cached entry.
    await lintChktex("other-proj", "main.tex", "Word -- word.");
    expect(fetch).toHaveBeenCalledTimes(2);

    // An already-aborted signal rejects without posting.
    const aborted = new AbortController();
    aborted.abort();
    await expect(lintChktex("cache-proj", "main.tex", "Uncached -- word.", aborted.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(2);

    // Clearing one project's cache forces a refresh for it without evicting other projects.
    clearChktexCache("cache-proj");
    await lintChktex("other-proj", "main.tex", "Word -- word.");
    expect(fetch).toHaveBeenCalledTimes(2);
    await lintChktex("cache-proj", "main.tex", "Word -- word.");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not cache server-disabled responses and expires cached entries after TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ issues: [], disabled: true }))
      .mockResolvedValueOnce(Response.json({ issues: [{ line: 1, column: 6, length: 2, number: 8, message: "Use an en dash." }] }))
      .mockResolvedValueOnce(Response.json({ issues: [{ line: 1, column: 6, length: 2, number: 8, message: "Refreshed." }] }));
    vi.stubGlobal("fetch", fetch);

    // A response returned while ChkTeX is disabled must not poison the cache.
    expect(await lintChktex("toggle-proj", "main.tex", "Word -- word.")).toEqual([]);
    const enabledIssues = await lintChktex("toggle-proj", "main.tex", "Word -- word.");
    expect(enabledIssues).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);

    // Within the 60s TTL, repeated checks hit the cache.
    vi.advanceTimersByTime(30_000);
    expect(await lintChktex("toggle-proj", "main.tex", "Word -- word.")).toEqual(enabledIssues);
    expect(fetch).toHaveBeenCalledTimes(2);

    // After the 60s TTL expires, the next check re-fetches from the server.
    vi.advanceTimersByTime(31_000);
    const refreshed = await lintChktex("toggle-proj", "main.tex", "Word -- word.");
    expect(refreshed[0]?.message).toContain("Refreshed.");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("parses the stable machine-readable output while preserving pipes in messages", () => {
    expect(parseChktexOutput("stdin|3|11|2|8|Wrong length of dash | use an en dash.\n")).toEqual([{
      line: 3, column: 11, length: 2, number: 8, message: "Wrong length of dash | use an en dash."
    }]);
  });

  it("maps one-based line and UTF-8 byte-column coordinates across ASCII, CJK, astral, and lone surrogates", () => {
    expect(mapChktexLints("Any source.", [])).toEqual([]);
    const source = "第一行\nSome -- text.\n";
    const issues = mapChktexLints(source, [{ line: 2, column: 6, length: 2, number: 8, message: "Use an en dash." }]);
    expect(issues).toMatchObject([{ from: 9, to: 11, word: "--", kind: "latex", message: "ChkTeX 8: Use an en dash." }]);
    const unicodeSource = "第一行\n中文文本 Some -- text.\n";
    expect(mapChktexLints(unicodeSource, [{ line: 2, column: 19, length: 2, number: 8, message: "Use an en dash." }])[0])
      .toMatchObject({ from: 14, to: 16, word: "--" });
    const astralSource = "café 😀 \uD800 -- end";
    const dashByteCol = Buffer.byteLength("café 😀 \uD800 ", "utf8") + 1;
    expect(mapChktexLints(astralSource, [{ line: 1, column: dashByteCol, length: 2, number: 8, message: "Use an en dash." }])[0])
      .toMatchObject({ from: astralSource.indexOf("--"), to: astralSource.indexOf("--") + 2, word: "--" });
  });

  it("aborts a running ChkTeX check only after every waiting caller aborts", async () => {
    const chktex = new ControlledChktexService();
    try {
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = chktex.lint("Shared -- source.", "main.tex", "p\0u\0tab-a\0main.tex", 1, firstController.signal);
      await chktex.firstStarted.promise;
      const second = chktex.lint("Shared -- source.", "main.tex", "p\0u\0tab-b\0main.tex", 1, secondController.signal);

      // Aborting only one tab keeps the shared run alive for the second tab.
      firstController.abort();
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      expect(chktex.startedSignals[0]?.aborted).toBe(false);

      // Aborting the final caller cancels the running subprocess immediately.
      secondController.abort();
      await expect(second).rejects.toMatchObject({ name: "AbortError" });
      expect(chktex.startedSignals[0]?.aborted).toBe(true);

      // A fresh request for the same source succeeds rather than inheriting the abort.
      await expect(chktex.lint("Shared -- source.", "main.tex", "p\0u\0tab-c\0main.tex", 1)).resolves.toEqual([]);
    } finally {
      chktex.releaseFirstRun();
      await chktex.dispose();
    }
  });

  it("starts a shared queued ChkTeX check as soon as an idle lane joins, without unbinding the busy lane", async () => {
    const chktex = new ControlledChktexService();
    try {
      const laneA = "p\0u-a\0shared-order\0main.tex";
      const laneB = "p\0u-b\0shared-order\0main.tex";
      const runningX = chktex.lint("Doc X slow", "main.tex", laneA, 1);
      await chktex.firstStarted.promise;

      const queuedByA = chktex.lint("Doc Y shared", "main.tex", laneA, 2);
      const sharedByB = chktex.lint("Doc Y shared", "main.tex", laneB, 1);

      // Doc Y runs immediately for idle Lane B without waiting for Doc X or A cancelling Y.
      await expect(Promise.all([queuedByA, sharedByB])).resolves.toEqual([[], []]);
      expect(chktex.startedSignals).toHaveLength(2);

      // Lane A stays bound to Doc X, so a later Doc Z queues behind Doc X and can be superseded.
      const obsoleteZ = chktex.lint("Doc Z obsolete", "main.tex", laneA, 3);
      const obsoleteExpectation = expect(obsoleteZ).rejects.toMatchObject({ name: "ChktexLintSupersededError" });
      const latestW = chktex.lint("Doc W latest", "main.tex", laneA, 4);
      await obsoleteExpectation;
      expect(chktex.startedSignals).toHaveLength(2);

      chktex.releaseFirstRun();
      await expect(Promise.all([runningX, latestW])).resolves.toEqual([[], []]);
      expect(chktex.startedSignals).toHaveLength(3);
    } finally {
      chktex.releaseFirstRun();
      await chktex.dispose();
    }
  });
});
