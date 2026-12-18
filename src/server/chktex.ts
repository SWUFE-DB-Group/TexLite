import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { afterProcessStop, detachedProcessGroup, stopProcessTree } from "./processTree.js";

/** A stable, line-based representation of one ChkTeX diagnostic. */
export interface RawChktexLint {
  line: number;
  column: number;
  length: number;
  number: number | null;
  message: string;
}

interface CachedResult {
  expiresAt: number;
  lints: RawChktexLint[];
}

interface CheckWaiter {
  lane: string | null;
}

interface ScheduledCheck {
  key: string;
  source: string;
  started: boolean;
  cancelled: boolean;
  controller: AbortController;
  lanes: Set<string>;
  activeLanes: Set<string>;
  waiters: Set<CheckWaiter>;
  unscopedWaiters: number;
  promise: Promise<RawChktexLint[]>;
  resolve: (lints: RawChktexLint[]) => void;
  reject: (error: unknown) => void;
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

const commandProbeTimeoutMs = 5_000;
const checkTimeoutMs = 5_000;
const maxOutputBytes = 2 * 1024 * 1024;
const maxCachedSourceBytes = 512 * 1024;
const maxCachedResults = 24;
const cacheTtlMs = 15_000;
const unavailableRetryMs = 15_000;
const laneSequenceRetentionMs = 10 * 60_000;
const maxTrackedLaneSequences = 512;
const maxConcurrency = 8;
// ChkTeX does not append a record separator to a custom -f format. Without
// this newline, consecutive diagnostics run together and only the first one
// survives parseChktexOutput().
const outputFormat = "%f|%l|%c|%d|%n|%m\n";

interface LaneSequence {
  sequence: number;
  key: string;
  seenAt: number;
}

export class ChktexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChktexUnavailableError";
  }
}

/** A newer idle revision replaced a check which had not started yet. */
export class ChktexLintSupersededError extends Error {
  constructor() {
    super("A newer ChkTeX check replaced this request.");
    this.name = "ChktexLintSupersededError";
  }
}

/**
 * Parse ChkTeX's machine-readable format.  Only the first five separators
 * have meaning, so a `|` in the human message is preserved rather than
 * making the whole result invalid.
 */
