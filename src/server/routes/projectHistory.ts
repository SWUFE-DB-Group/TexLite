import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import type { Config } from "../config.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes } from "../collaboration.js";
import type { DatabaseConnection } from "../db.js";
import { normalizeAgentChangeLineEndings } from "../agentChanges.js";
import { hashText, MAX_SELECTION_HISTORY_OFFSET, type ProjectEditHistoryService } from "../editHistory.js";
import type { HistoryReason, ProjectHistoryService } from "../history.js";
import { HISTORY_RETENTION_DELAY_MS } from "../historyRetention.js";
import { resolveSourcePath, safeRelativePath } from "../files.js";
import { apiError, contentDisposition, httpError } from "../http.js";
import { CompileCancelledError, type CompileQueue } from "../compiler.js";
import { renderSnapshotDiff, snapshotDiffMain, supplySnapshotDiffImages } from "../snapshotDiff.js";
import { MAX_TEXT_PREVIEW_BYTES } from "../limits.js";
import { defaultHistoryTracking, historyDiffCandidate } from "../../shared/historyTracking.js";
import type { AgentChangeFile } from "../../shared/agentProtocol.js";
import { defaultSnapshotDiffStyle, isSnapshotDiffStyle } from "../../shared/snapshotDiff.js";

/** Files with agent changes examined per request; the newest edits matter most. */
const MAX_AGENT_CHANGE_FILES = 200;
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import { accessibleProject, canEdit } from "../projects.js";
import {
  commentsSummaryForProject,
  projectJson,
  projectTextSnapshot,
  reanchorProjectSnapshot,
  requireEditableProject,
  requireProjectOwnerPermission,
  tagsForProject,
  text,
  touchProject
} from "./projectShared.js";

interface ProjectHistoryRouteContext {
  config: Config;
  db: DatabaseConnection;
  history: ProjectHistoryService;
  compileQueue: CompileQueue;
  shutdownSignal: AbortSignal;
  editHistory: ProjectEditHistoryService;
  clearPendingEdits: (id: string) => void;
  scheduleHistoryRetention: (id: string) => void;
  projectMutations: ProjectMutationCoordinator;
  recordHistory: (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[]) => unknown;
}

