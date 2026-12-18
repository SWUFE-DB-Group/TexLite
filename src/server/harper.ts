import { spawn, type ChildProcess } from "node:child_process";
import { afterProcessStop, detachedProcessGroup, stopProcessTree } from "./processTree.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { maskLatexSource } from "../shared/latexSpellMask.js";

export interface RawHarperLint {
  start: number;
  end: number;
  problem: string;
  kind: string;
  message: string;
  suggestions: string[];
}

interface HarperCliLint {
  kind?: unknown;
  message?: unknown;
  matched_text?: unknown;
  span?: { char_start?: unknown; char_end?: unknown };
  suggestions?: unknown;
}

interface HarperCliDocument {
  lints?: unknown;
}

interface CachedLintResult {
  expiresAt: number;
  lints: RawHarperLint[];
}

interface LintWaiter {
  lane: string | null;
}

interface ScheduledLint {
  key: string;
  source: string;
  filePath: string;
  started: boolean;
  cancelled: boolean;
  controller: AbortController;
  /** Browser lanes currently waiting for or running this shared operation. */
  lanes: Set<string>;
  /** Lanes currently reserved in `runningByLane` by this active operation. */
  activeLanes: Set<string>;
  /** Live non-aborted callers attached to this operation. */
  waiters: Set<LintWaiter>;
  /** Live non-aborted callers without a lane. */
  unscopedWaiters: number;
  promise: Promise<RawHarperLint[]>;
  resolve: (lints: RawHarperLint[]) => void;
  reject: (error: unknown) => void;
}

const commandProbeTimeoutMs = 5_000;
const lintTimeoutMs = 30_000;
const maxCommandOutputBytes = 8 * 1024 * 1024;
const maxCachedSourceBytes = 512 * 1024;
const maxCachedResults = 24;
const cacheTtlMs = 15_000;
const unavailableRetryMs = 15_000;
const defaultMaxConcurrency = 3;
// A browser can send an older request after a newer one when HTTP requests
// race. Keep the latest sequence briefly so that late arrivals cannot replace
// a newer queued revision. The bound is intentionally generous for a small
// collaborative installation while keeping abandoned browser-page lanes from
// accumulating forever.
const laneSequenceRetentionMs = 10 * 60_000;
const maxTrackedLaneSequences = 512;

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

interface LaneSequence {
  sequence: number;
  key: string;
  seenAt: number;
}

export class HarperUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarperUnavailableError";
  }
}

/** A newer source revision made a waiting writing check irrelevant. */
export class HarperLintSupersededError extends Error {
  constructor() {
    super("A newer writing check replaced this request.");
    this.name = "HarperLintSupersededError";
  }
}

function lintCacheKey(source: string, filePath: string): string {
  // Harper selects its parser from the input suffix, so equivalent text in a
  // .tex and a .sty file must not share a diagnostic result.
  return createHash("sha256").update(temporaryFileExtension(filePath)).update("\0").update(source).digest("base64url");
}

function temporaryFileExtension(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  // Harper selects its TeX parser by extension. Treat source-like companion
  // files as TeX too; BibTeX keys are intentionally not grammar-checked.
  return extension === ".tex" || extension === ".sty" || extension === ".cls" ? extension : ".tex";
}

function replacementText(suggestion: string): string | null {
  const match = /^Replace with:\s*[“"]([\s\S]*)[”"]$/u.exec(suggestion.trim());
  return match?.[1] ?? null;
}

/** Parse `harper-cli lint --format json` output into the browser API shape. */
export function parseHarperCliOutput(output: string): RawHarperLint[] {
  let documents: unknown;
  try {
    documents = JSON.parse(output);
  } catch {
    throw new Error("Harper returned invalid JSON.");
  }
  if (!Array.isArray(documents)) throw new Error("Harper returned an unexpected result.");

  const lints: RawHarperLint[] = [];
  for (const document of documents as HarperCliDocument[]) {
    if (!Array.isArray(document.lints)) continue;
    for (const lint of document.lints as HarperCliLint[]) {
      const start = lint.span?.char_start;
      const end = lint.span?.char_end;
      if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) continue;
      const suggestions = Array.isArray(lint.suggestions)
        ? lint.suggestions.filter((value): value is string => typeof value === "string")
          .map(replacementText).filter((value): value is string => value !== null)
        : [];
      lints.push({
        start,
        end,
        problem: typeof lint.matched_text === "string" ? lint.matched_text : "",
        kind: typeof lint.kind === "string" ? lint.kind : "Grammar",
        message: typeof lint.message === "string" ? lint.message : "Harper found a writing issue.",
        suggestions: [...new Set(suggestions)].slice(0, 5)
      });
    }
  }
  return lints;
}