export function parseChktexOutput(output: string): RawChktexLint[] {
  const lints: RawChktexLint[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/u)) {
    const match = /^([^|]*)\|(\d+)\|(\d+)\|(-?\d+)\|(\d+)\|(.*)$/u.exec(line);
    if (!match) continue;
    const lineNumber = Number(match[2]);
    const column = Number(match[3]);
    const length = Math.max(1, Number(match[4]));
    const number = Number(match[5]);
    const message = match[6].trim();
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || !Number.isSafeInteger(column) || column < 1 || !message) continue;
    const key = `${lineNumber}:${column}:${length}:${number}:${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lints.push({ line: lineNumber, column, length, number: Number.isSafeInteger(number) ? number : null, message });
  }
  return lints;
}

function cacheKey(source: string, filePath: string): string {
  return createHash("sha256").update(filePath.toLowerCase()).update("\0").update(source).digest("base64url");
}

/**
 * Optional host-side ChkTeX integration.  ChkTeX is intentionally run as a
 * bounded, process-wide queue: at most eight projects/users consume a checker
 * process at once, and a newer revision replaces obsolete waiting work in its
 * own browser lane.  The caller still debounces edits; this is the server-side
 * backstop for multiple tabs and collaborators.
 */
export class ChktexService {
  private availability: "unknown" | "available" | "unavailable" = "unknown";
  private lastUnavailableAt = 0;
  private probePromise: Promise<void> | null = null;
  private readonly queued = new Set<ScheduledCheck>();
  private readonly waitingByLane = new Map<string, ScheduledCheck>();
  private readonly runningByLane = new Map<string, ScheduledCheck>();
  private readonly latestSequenceByLane = new Map<string, LaneSequence>();
  private readonly inFlight = new Map<string, Promise<RawChktexLint[]>>();
  private readonly scheduledByKey = new Map<string, ScheduledCheck>();
  private readonly cache = new Map<string, CachedResult>();
  private readonly activeScheduled = new Set<ScheduledCheck>();
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly activeOperations = new Set<Promise<void>>();
  private activeCount = 0;
  private disposed = false;

  constructor(private readonly command = "chktex") {}

  async preload(): Promise<void> {
    await this.ensureAvailable();
  }

  async lint(
    source: string,
    filePath = "main.tex",
    lane?: string,
    sequence?: number,
    signal?: AbortSignal
  ): Promise<RawChktexLint[]> {
    if (this.disposed) throw new ChktexUnavailableError("ChkTeX service stopped.");
    if (signal?.aborted) throw abortError(signal);
    const key = cacheKey(source, filePath);
    const laneKey = lane || null;
    if (laneKey && sequence !== undefined) this.acceptLaneSequence(laneKey, sequence, key);
    const waiting = laneKey ? this.waitingByLane.get(laneKey) : undefined;
    if (waiting?.key === key) return this.attachWaiter(waiting, laneKey, signal);
    if (laneKey && waiting) this.releaseWaitingLane(laneKey, waiting);
    const cacheable = Buffer.byteLength(source, "utf8") <= maxCachedSourceBytes;
    if (cacheable) {
      const cached = this.cachedResult(key);
      if (cached) return cached;
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      const scheduled = this.scheduledByKey.get(key);
      if (scheduled && !scheduled.cancelled) {
        const resultPromise = this.attachWaiter(scheduled, laneKey, signal);
        if (!scheduled.started) this.drain();
        return resultPromise;
      }
      return existing;
    }

    let resolve!: (lints: RawChktexLint[]) => void;
    let reject!: (error: unknown) => void;
    const operation = new Promise<RawChktexLint[]>((resolveOperation, rejectOperation) => {
      resolve = resolveOperation;
      reject = rejectOperation;
    });
    const scheduled: ScheduledCheck = {
      key, source, started: false, cancelled: false,
      controller: new AbortController(),
      lanes: new Set(), activeLanes: new Set(), waiters: new Set(), unscopedWaiters: 0,
      promise: operation, resolve, reject
    };
    this.inFlight.set(key, operation);
    this.scheduledByKey.set(key, scheduled);
    const resultPromise = this.attachWaiter(scheduled, laneKey, signal);
    this.queued.add(scheduled);
    void operation.then(
      (lints) => { if (cacheable) this.cacheResult(key, lints); },
      () => undefined
    ).finally(() => {
      if (this.inFlight.get(key) === operation) this.inFlight.delete(key);
      if (this.scheduledByKey.get(key) === scheduled) this.scheduledByKey.delete(key);
    });
    this.drain();
    return resultPromise;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const stopped = new ChktexUnavailableError("ChkTeX service stopped.");
    for (const scheduled of [...this.queued]) {
      if (scheduled.started || scheduled.cancelled) continue;
      scheduled.cancelled = true;
      this.discardQueued(scheduled);
      scheduled.reject(stopped);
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
    this.inFlight.clear();
    this.scheduledByKey.clear();
    this.cache.clear();
  }

  private attachWaiter(scheduled: ScheduledCheck, laneKey: string | null, signal?: AbortSignal): Promise<RawChktexLint[]> {
    const waiter: CheckWaiter = { lane: laneKey };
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
    return new Promise<RawChktexLint[]>((resolve, reject) => {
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

  private releaseAbortedWaiter(scheduled: ScheduledCheck, waiter: CheckWaiter): void {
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
      if (!scheduled.started) this.cancelScheduled(scheduled);
      else this.abortRunning(scheduled);
    }
    if (releasedRunningLane || (releasedWaitingLane && hasDemand)) this.drain();
  }

  private releaseWaitingLane(lane: string, scheduled: ScheduledCheck): void {
    if (this.waitingByLane.get(lane) === scheduled) this.waitingByLane.delete(lane);
    const removedLane = scheduled.lanes.delete(lane);
    for (const waiter of scheduled.waiters) {
      if (waiter.lane === lane) scheduled.waiters.delete(waiter);
    }
    if (scheduled.started || scheduled.cancelled) return;
    if (scheduled.unscopedWaiters > 0 || scheduled.lanes.size > 0) {
      if (removedLane) this.drain();
      return;
    }
    this.cancelScheduled(scheduled);
  }

  private abortRunning(scheduled: ScheduledCheck): void {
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

  private cancelScheduled(scheduled: ScheduledCheck): void {
    if (scheduled.started || scheduled.cancelled) return;
    scheduled.cancelled = true;
    for (const lane of scheduled.lanes) if (this.waitingByLane.get(lane) === scheduled) this.waitingByLane.delete(lane);
    scheduled.lanes.clear();
    if (this.inFlight.get(scheduled.key) === scheduled.promise) this.inFlight.delete(scheduled.key);
    if (this.scheduledByKey.get(scheduled.key) === scheduled) this.scheduledByKey.delete(scheduled.key);
    this.discardQueued(scheduled);
    scheduled.reject(new ChktexLintSupersededError());
  }

  private discardQueued(scheduled: ScheduledCheck): void {
    this.queued.delete(scheduled);
    scheduled.source = "";
  }

  private acceptLaneSequence(lane: string, sequence: number, key: string): void {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new ChktexLintSupersededError();
    const now = Date.now();
    for (const [knownLane, state] of this.latestSequenceByLane) {
      if (now - state.seenAt > laneSequenceRetentionMs) this.latestSequenceByLane.delete(knownLane);
    }
    const previous = this.latestSequenceByLane.get(lane);
    if (previous && (sequence < previous.sequence || (sequence === previous.sequence && previous.key !== key))) {
      throw new ChktexLintSupersededError();
    }
    this.latestSequenceByLane.delete(lane);
    this.latestSequenceByLane.set(lane, { sequence, key, seenAt: now });
    while (this.latestSequenceByLane.size > maxTrackedLaneSequences) {
      const oldest = this.latestSequenceByLane.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.latestSequenceByLane.delete(oldest);
    }
  }

  private nextRunnableScheduled(): ScheduledCheck | undefined {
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
    while (!this.disposed && this.activeCount < maxConcurrency) {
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

  private async runScheduled(scheduled: ScheduledCheck): Promise<void> {
    const { source, controller } = scheduled;
    scheduled.source = "";
    try {
      scheduled.resolve(await this.lintOnce(source, controller.signal));
    } catch (error) {
      scheduled.reject(error);
    }
  }

  private async ensureAvailable(): Promise<void> {
    if (this.disposed) throw new ChktexUnavailableError("ChkTeX service stopped.");
    if (this.availability === "available") return;
    if (this.availability === "unavailable" && Date.now() - this.lastUnavailableAt < unavailableRetryMs) {
      throw new ChktexUnavailableError(`The optional ${this.command} command is not available.`);
    }
    if (this.probePromise) return this.probePromise;
    this.probePromise = this.runCommand(["--version"], "", commandProbeTimeoutMs, 64 * 1024)
      .then(({ code, stdout, stderr }) => {
        if (code !== 0) throw new Error((stderr || stdout).trim() || `${this.command} exited with code ${code}`);
        this.availability = "available";
      })
      .catch((error) => {
        this.availability = "unavailable";
        this.lastUnavailableAt = Date.now();
        const detail = error instanceof Error ? error.message : String(error);
        throw new ChktexUnavailableError(`The optional ${this.command} command is unavailable: ${detail}`);
      })
      .finally(() => { this.probePromise = null; });
    return this.probePromise;
  }

  private async lintOnce(source: string, signal: AbortSignal): Promise<RawChktexLint[]> {
    await this.ensureAvailable();
    if (signal.aborted) throw abortError(signal);
    // With no filename ChkTeX reads stdin. Passing `-` is interpreted as a
    // literal filename by ChkTeX 1.7.x and silently produces no diagnostics.
    // Only the active editor buffer is submitted. Disable ChkTeX's recursive
    // \input traversal so diagnostics from another file cannot be mapped onto
    // this buffer's line and column numbers.
    const result = await this.runCommand(["-q", "-I0", "-f", outputFormat], source, checkTimeoutMs, maxOutputBytes, signal);
    // ChkTeX commonly exits with 2 when it found warnings. Some packaged
    // releases use 1 for the same condition, so a structured diagnostic also
    // makes either status successful; a non-zero status without diagnostics is
    // still an execution failure.
    const lints = parseChktexOutput(result.stdout);
    const expectedDiagnosticExit = (result.code === 1 || result.code === 2) && lints.length > 0;
    if (result.code !== 0 && !expectedDiagnosticExit) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(detail || `${this.command} exited with code ${result.code}`);
    }
    return lints;
  }

  private cachedResult(key: string): RawChktexLint[] | null {
    const cached = this.cache.get(key);
    if (!cached || cached.expiresAt < Date.now()) {
      this.cache.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, cached);
    return cached.lints;
  }

  private cacheResult(key: string, lints: RawChktexLint[]): void {
    this.cache.set(key, { expiresAt: Date.now() + cacheTtlMs, lints });
    while (this.cache.size > maxCachedResults) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  protected runCommand(
    args: string[],
    input: string,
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
        reject(new ChktexUnavailableError("ChkTeX service stopped."));
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(this.command, args, {
          env: { ...process.env, LC_ALL: "C" }, shell: false, windowsHide: true, detached: detachedProcessGroup(),
          stdio: ["pipe", "pipe", "pipe"]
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
      let timedOut = false;
      let terminationError: Error | undefined;
      const onAbort = () => terminate(abortError(signal));
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        callback();
      };
      const terminate = (error: Error): void => {
        if (terminationError || settled) return;
        terminationError = error;
        void stopProcessTree(child).then(() => finish(() => reject(error)), (failure: unknown) => finish(() => reject(failure)));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        void stopProcessTree(child).catch((error) => finish(() => reject(error)));
      }, timeoutMs);
      const collect = (target: Buffer[]) => (chunk: Buffer): void => {
        outputBytes += chunk.length;
        if (outputBytes > outputLimit) {
          terminate(new Error(`${this.command} produced too much output.`));
          return;
        }
        target.push(chunk);
      };
      child.stdout?.on("data", collect(stdout));
      child.stderr?.on("data", collect(stderr));
      child.stdin?.on("error", (error) => terminate(error));
      child.once("error", (error) => finish(() => {
        if (timedOut) return reject(new Error(`${this.command} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`));
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return reject(new ChktexUnavailableError(`The optional ${this.command} command is not available.`));
        reject(error);
      }));
      child.once("close", (code) => {
        clearTimeout(timer);
        afterProcessStop(child, () => finish(() => {
          if (terminationError) return reject(terminationError);
          if (timedOut) return reject(new Error(`${this.command} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`));
          resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
        }), (error: unknown) => finish(() => reject(error)));
      });
      child.stdin?.end(input);
    });
  }
}