/** Register retained project version listing, inspection, restoration, and cleanup routes. */
export function registerProjectHistoryRoutes(app: FastifyInstance, context: ProjectHistoryRouteContext): void {
  const { config, db, history, editHistory, projectMutations, recordHistory } = context;
  const activeDiffUsers = new Set<string>();

  app.get("/api/projects/:id/edit-history/stats", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (accessibleProject(db, id, user)?.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    return editHistory.stats(id);
  });

  app.delete("/api/projects/:id/edit-history", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (accessibleProject(db, id, user)?.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    return await projectMutations.runWrite(id, () => {
      editHistory.clear(id);
      context.clearPendingEdits(id);
      return editHistory.stats(id);
    }, { preflight: () => { requireProjectOwnerPermission(db, id, user); } });
  });

  /**
   * Return only author-attributed edits that can be mapped to the caller's
   * current selection. Recovery snapshots live under /history and deliberately
   * remain a separate concern.
   */
  app.get("/api/projects/:id/edit-history", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { path?: string; start?: string; end?: string; limit?: string; offset?: string; sourceHash?: string };
    if (typeof query.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(query.sourceHash)) return apiError(reply, 400, "REQUEST_INVALID");
    let filePath: string;
    try { filePath = safeRelativePath(query.path ?? ""); }
    catch { return apiError(reply, 400, "REQUEST_INVALID"); }
    if (!isCollaborativeTextFile(filePath)) return apiError(reply, 400, "REQUEST_INVALID");
    const start = parseOffset(query.start);
    const end = parseOffset(query.end);
    if (start === null || end === null || start === end) return apiError(reply, 400, "REQUEST_INVALID");
    const requestedLimit = parseOffset(query.limit);
    const offset = query.offset === undefined ? 0 : parseOffset(query.offset);
    if (offset === null || offset > MAX_SELECTION_HISTORY_OFFSET) return apiError(reply, 400, "REQUEST_INVALID");
    return await projectMutations.runConsistentRead(id, () => {
      const source = resolveSourcePath(config, id, filePath);
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) return apiError(reply, 404, "FILE_NOT_FOUND", { path: filePath });
      if (fs.statSync(source).size > maxCollaborativeFileBytes(config)) return apiError(reply, 413, "FILE_TOO_LARGE", { path: filePath });
      const content = fs.readFileSync(source, "utf8");
      if (hashText(content) !== query.sourceHash) return apiError(reply, 409, "SELECTION_HISTORY_SOURCE_CHANGED");
      if (start > end || end > content.length) return apiError(reply, 400, "REQUEST_INVALID");
      return editHistory.selectionHistory(id, filePath, content, start, end, requestedLimit ?? undefined, offset);
    }, { preflight: () => {
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
    } });
  });

  /**
   * The caller's own coding-agent changes across the project, mapped to the
   * current sources. Other users' agent work is never returned. Read-only:
   * which changes were reviewed is kept by the browser.
   */
  app.get("/api/projects/:id/agent-changes", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    // Everything below is synchronous, so no autosave can interleave with it.
    return await projectMutations.runSnapshot(id, () => {
      const paths = (db.prepare(`SELECT DISTINCT file_path FROM project_edit_segments
        WHERE project_id = ? AND author_id = ? AND has_agent = 1 AND agent_review_retired = 0 ORDER BY file_path LIMIT ?`)
        .all(id, user.id, MAX_AGENT_CHANGE_FILES) as Array<{ file_path: string }>).map((row) => row.file_path);
      // A running agent's newest write may not have reached the edit chain yet.
      // Its file would not match the chain's end and look as if it had no changes.
      try { projectMutations.reconcileExternalSources(id, paths); }
      catch { /* The writer's next scan reports this and stops the task. */ }
      projectMutations.flushProject(id);
      const files: AgentChangeFile[] = [];
      for (const filePath of paths) {
        if (!isCollaborativeTextFile(filePath)) continue;
        let source: string;
        try { source = resolveSourcePath(config, id, filePath); }
        catch { continue; }
        if (!fs.existsSync(source) || !fs.statSync(source).isFile() || fs.statSync(source).size > maxCollaborativeFileBytes(config)) continue;
        const content = fs.readFileSync(source, "utf8");
        const changes = editHistory.agentChanges(id, filePath, content, user.id);
        if (changes.length) {
          const normalized = normalizeAgentChangeLineEndings(changes, content);
          files.push({ path: filePath, sourceHash: hashText(normalized.source), changes: [...normalized.changes] });
        }
      }
      return { files };
    }, { preflight: () => {
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
    } });
  });

  app.get("/api/projects/:id/history", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { limit?: unknown; before?: unknown; namedOnly?: unknown };
    if (query.before !== undefined && typeof query.before !== "string") return apiError(reply, 400, "REQUEST_INVALID");
    if (query.namedOnly !== undefined && query.namedOnly !== "0" && query.namedOnly !== "1") return apiError(reply, 400, "REQUEST_INVALID");
    const limit = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : 100;
    const page = history.listPage(id, Number.isFinite(limit) ? limit : 100, query.before, query.namedOnly === "1");
    return {
      versions: page.versions,
      nextCursor: page.nextCursor,
      stats: project.permission === "owner" ? history.stats(id) : null
    };
  });

  app.get("/api/projects/:id/history/files", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    return await projectMutations.runFilesystemRead(id, () => ({ files: history.trackedFiles(id) }), {
      preflight: () => { if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND"); }
    });
  });

  app.post("/api/projects/:id/history/diff-pdf", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const preflight = () => requireEditableProject(db, id, user);
    preflight();
    const body = request.body as { olderId?: unknown; newerId?: unknown; olderHash?: unknown; newerHash?: unknown; style?: unknown } | undefined;
    const olderId = body?.olderId;
    const newerId = body?.newerId;
    const olderHash = body?.olderHash;
    const newerHash = body?.newerHash;
    const style = body?.style === undefined ? defaultSnapshotDiffStyle : body.style;
    const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    if (typeof olderId !== "string" || typeof newerId !== "string" || olderId === newerId
      || !isHash(olderHash) || !isHash(newerHash) || !isSnapshotDiffStyle(style)) return apiError(reply, 400, "REQUEST_INVALID");
    if (activeDiffUsers.has(user.id)) return apiError(reply, 409, "HISTORY_DIFF_BUSY");
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, context.shutdownSignal]);
    const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    activeDiffUsers.add(user.id);
    try {
      const pdf = await context.compileQueue.add(async () => {
        const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "texlite-snapshot-diff-"));
        try {
          const [before, after] = await projectMutations.runSerialized(id, async () => {
            signal.throwIfAborted();
            preflight();
            const older = history.version(olderId, id);
            const newer = history.version(newerId, id);
            if (!older || !newer) throw httpError(404, "HISTORY_VERSION_NOT_FOUND");
            if (!older.label?.trim() || !newer.label?.trim() || !history.isEarlierVersion(id, olderId, newerId)) {
              throw httpError(422, "HISTORY_DIFF_NAMED_PAIR");
            }
            history.assertSnapshotHash(id, olderId, olderHash);
            history.assertSnapshotHash(id, newerId, newerHash);
            const before = history.manifest(id, olderId)!;
            const after = history.manifest(id, newerId)!;
            snapshotDiffMain(config, before, false);
            snapshotDiffMain(config, after, true);
            await history.materializeSnapshot(id, before, path.join(root, "old"), signal);
            await history.materializeSnapshot(id, after, path.join(root, "new"), signal);
            return [before, after] as const;
          }, { flush: false, preflight });
          preflight();
          return await renderSnapshotDiff(config, root, before, after, style, signal, (destination, imageSignal) =>
            projectMutations.runSerialized(id, () => supplySnapshotDiffImages(config, id, destination, imageSignal), { flush: false, preflight }));
        } finally {
          await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 })
            .catch((error) => request.log.warn({ err: error }, "Could not remove snapshot diff workspace"));
        }
      }, signal);
      signal.throwIfAborted();
      preflight();
      return reply.type("application/pdf").header("Cache-Control", "private, no-store")
        .header("Content-Disposition", contentDisposition("snapshot-diff.pdf", "inline")).send(pdf);
    } catch (error) {
      if (controller.signal.aborted && reply.raw.destroyed) return reply;
      if (signal.aborted || error instanceof CompileCancelledError) return apiError(reply, 503, "HISTORY_DIFF_CANCELLED");
      throw error;
    } finally {
      activeDiffUsers.delete(user.id);
      reply.raw.off("close", disconnect);
    }
  });

  app.patch("/api/projects/:id/history/files", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown; included?: unknown } | undefined;
    if (typeof body?.path !== "string" || (body.included !== null && typeof body.included !== "boolean")) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    const filePath = safeRelativePath(body.path);
    const included = body.included;
    return await projectMutations.runWrite(id, () => {
      // Commit the policy and its new baseline together. A failed snapshot
      // must not leave a setting that the client was told could not be saved.
      db.transaction(() => {
        history.setFileTracking(id, filePath, included);
        history.record(id, user.id, "file", [filePath], { deferRetention: true });
      })();
      context.scheduleHistoryRetention(id);
      return { files: history.trackedFiles(id) };
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.get("/api/projects/:id/history/:versionId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, versionId } = request.params as { id: string; versionId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const version = history.version(versionId, id);
    const manifest = history.manifest(id, versionId);
    if (!version || !manifest) return apiError(reply, 404, "HISTORY_VERSION_NOT_FOUND");
    const changedPaths = new Set(version.changedPaths);
    const deletedPaths = version.changedPaths.filter((filePath) => !manifest.files[filePath]);
    const previous = deletedPaths.length > 0 ? history.previousVersion(id, versionId) : null;
    const previousManifest = previous ? history.manifest(id, previous.id) : null;
    return {
      version,
      scoped: Boolean(manifest.tracking),
      settings: manifest.settings,
      files: [
        ...Object.entries(manifest.files).map(([filePath, file]) => ({
          path: filePath, size: file.size,
          ...(changedPaths.has(filePath) ? { textContent: history.isTextFile(id, filePath, file) } : {})
        })),
        ...deletedPaths.map((filePath) => ({ path: filePath, size: 0, deleted: true,
          textContent: history.isTextFile(id, filePath, previousManifest?.files[filePath]) }))
      ].sort((left, right) => left.path.localeCompare(right.path))
    };
  });

  app.get("/api/projects/:id/history/:versionId/file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, versionId } = request.params as { id: string; versionId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { path?: string; against?: string };
    const filePath = safeRelativePath(query.path ?? "");
    return await projectMutations.runConsistentRead(id, () => {
      const manifest = history.manifest(id, versionId);
      const version = history.version(versionId, id);
      if (!manifest || !version) return apiError(reply, 404, "HISTORY_VERSION_NOT_FOUND");
      if (!manifest.files[filePath] && !version.changedPaths.includes(filePath)) return apiError(reply, 404, "HISTORY_FILE_NOT_FOUND");
      if (!historyDiffCandidate(filePath)) return apiError(reply, 415, "HISTORY_FILE_PREVIEW_UNSUPPORTED", { path: filePath });
      const historicalExists = Boolean(manifest.files[filePath]);
      const historical = historicalExists ? history.readTextFile(id, versionId, filePath) : "";
      if (historical === null) return apiError(reply, 415, "HISTORY_FILE_PREVIEW_UNSUPPORTED", { path: filePath });
      let comparison = "";
      let comparisonExists = false;
      const previousVersion = query.against === "__previous__" ? history.previousVersion(id, versionId) : null;
      const against = query.against === "__previous__" ? previousVersion?.id ?? "__none__" : query.against;
      if (query.against) {
        const comparisonManifest = history.manifest(id, against!);
        if (against !== "__none__" && !comparisonManifest) return apiError(reply, 404, "HISTORY_VERSION_NOT_FOUND");
        if (comparisonManifest?.files[filePath]) {
          const text = history.readTextFile(id, against!, filePath);
          if (text === null) return apiError(reply, 415, "HISTORY_FILE_PREVIEW_UNSUPPORTED", { path: filePath });
          comparison = text;
          comparisonExists = true;
        }
      } else {
        const current = resolveSourcePath(config, id, filePath);
        if (fs.existsSync(current) && fs.statSync(current).isFile()) {
          if (fs.statSync(current).size > MAX_TEXT_PREVIEW_BYTES) return apiError(reply, 415, "HISTORY_FILE_PREVIEW_UNSUPPORTED", { path: filePath });
          const bytes = fs.readFileSync(current);
          if (!defaultHistoryTracking(filePath, bytes)) return apiError(reply, 415, "HISTORY_FILE_PREVIEW_UNSUPPORTED", { path: filePath });
          comparison = bytes.toString("utf8");
          comparisonExists = true;
        }
      }
      return { path: filePath, historical, comparison, historicalExists, comparisonExists, against: against ?? "current", previousVersion };
    }, { preflight: () => {
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
    } });
  });

  app.patch("/api/projects/:id/history/:versionId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, versionId } = request.params as { id: string; versionId: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { label?: unknown; snapshotHash?: unknown } | undefined;
    if (body?.snapshotHash !== undefined && (typeof body.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotHash))) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    const snapshotHash = typeof body?.snapshotHash === "string" ? body.snapshotHash : undefined;
    history.assertSnapshotHash(id, versionId, snapshotHash);
    const label = body?.label === null || body?.label === "" ? null : text(body?.label, 80);
    const result = history.setLabel(id, versionId, label);
    if (!result) return apiError(reply, 404, "HISTORY_VERSION_NOT_FOUND");
    if (!label) context.scheduleHistoryRetention(id);
    return { ...result, retentionScheduled: !label, retentionRefreshAfterMs: !label ? HISTORY_RETENTION_DELAY_MS + 1_000 : 0,
      stats: project.permission === "owner" ? history.stats(id) : null };
  });

  app.delete("/api/projects/:id/history/:versionId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, versionId } = request.params as { id: string; versionId: string };
    const project = accessibleProject(db, id, user);
    if (!project || project.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    return await projectMutations.runWrite(id, () => {
      if (!history.deleteVersion(id, versionId)) return apiError(reply, 404, "HISTORY_VERSION_NOT_FOUND");
      return { ok: true, stats: history.stats(id) };
    }, { preflight: () => {
      requireProjectOwnerPermission(db, id, user);
      if (!history.version(versionId, id)) {
        throw httpError(404, "HISTORY_VERSION_NOT_FOUND");
      }
    } });
  });

  app.delete("/api/projects/:id/history", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project || project.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    return await projectMutations.runWrite(id, () => {
      history.clear(id);
      return { ok: true, stats: history.stats(id) };
    }, { preflight: () => { requireProjectOwnerPermission(db, id, user); } });
  });

  app.post("/api/projects/:id/history/:versionId/restore", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, versionId } = request.params as { id: string; versionId: string };
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown; snapshotHash?: unknown } | undefined;
    if (body !== undefined && (!body || typeof body !== "object" || Array.isArray(body))) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    const requestedPath = body?.path;
    if (requestedPath !== undefined && typeof requestedPath !== "string") return apiError(reply, 400, "REQUEST_INVALID");
    const filePath = requestedPath === undefined ? undefined : safeRelativePath(requestedPath);
    // Current clients bind a restore to the snapshot they displayed. Accept
    // an omitted fingerprint only for already-open clients during an upgrade.
    if (body?.snapshotHash !== undefined && (typeof body.snapshotHash !== "string" || !/^[a-f0-9]{64}$/.test(body.snapshotHash))) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    const snapshotHash = typeof body?.snapshotHash === "string" ? body.snapshotHash : undefined;
    const validateSnapshot = () => {
      if (snapshotHash !== undefined) {
        history.assertSnapshotHash(id, versionId, snapshotHash);
      } else if (!history.version(versionId, id)) {
        throw httpError(404, "HISTORY_VERSION_NOT_FOUND");
      }
    };
    return await projectMutations.runExclusive(id, "history restore", () => {
      const currentProject = requireEditableProject(db, id, user);
      const options = { restoreSettings: currentProject.permission === "owner" };
      history.checkpointForRestore(id, user.id, versionId, filePath, options);
      const before = projectTextSnapshot(config, id);
      const restored = history.restore(id, versionId, filePath, options);
      reanchorProjectSnapshot(db, id, before, projectTextSnapshot(config, id));
      touchProject(db, id, user.id);
      recordHistory(id, user.id, "restore", filePath ? [filePath] : undefined);
      return {
        ok: true,
        restoredPaths: restored.restoredPaths,
        project: projectJson(
          accessibleProject(db, id, user) ?? currentProject,
          tagsForProject(db, id, user.id),
          commentsSummaryForProject(db, id)
        )
      };
    }, {
      preflight: () => {
        requireEditableProject(db, id, user);
        validateSnapshot();
        history.validateRestoreTarget(id, versionId, filePath);
      },
      afterFlush: validateSnapshot
    });
  });
}

function parseOffset(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
