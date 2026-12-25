import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { compileRunPdf, compileMainFile, compilePdfUrl, compiledPdfEngine, pdfResponseMetadata } from "./compileArtifacts.js";
import {
  captureCompileSnapshot,
  cleanCompileCache,
  CompileCancelledError,
  compileProject,
  discardCompileSnapshot,
  hasCompileCache,
  publishCompileArtifacts,
  publishedCompileArtifacts,
  successfulCompileDiagnostics,
  type CompileSnapshot,
  type ProjectCompileCoordinator
} from "./compiler.js";
import { parseCompileDiagnostics } from "./compileDiagnostics.js";
import type { CollaborationService } from "./collaboration.js";
import { isEngine, type Config, type LatexEngine } from "./config.js";
import type { DatabaseConnection, UserRow } from "./db.js";
import { httpError } from "./http.js";
import type { MetricRegistry } from "./metrics.js";
import type { ProjectMutationCoordinator } from "./projectMutations.js";
import { accessibleProject, type AccessibleProject } from "./projects.js";
import { hasSubmissionInputRecord } from "./submissionPackage.js";
import { hasWindowsQuery } from "./windowsSyncTeX.js";

export interface ProjectCompileContext {
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  compileCoordinator: ProjectCompileCoordinator;
  metrics: MetricRegistry;
  pruneCompileRuns: (projectId: string) => void;
}

const now = (): string => new Date().toISOString();
const timingDuration = (milliseconds: number): number => Math.round(milliseconds * 10) / 10;
const MAX_SNAPSHOT_ATTEMPTS = 3;

function mainDocumentChangedError(): Error {
  return httpError(409, "MAIN_DOCUMENT_CHANGED");
}

function throwIfCompileCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new CompileCancelledError();
}

class CompileSnapshotBusyError extends Error {
  readonly code = "COMPILE_SNAPSHOT_BUSY";

  constructor() {
    super("COMPILE_SNAPSHOT_BUSY");
    this.name = "CompileSnapshotBusyError";
  }
}

interface ProjectCompileRequest {
  id: string;
  user: UserRow;
  body: { mainFile?: unknown; engine?: unknown };
  authorize: () => AccessibleProject;
  checkAdmission?: () => void;
  warn: (error: unknown, directory: string) => void;
}

// Authorization belongs to one caller, even when the queue shares its job.
class CompileAccessLost extends Error {
  constructor(readonly request: ProjectCompileRequest, readonly mainFile: string, cause: unknown) {
    super("Compile authorization changed", { cause });
  }
}

/** The web and MCP transports use the same compile queue and publication path. */
export async function executeProjectCompile(context: ProjectCompileContext, request: ProjectCompileRequest) {
  let retryTarget: string | undefined;
  for (;;) {
    try {
      return await compileAttempt(context, request, retryTarget);
    } catch (error) {
      if (!(error instanceof CompileAccessLost)) throw error;
      request.checkAdmission?.();
      if (error.request === request) throw error.cause;
      // A different caller lost authorization before the compiler started.
      // Re-admit a coalesced request once, under its own current permissions.
      if (retryTarget !== undefined) {
        request.authorize();
        throw httpError(409, "COMPILE_SNAPSHOT_BUSY");
      }
      retryTarget = error.mainFile;
    }
  }
}