/**
 * Optional host-side Harper integration. `harper-cli` is distributed with
 * Harper/harper-ls and provides native TeX parsing plus structured fixes,
 * without bundling a WASM runtime into TexLite.
 */
export class HarperService {
  private availability: "unknown" | "available" | "unavailable" = "unknown";
  private lastUnavailableAt = 0;
  private probePromise: Promise<void> | null = null;
  // Set preserves insertion order, giving the scheduler FIFO behaviour while
  // allowing a superseded waiting item to be removed immediately. An array
  // would otherwise retain its complete source string until the active check
  // finishes.
  private readonly queued = new Set<ScheduledLint>();
  /** Only waiting work belongs here; running work is tracked in `runningByLane`. */
  private readonly waitingByLane = new Map<string, ScheduledLint>();
  /** At most one active Harper check per lane, while distinct lanes run in parallel. */
  private readonly runningByLane = new Map<string, ScheduledLint>();
  /** Latest accepted browser revision for each project/user/page/file lane. */
  private readonly latestSequenceByLane = new Map<string, LaneSequence>();
  private readonly inFlight = new Map<string, Promise<RawHarperLint[]>>();
  /** Lets coalesced browser lanes share one queued or running operation safely. */
  private readonly scheduledByKey = new Map<string, ScheduledLint>();
  private readonly cache = new Map<string, CachedLintResult>();
  private readonly activeScheduled = new Set<ScheduledLint>();
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly activeOperations = new Set<Promise<void>>();
  private activeCount = 0;
  private scratchDir: string | null = null;
  private scratchDirPromise: Promise<string> | null = null;
  private tempFileCounter = 0;
  private disposed = false;

  constructor(
    private readonly command = "harper-cli",
    private readonly maxConcurrency = defaultMaxConcurrency
  ) {}

  async preload(): Promise<void> {
    await this.ensureAvailable();
  }

  /** Availability probe only; does not run a writing check or join its queue. */
  async isAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    try {
      await this.ensureAvailable();
      return !this.disposed;
    } catch (error) {
      if (error instanceof HarperUnavailableError) return false;
      throw error;
    }
  }

  /**
   * Schedule one host-side check. A lane represents one browser page's
   * current file, so an edit can replace only its own stale waiting request
   * without cancelling checks requested by collaborators.
   */
  async lint(
    source: string,
    filePath = "main.tex",
    lane?: string,
    sequence?: number,
    signal?: AbortSignal
  ): Promise<RawHarperLint[]> {
    if (this.disposed) throw new HarperUnavailableError("Harper service stopped.");
    if (signal?.aborted) throw abortError(signal);
    const key = lintCacheKey(source, filePath);
    const laneKey = lane || null;
    if (laneKey && sequence !== undefined) this.acceptLaneSequence(laneKey, sequence, key);
    const waiting = laneKey ? this.waitingByLane.get(laneKey) : undefined;
    // Repeated requests for the same queued revision share it. A newer
    // revision replaces only work that has not started yet.
    if (waiting?.key === key) return this.attachWaiter(waiting, laneKey, signal);
    if (laneKey && waiting) this.releaseWaitingLane(laneKey, waiting);

    const cacheable = Buffer.byteLength(source, "utf8") <= maxCachedSourceBytes;
    const cached = cacheable ? this.cachedResult(key) : null;
    if (cached) return cached;
    // Result caching is deliberately size-bounded, but duplicate active work
    // is still coalesced for large files. The latter is transient and avoids
    // starting multiple expensive CLI processes for identical content.
    const existing = this.inFlight.get(key);
    if (existing) {
      const scheduled = this.scheduledByKey.get(key);
      if (scheduled && !scheduled.cancelled) {
        const resultPromise = this.attachWaiter(scheduled, laneKey, signal);
        // Joining a queued check from an idle lane (or unscoped caller) can
        // make a shared check immediately runnable regardless of arrival order.
        if (!scheduled.started) this.drain();
        return resultPromise;
      }
      return existing;
    }

    let resolve!: (lints: RawHarperLint[]) => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<RawHarperLint[]>((resolveOperation, rejectOperation) => {
      resolve = resolveOperation;
      reject = rejectOperation;
    });
    const scheduled: ScheduledLint = {
      key,
      source,
      filePath,
      started: false,
      cancelled: false,
      controller: new AbortController(),
      lanes: new Set(),
      activeLanes: new Set(),
      waiters: new Set(),
      unscopedWaiters: 0,
      promise: operation,
      resolve,
      reject
    };
    this.inFlight.set(key, operation);
    this.scheduledByKey.set(key, scheduled);
    const resultPromise = this.attachWaiter(scheduled, laneKey, signal);
    this.queued.add(scheduled);

    if (cacheable) {
      void operation.then(
        (lints) => this.cacheResult(key, lints),
        () => undefined
      ).finally(() => {
        if (this.inFlight.get(key) === operation) this.inFlight.delete(key);
        if (this.scheduledByKey.get(key) === scheduled) this.scheduledByKey.delete(key);
      });
    } else {
      // Attach a rejection handler even for uncached results. This keeps a
      // superseded request from becoming an unhandled rejection when a client
      // disconnects before it awaits the response.
      void operation.catch(() => undefined).finally(() => {
        if (this.inFlight.get(key) === operation) this.inFlight.delete(key);
        if (this.scheduledByKey.get(key) === scheduled) this.scheduledByKey.delete(key);
      });
    }
    this.drain();
    return resultPromise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const stopped = new HarperUnavailableError("Harper service stopped.");
    for (const scheduled of [...this.queued]) {
      if (!scheduled.cancelled && !scheduled.started) {
        scheduled.cancelled = true;
        this.discardQueuedLint(scheduled);
        scheduled.reject(stopped);
      }
    }
    this.waitingByLane.clear();
    this.runningByLane.clear();
    this.latestSequenceByLane.clear();
    for (const scheduled of this.activeScheduled) {
      scheduled.cancelled = true;
      scheduled.controller.abort(stopped);
    }
    const children = [...this.activeChildren];
    if (process.platform === "win32") await Promise.allSettled(children.map((child) => stopProcessTree(child)));
    else for (const child of children) void stopProcessTree(child, "SIGTERM");
    await Promise.allSettled([...this.activeOperations]);
    await this.probePromise?.catch(() => undefined);
    const dir = this.scratchDir ?? await this.scratchDirPromise?.catch(() => null) ?? null;
    this.scratchDir = null;
    this.scratchDirPromise = null;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    this.inFlight.clear();
    this.scheduledByKey.clear();
    this.cache.clear();
  }

  private attachWaiter(scheduled: ScheduledLint, laneKey: string | null, signal?: AbortSignal): Promise<RawHarperLint[]> {
    const waiter: LintWaiter = { lane: laneKey };
    scheduled.waiters.add(waiter);
    if (laneKey !== null) {
      scheduled.lanes.add(laneKey);
      if (!scheduled.started) {
        this.waitingByLane.set(laneKey, scheduled);
      } else if (!this.runningByLane.has(laneKey)) {
        this.runningByLane.set(laneKey, scheduled);
        scheduled.activeLanes.add(laneKey);
      }
    } else {
      scheduled.unscopedWaiters += 1;
    }
    if (!signal) return scheduled.promise;
    return new Promise<RawHarperLint[]>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.releaseAbortedWaiter(scheduled, waiter);
        reject(abortError(signal));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      scheduled.promise.then(
        (lints) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(lints);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      );
    });
  }

  private releaseAbortedWaiter(scheduled: ScheduledLint, waiter: LintWaiter): void {
    if (!scheduled.waiters.delete(waiter)) return;
    let releasedWaitingLane = false;
    let releasedRunningLane = false;
    if (waiter.lane === null) {
      scheduled.unscopedWaiters = Math.max(0, scheduled.unscopedWaiters - 1);
    } else {
      let stillUsedByLane = false;
      for (const other of scheduled.waiters) {
        if (other.lane === waiter.lane) {
          stillUsedByLane = true;
          break;
        }
      }
      if (!stillUsedByLane) {
        if (scheduled.lanes.delete(waiter.lane) && !scheduled.started) {
          releasedWaitingLane = true;
        }
        if (this.waitingByLane.get(waiter.lane) === scheduled) this.waitingByLane.delete(waiter.lane);
        if (this.runningByLane.get(waiter.lane) === scheduled) {
          this.runningByLane.delete(waiter.lane);
          scheduled.activeLanes.delete(waiter.lane);
          releasedRunningLane = true;
        }
      }
    }
    if (scheduled.cancelled) {
      if (releasedRunningLane) this.drain();
      return;
    }
    const hasDemand = scheduled.lanes.size > 0 || scheduled.unscopedWaiters > 0;
    if (!hasDemand) {
      if (!scheduled.started) this.cancelScheduledLint(scheduled);
      else this.abortRunningLint(scheduled);
    }
    if (releasedRunningLane || (releasedWaitingLane && hasDemand)) this.drain();
  }

  private releaseWaitingLane(lane: string, scheduled: ScheduledLint): void {
    if (this.waitingByLane.get(lane) === scheduled) this.waitingByLane.delete(lane);
    const removedLane = scheduled.lanes.delete(lane);
    for (const waiter of scheduled.waiters) {
      if (waiter.lane === lane) scheduled.waiters.delete(waiter);
    }
    // The exact same queued source can be requested by multiple sessions.
    // Discard it only after every interested lane has moved on; if another
    // caller keeps it alive, re-check drain() in case the removed lane was the
    // only one blocking it from running.
    if (scheduled.started || scheduled.cancelled) return;
    if (scheduled.unscopedWaiters > 0 || scheduled.lanes.size > 0) {
      if (removedLane) this.drain();
      return;
    }
    this.cancelScheduledLint(scheduled);
  }

  private abortRunningLint(scheduled: ScheduledLint): void {
    if (!scheduled.started || scheduled.cancelled) return;
    scheduled.cancelled = true;
    for (const lane of scheduled.activeLanes) {
      if (this.runningByLane.get(lane) === scheduled) this.runningByLane.delete(lane);
    }
    scheduled.activeLanes.clear();
    scheduled.lanes.clear();
    if (this.inFlight.get(scheduled.key) === scheduled.promise) this.inFlight.delete(scheduled.key);
    if (this.scheduledByKey.get(scheduled.key) === scheduled) this.scheduledByKey.delete(scheduled.key);
    scheduled.controller.abort(abortError());
  }

  private cancelScheduledLint(scheduled: ScheduledLint): void {
    if (scheduled.started || scheduled.cancelled) return;
    scheduled.cancelled = true;
    for (const lane of scheduled.lanes) {
      if (this.waitingByLane.get(lane) === scheduled) this.waitingByLane.delete(lane);
    }
    scheduled.lanes.clear();
    // Remove this rejected promise immediately so a later return to the same
    // text can enqueue fresh work instead of inheriting a stale rejection.
    if (this.inFlight.get(scheduled.key) === scheduled.promise) {
      this.inFlight.delete(scheduled.key);
    }
    if (this.scheduledByKey.get(scheduled.key) === scheduled) {
      this.scheduledByKey.delete(scheduled.key);
    }
    this.discardQueuedLint(scheduled);
    scheduled.reject(new HarperLintSupersededError());
  }

  /** Remove a waiting task and promptly release its potentially large text. */
  private discardQueuedLint(scheduled: ScheduledLint): void {
    this.queued.delete(scheduled);
    scheduled.source = "";
    scheduled.filePath = "";
  }

  /** Reject an out-of-order request before it can alter queued work. */
  private acceptLaneSequence(lane: string, sequence: number, key: string): void {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
      throw new HarperLintSupersededError();
    }
    const now = Date.now();
    this.pruneLaneSequences(now);
    const previous = this.latestSequenceByLane.get(lane);
    if (previous && (sequence < previous.sequence || (sequence === previous.sequence && previous.key !== key))) {
      throw new HarperLintSupersededError();
    }
    // Refresh insertion order so the bounded map evicts the least recently
    // used abandoned page lane first.
    this.latestSequenceByLane.delete(lane);
    this.latestSequenceByLane.set(lane, { sequence, key, seenAt: now });
    while (this.latestSequenceByLane.size > maxTrackedLaneSequences) {
      const oldest = this.latestSequenceByLane.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.latestSequenceByLane.delete(oldest);
    }
  }

  private pruneLaneSequences(now: number): void {
    for (const [lane, state] of this.latestSequenceByLane) {
      if (now - state.seenAt <= laneSequenceRetentionMs) continue;
      this.latestSequenceByLane.delete(lane);
    }
  }

  private nextRunnableScheduled(): ScheduledLint | undefined {
    for (const candidate of this.queued) {
      if (candidate.cancelled) {
        this.queued.delete(candidate);
        continue;
      }
      if (candidate.unscopedWaiters > 0) return candidate;
      for (const lane of candidate.lanes) {
        if (!this.runningByLane.has(lane)) return candidate;
      }
    }
    return undefined;
  }

  private drain(): void {
    while (!this.disposed && this.activeCount < this.maxConcurrency) {
      const scheduled = this.nextRunnableScheduled();
      if (!scheduled) return;
      this.queued.delete(scheduled);
      scheduled.started = true;
      for (const lane of scheduled.lanes) {
        if (this.waitingByLane.get(lane) === scheduled) this.waitingByLane.delete(lane);
        if (!this.runningByLane.has(lane)) {
          this.runningByLane.set(lane, scheduled);
          scheduled.activeLanes.add(lane);
        }
      }
      this.activeCount += 1;
      this.activeScheduled.add(scheduled);
      let operation!: Promise<void>;
      operation = this.runScheduled(scheduled).finally(() => {
        for (const lane of scheduled.activeLanes) {
          if (this.runningByLane.get(lane) === scheduled) this.runningByLane.delete(lane);
        }
        scheduled.activeLanes.clear();
        scheduled.lanes.clear();
        this.activeScheduled.delete(scheduled);
        this.activeCount -= 1;
        this.activeOperations.delete(operation);
        this.drain();
      });
      this.activeOperations.add(operation);
    }
  }

  private async runScheduled(scheduled: ScheduledLint): Promise<void> {
    const { source, filePath, controller } = scheduled;
    scheduled.source = "";
    try {
      scheduled.resolve(await this.lintOnce(source, filePath, controller.signal));
    } catch (error) {
      scheduled.reject(error);
    }
  }

  private async ensureAvailable(): Promise<void> {
    if (this.disposed) throw new HarperUnavailableError("Harper service stopped.");
    if (this.availability === "available") return;
    if (this.availability === "unavailable" && Date.now() - this.lastUnavailableAt < unavailableRetryMs) {
      throw new HarperUnavailableError(`The optional ${this.command} command is not available.`);
    }
    if (this.probePromise) return this.probePromise;
    this.probePromise = this.runCommand(["--version"], commandProbeTimeoutMs, 64 * 1024)
      .then(({ code }) => {
        if (code !== 0) throw new Error(`${this.command} exited with code ${code}.`);
        this.availability = "available";
      })
      .catch((error) => {
        this.availability = "unavailable";
        this.lastUnavailableAt = Date.now();
        const detail = error instanceof Error ? error.message : String(error);
        throw new HarperUnavailableError(`The optional ${this.command} command is unavailable: ${detail}`);
      })
      .finally(() => { this.probePromise = null; });
    return this.probePromise;
  }

  private async ensureScratchDir(failedDir?: string): Promise<string> {
    if (this.disposed) throw new HarperUnavailableError("Harper service stopped.");
    if (failedDir !== undefined) {
      // Only recreate if no concurrent caller has already replaced `failedDir`.
      if (this.scratchDir === failedDir) {
        this.scratchDir = null;
        this.scratchDirPromise = null;
      } else if (this.scratchDir) {
        return this.scratchDir;
      }
    } else if (this.scratchDir) {
      return this.scratchDir;
    }
    if (!this.scratchDirPromise) {
      const pending = mkdtemp(path.join(tmpdir(), "texlite-harper-")).then(async (dir) => {
        if (this.disposed) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw new HarperUnavailableError("Harper service stopped.");
        }
        this.scratchDir = dir;
        return dir;
      }).catch((error) => {
        if (this.scratchDirPromise === pending) this.scratchDirPromise = null;
        throw error;
      });
      this.scratchDirPromise = pending;
    }
    return this.scratchDirPromise;
  }

  private async writeMaskedInput(filePath: string, masked: string): Promise<{ directory: string; input: string }> {
    const extension = temporaryFileExtension(filePath);
    const writeIn = async (directory: string): Promise<{ directory: string; input: string }> => {
      const input = path.join(directory, `${++this.tempFileCounter}${extension}`);
      try {
        await writeFile(input, masked, { encoding: "utf8", mode: 0o600 });
        return { directory, input };
      } catch (error) {
        // Remove any partially written document content (e.g. after ENOSPC).
        await unlink(input).catch(() => undefined);
        throw error;
      }
    };
    const directory = await this.ensureScratchDir();
    try {
      return await writeIn(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Recover once if the OS temp cleaner removed our private scratch dir.
      return await writeIn(await this.ensureScratchDir(directory));
    }
  }

  private async lintOnce(source: string, filePath: string, signal: AbortSignal): Promise<RawHarperLint[]> {
    await this.ensureAvailable();
    if (signal.aborted) throw abortError(signal);
    const masked = maskLatexSource(source);
    if (signal.aborted) throw abortError(signal);
    const { directory, input } = await this.writeMaskedInput(filePath, masked);
    try {
      if (signal.aborted) throw abortError(signal);
      const { code, stdout, stderr } = await this.runCommand([
        "lint", "--format", "json", "--quiet",
        "--user-dict-path", path.join(directory, "dictionary.txt"),
        "--file-dict-path", path.join(directory, "file-dictionaries"),
        input
      ], lintTimeoutMs, maxCommandOutputBytes, signal);
      // Harper exits with one when it found lints. Any other non-zero status is
      // a command failure, not a spelling result.
      if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `${this.command} exited with code ${code}.`);
      return parseHarperCliOutput(stdout);
    } finally {
      await unlink(input).catch(() => undefined);
    }
  }

  private cachedResult(key: string): RawHarperLint[] | null {
    const cached = this.cache.get(key);
    if (!cached || cached.expiresAt < Date.now()) {
      this.cache.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, cached);
    return cached.lints;
  }

  private cacheResult(key: string, lints: RawHarperLint[]): void {
    this.cache.set(key, { expiresAt: Date.now() + cacheTtlMs, lints });
    while (this.cache.size > maxCachedResults) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  protected runCommand(
    args: string[],
    timeoutMs: number,
    outputLimit: number,
    signal?: AbortSignal
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      if (this.disposed) {
        reject(new HarperUnavailableError("Harper service stopped."));
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(this.command, args, {
          windowsHide: true,
          detached: detachedProcessGroup(),
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.activeChildren.add(child);
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outputBytes = 0;
      let settled = false;
      let terminationError: Error | undefined;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => terminate(abortError(signal));
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        callback();
      };
      const fail = (error: Error) => finish(() => reject(error));
      const terminate = (error: Error) => {
        if (settled || terminationError) return;
        terminationError = error;
        void stopProcessTree(child).then(() => fail(error), fail);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        terminate(new Error(`${this.command} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > outputLimit) {
          terminate(new Error(`${this.command} produced too much output.`));
          return;
        }
        target.push(chunk);
      };
      child.stdout!.on("data", collect(stdout));
      child.stderr!.on("data", collect(stderr));
      child.once("error", (error) => fail(error));
      child.once("close", (code) => {
        clearTimeout(timer);
        afterProcessStop(child, () => finish(() => {
          if (terminationError) return reject(terminationError);
          resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
        }), fail);
      });
    });
  }
}