async function compileAttempt(context: ProjectCompileContext, request: ProjectCompileRequest, retryTarget?: string) {
  const { id, user, body, authorize, checkAdmission, warn } = request;
  const { config, db, collaboration, projectMutations, compileCoordinator, metrics, pruneCompileRuns } = context;
  const requestStartedAt = performance.now();
  const initialProject = authorize();
  const requestedEngine = body.engine;
  if (requestedEngine !== undefined && !isEngine(requestedEngine)) throw httpError(400, "REQUEST_INVALID");
  // For this run only; part of the compile generation and cache key, so a
  // request for another engine is neither coalesced nor treated as up to date.
  const withRequestedEngine = <T extends { engine: LatexEngine }>(row: T): T => {
    const engine = requestedEngine ?? row.engine;
    if (!config.allowedEngines.includes(engine)) throw httpError(422, "LATEX_ENGINE_UNAVAILABLE", { engine });
    return engine === row.engine ? row : { ...row, engine };
  };
  withRequestedEngine(initialProject);
  const requestedMainFile = typeof body.mainFile === "string" && body.mainFile ? body.mainFile : null;
  const initialMainFile = compileMainFile(config, id, initialProject.main_file, body.mainFile);
  if (!initialMainFile) throw httpError(400, "MAIN_DOCUMENT_INVALID");
  if (retryTarget !== undefined && retryTarget !== initialMainFile) throw mainDocumentChangedError();
  const runId = randomUUID();

  // Admission must stay cheap. In particular, do not call
  // captureCompileSnapshot here: several collaborators can reach this
  // endpoint at the same time, and the coordinator needs to coalesce them
  // before any project files are copied or hashed.
  const admission = await projectMutations.runSnapshot(id, () => {
    checkAdmission?.();
    const currentProject = authorize();
    const currentMainFile = compileMainFile(config, id, currentProject.main_file, body.mainFile);
    if (!currentMainFile) throw httpError(400, "MAIN_DOCUMENT_INVALID");
    if (!requestedMainFile && currentMainFile !== initialMainFile) {
      throw mainDocumentChangedError();
    }
    // flushProject() is also the final durability barrier for collaborative
    // edits. Its revision is stable for a no-op flush, so concurrent
    // admissions observe the same generation without reading file contents.
    const revisionBeforeFlush = collaboration.currentRevision(id);
    const receipt = collaboration.hasPendingChanges(id) ? projectMutations.flushProject(id) : null;
    const refreshedProject = authorize();
    const generationRevision = receipt?.revision ?? revisionBeforeFlush;
    const project = withRequestedEngine(refreshedProject);
    const admissionResult = {
      project,
      mainFile: currentMainFile,
      generation: compileRequestGeneration(
        project,
        generationRevision,
        collaboration.currentGeneration(id),
        config.extraArgs
      )
    };
    // Insert the queued probe while the project lock is still held. A
    // concurrent clean request must observe this row before the compile
    // coordinator starts copying a snapshot.
    db.prepare("INSERT INTO compile_runs (id, project_id, requested_by, main_file, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)")
      .run(runId, id, user.id, currentMainFile, now());
    return admissionResult;
  });
  let project = admission.project;
  let mainFile = admission.mainFile;
  const requestedBy = { id: user.id, username: user.username, name: user.display_name };
  let phase: "queued" | "running" | "succeeded" | "failed" = "queued";
  let snapshotStale = false;
  let snapshotGeneration: string | null = null;
  const refreshSnapshotStale = () => {
    if (!snapshotGeneration) return;
    if (collaboration.hasPendingChanges(id)) {
      snapshotStale = true;
      return;
    }
    const currentProject = accessibleProject(db, id, user);
    if (!currentProject) return;
    const currentGeneration = compileRequestGeneration(
      withRequestedEngine(currentProject),
      collaboration.currentRevision(id),
      collaboration.currentGeneration(id),
      config.extraArgs
    );
    if (currentGeneration !== snapshotGeneration) snapshotStale = true;
  };
  const broadcast = (stateRunId: string = runId) => collaboration.signalCompileState(id, {
    mainFile, runId: stateRunId, status: phase, requestedBy, updatedAt: now(),
    ...(phase === "succeeded" && snapshotStale ? { stale: true } : {})
  });
  const result = await compileCoordinator.request({
    projectId: id,
    target: mainFile,
    runId,
    // This key is computed before snapshot creation. The content digest
    // returned by captureCompileSnapshot is only the result revision.
    generation: admission.generation,
    onQueued: broadcast,
    onSelected: broadcast,
    onDiscarded: () => {
      db.prepare("DELETE FROM compile_runs WHERE id = ? AND status = 'queued'").run(runId);
    },
    onCancelled: () => {
      phase = "failed";
      db.prepare("UPDATE compile_runs SET status = 'failed', log = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')")
        .run(new CompileCancelledError().message, now(), runId);
      broadcast();
    },
    // The compile reservation protects the shared compiler cache and
    // prevents Git/cleanup/deletion from replacing the project while
    // latexmk is running, but it deliberately does not occupy the ordinary
    // project queue for the duration of the subprocess.
    execute: async (signal) => projectMutations.runCompile(id, async () => {
      let snapshot: CompileSnapshot | null = null;
      let snapshotMs = 0;
      const snapshotStartedAt = performance.now();
      const authorizeQueued = () => {
        try { return authorize(); }
        catch (error) { throw new CompileAccessLost(request, mainFile, error); }
      };
      try {
        throwIfCompileCancelled(signal);
        // Revalidate settings after queued source operations. Do not use the
        // in-memory collaboration revision to skip before a snapshot: it is
        // not a durable content version and can collide after a room restart
        // or reconnect.
        // Flush and revalidate inside the same reservation used for capture.
        // Releasing a separate validation lock first only repeats this work.
        const captured = await projectMutations.runSerialized(id, async () => {
          throwIfCompileCancelled(signal);
          const currentProject = authorizeQueued();
          const currentMainFile = compileMainFile(config, id, currentProject.main_file, body.mainFile);
          if (!currentMainFile) throw new Error("Selected main document is no longer available");
          if (!requestedMainFile && currentMainFile !== mainFile) throw mainDocumentChangedError();
          project = withRequestedEngine(currentProject);
          mainFile = currentMainFile;
          // Capture only after all exclusive source-tree operations queued
          // before this request have completed. A collaboration barrier
          // keeps autosave and explicit flushes from changing the source
          // directory while the asynchronous copy is in progress.
          for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
            const revisionBeforeFlush = collaboration.currentRevision(id);
            const receipt = collaboration.hasPendingChanges(id) ? projectMutations.flushProject(id) : null;
            const expectedRevision = receipt?.revision ?? revisionBeforeFlush;
            const generationKey = compileRequestGeneration(
              project,
              expectedRevision,
              collaboration.currentGeneration(id),
              config.extraArgs
            );
            let candidate: CompileSnapshot | null = null;
            let captureError: unknown = null;
            let releaseError: unknown = null;
            let afterBarrierRevision: number | null = null;
            collaboration.beginSnapshotBarrier(id);
            try {
              candidate = await captureCompileSnapshot(config, id, runId, {
                mainFile,
                engine: project.engine,
                latexmkrc: project.latexmkrc,
                extraArgs: config.extraArgs,
                generation: generationKey
              });
              throwIfCompileCancelled(signal);
            } catch (error) {
              captureError = error;
            }
            try {
              const afterBarrier = collaboration.endSnapshotBarrier(id);
              afterBarrierRevision = afterBarrier?.revision ?? collaboration.currentRevision(id);
            } catch (error) {
              releaseError = error;
            }
            if (captureError) {
              if (candidate) discardCompileSnapshot(candidate);
              throw captureError;
            }
            if (releaseError) {
              if (candidate) discardCompileSnapshot(candidate);
              throw releaseError;
            }
            if (!candidate) throw new Error("Unable to create a compile snapshot");
            // The barrier makes the candidate internally consistent. Edits
            // that arrive while files are being copied stay in Yjs memory
            // and are flushed only after the barrier is released; they do
            // not make the candidate a mixed or unsafe snapshot. Keep the
            // snapshot and surface that it predates those newer edits.
            const stable = collaboration.isStable(id, afterBarrierRevision);
            if (stable) {
              snapshotStale = afterBarrierRevision !== expectedRevision;
              snapshotGeneration = candidate.generation ?? null;
              return candidate;
            }
            discardCompileSnapshot(candidate);
          }
          throw new CompileSnapshotBusyError();
        }, { preflight: () => { throwIfCompileCancelled(signal); authorizeQueued(); } });
        snapshot = captured;
        throwIfCompileCancelled(signal);
        authorizeQueued();
        snapshotMs = performance.now() - snapshotStartedAt;
        metrics.record("compile.snapshot", snapshotMs);

        const published = publishedCompileArtifacts(config, id, mainFile);
        const publishedRun = published ? db.prepare(`SELECT id, status, log, finished_at
          FROM compile_runs WHERE id = ? AND project_id = ?`).get(published.runId, id) as {
            id: string; status: string; log: string; finished_at: string | null;
          } | undefined : undefined;
        // The current queued row is intentionally excluded. It is a request
        // probe, not evidence that the last successful compile is stale.
        const latestRun = db.prepare(`SELECT id, status FROM compile_runs
          WHERE project_id = ? AND main_file = ? AND id <> ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(id, mainFile, runId) as {
            id: string; status: string;
          } | undefined;
        const activeRun = db.prepare(`SELECT 1 AS active FROM compile_runs
          WHERE project_id = ? AND main_file = ? AND id <> ? AND status IN ('queued', 'running') LIMIT 1`).get(id, mainFile, runId);
        if (!activeRun && published && publishedRun?.status === "succeeded"
          && latestRun?.id === publishedRun.id && snapshot.revision === published.revision
          && (process.platform !== "win32" || !published.synctex || hasWindowsQuery(published.source))
          && hasCompileCache(config, id, mainFile) && hasSubmissionInputRecord(published.source)) {
          discardCompileSnapshot(snapshot);
          snapshot = null;
          db.prepare("DELETE FROM compile_runs WHERE id = ? AND status = 'queued'").run(runId);
          phase = "succeeded";
          // The probe row was deleted, so broadcast the retained run that
          // clients can actually resolve from SQLite and the manifest.
          broadcast(published.runId);
          return {
            runId: published.runId,
            ok: true,
            skipped: true,
            stale: snapshotStale,
            log: publishedRun.log ?? "",
            diagnostics: await successfulCompileDiagnostics(publishedRun.log ?? "", mainFile, published.output),
            pdfPath: null,
            synctexPath: published.synctex,
            revision: published.revision,
            snapshotMs
          };
        }

        phase = "running";
        db.prepare("UPDATE compile_runs SET status = 'running' WHERE id = ?").run(runId);
        broadcast();
        let compiled;
        try {
          compiled = await compileProject(config, snapshot, mainFile, project.engine, project.latexmkrc, { signal });
          refreshSnapshotStale();
          if (compiled.ok && compiled.pdfPath) {
            throwIfCompileCancelled(signal);
            const publishStartedAt = performance.now();
            // Publishing is short and atomic, but still goes through the
            // ordinary project queue so it cannot overlap a source-tree
            // archive/read or another output mutation. The long latexmk
            // process above remains outside that queue.
            await projectMutations.runSerialized(id, () => {
              throwIfCompileCancelled(signal);
              if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) {
                throw new Error("Project was deleted before compile artifacts could be published.");
              }
              publishCompileArtifacts(config, id, snapshot!, compiled!, warn);
            }, { flush: false });
            refreshSnapshotStale();
            if (compiled.timings) {
              compiled.timings.publishMs = performance.now() - publishStartedAt;
              compiled.timings.totalMs += compiled.timings.publishMs;
            }
          } else {
            discardCompileSnapshot(snapshot);
            snapshot = null;
          }
        } catch (error) {
          if (snapshot) discardCompileSnapshot(snapshot);
          snapshot = null;
          compiled = {
            ok: false,
            ...(error instanceof CompileCancelledError ? { cancelled: true } : {}),
            log: error instanceof Error ? error.message : String(error),
            diagnostics: parseCompileDiagnostics(error instanceof Error ? error.message : String(error), "failed"),
            pdfPath: null,
            synctexPath: null
          };
        }
        // A killed latexmk can leave an incomplete dependency database in
        // the incremental cache. Keep the last published PDF, but make the
        // next requested compile a clean rebuild instead of trusting that
        // partial state.
        if (compiled.cancelled) cleanCompileCache(config, id, mainFile);
        phase = compiled.ok ? "succeeded" : "failed";
        db.prepare("UPDATE compile_runs SET status = ?, log = ?, finished_at = ? WHERE id = ?")
          .run(phase, compiled.log, now(), runId);
        broadcast();
        return { ...compiled, runId, revision: snapshot?.revision ?? admission.generation, stale: snapshotStale, snapshotMs };
      } catch (error) {
        if (snapshot) discardCompileSnapshot(snapshot);
        if (error instanceof CompileAccessLost) {
          db.prepare("DELETE FROM compile_runs WHERE id = ? AND status = 'queued'").run(runId);
          collaboration.refreshCompileStates(id);
          throw error;
        }
        if (error instanceof CompileSnapshotBusyError) {
          snapshotMs = performance.now() - snapshotStartedAt;
          metrics.record("compile.snapshot", snapshotMs);
          phase = "failed";
          db.prepare("DELETE FROM compile_runs WHERE id = ? AND status = 'queued'").run(runId);
          broadcast();
          return {
            ok: false,
            retryable: true,
            errorCode: error.code,
            log: error.message,
            diagnostics: { warnings: [], errors: [] },
            pdfPath: null,
            synctexPath: null,
            runId,
            revision: admission.generation,
            snapshotMs
          };
        }
        const log = error instanceof Error ? error.message : String(error);
        phase = "failed";
        db.prepare("UPDATE compile_runs SET status = 'failed', log = ?, finished_at = ? WHERE id = ?")
          .run(log, now(), runId);
        broadcast();
        return {
          ok: false,
          ...(error instanceof CompileCancelledError ? { cancelled: true } : {}),
          log,
          diagnostics: parseCompileDiagnostics(log, "failed"),
          pdfPath: null,
          synctexPath: null,
          runId,
          revision: admission.generation,
          snapshotMs
        };
      }
    }),
  });
  const completed = db.prepare("SELECT finished_at FROM compile_runs WHERE id = ?").get(result.runId) as {
    finished_at: string | null;
  } | undefined;
  const requestMs = performance.now() - requestStartedAt;
  metrics.record("compile.request", requestMs);
  if (result.retryable) {
    await projectMutations.runSerialized(id, () => { pruneCompileRuns(id); }, { flush: false });
    const serverTiming = [
      `snapshot;dur=${timingDuration(result.snapshotMs ?? 0)}`,
      `total;dur=${timingDuration(requestMs)}`
    ].join(", ");
    return { response: null, serverTiming, errorCode: result.errorCode ?? "COMPILE_SNAPSHOT_BUSY" };
  }
  if (result.timings) {
    metrics.record("compile.cacheSync", result.timings.cacheSyncMs);
    metrics.record("compile.latexmk", result.timings.latexmkMs);
    metrics.record("compile.artifactCopy", result.timings.artifactCopyMs);
  }
  await projectMutations.runSerialized(id, () => { pruneCompileRuns(id); }, { flush: false });
  const timings = result.timings
    ? { snapshotMs: result.snapshotMs ?? 0, ...result.timings, requestMs }
    : { snapshotMs: result.snapshotMs ?? 0, requestMs };
  const responsePdf = result.ok ? compileRunPdf(config, id, mainFile, result.runId) : null;
  const pdfMetadata = pdfResponseMetadata(config, responsePdf?.path ?? null);
  const serverTiming = [
    `snapshot;dur=${timingDuration(result.snapshotMs ?? 0)}`,
    result.timings ? `cache;dur=${timingDuration(result.timings.cacheSyncMs)}` : "",
    result.timings ? `latexmk;dur=${timingDuration(result.timings.latexmkMs)}` : "",
    result.timings ? `artifacts;dur=${timingDuration(result.timings.artifactCopyMs)}` : "",
    result.timings?.publishMs !== undefined ? `publish;dur=${timingDuration(result.timings.publishMs)}` : "",
    `total;dur=${timingDuration(requestMs)}`
  ].filter(Boolean).join(", ");
  return { serverTiming, response: {
    mainFile, runId: result.runId, ok: result.ok, cancelled: result.cancelled === true, skipped: result.skipped === true, log: result.log, diagnostics: result.diagnostics,
    pdfUrl: result.ok ? compilePdfUrl(config, id, mainFile, result.runId) : null,
    pdfCompiledAt: result.ok ? completed?.finished_at ?? null : null,
    pdfEngine: await compiledPdfEngine(responsePdf?.path),
    stale: result.stale === true,
    ...pdfMetadata,
    timings
  } };
}

function compileRequestGeneration(
  project: { main_file: string; engine: string; latexmkrc: string | null },
  persistedRevision: number | null,
  sourceGeneration: number,
  extraArgs: readonly string[]
): string {
  return JSON.stringify({
    mainFile: project.main_file,
    engine: project.engine,
    latexmkrc: project.latexmkrc,
    persistedRevision,
    sourceGeneration,
    extraArgs
  });
}
