import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import websocket from "@fastify/websocket";
import type { Config } from "./config.js";
import { pruneExpiredSessions, type DatabaseConnection } from "./db.js";
import { digestToken, LoginRateLimiter } from "./security.js";
import { currentUser } from "./auth.js";
import { pruneTrashDirectory, removeProjectDirectory } from "./files.js";
import {
  CompileQueue,
  ProjectCompileCoordinator,
  listPublishedCompileArtifacts,
  pruneOrphanedCompileRuns,
  reconcilePublishedCompileRuns
} from "./compiler.js";
import { compileRunPdf } from "./compileArtifacts.js";
import { CollaborationService } from "./collaboration.js";
import { ProjectMutationCoordinator } from "./projectMutations.js";
import { McpService } from "./mcp.js";
import { readPackageVersion } from "./runtimePaths.js";
import { ProjectDeletionCleanup } from "./projectDeletionCleanup.js";
import { ProjectGitService } from "./git.js";
import { LatexCompletionService } from "./latexCompletion.js";
import { ProjectHistoryService, type HistoryReason } from "./history.js";
import { ProjectEditHistoryService } from "./editHistory.js";
import { HistoryRetentionScheduler } from "./historyRetention.js";
import { EditHistoryRetry } from "./editHistoryRetry.js";
import { ProjectOutlineService } from "./projectOutline.js";
import { EVENT_LOOP_DELAY_RESOLUTION_MS, MetricRegistry } from "./metrics.js";
import { UpdateChecker } from "./updates.js";
import { apiError, HttpError } from "./http.js";
import { registerCompileRoutes } from "./routes/compile.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerAvatarRoutes } from "./routes/avatars.js";
import { registerCollaborationRoutes } from "./routes/collaboration.js";
import { registerCitationRoutes } from "./routes/citations.js";
import { registerCommentRoutes } from "./routes/comments.js";
import { registerProjectMemberRoutes } from "./routes/projectMembers.js";
import { registerProjectViewLinkRoutes } from "./routes/projectViewLinks.js";
import { registerProjectFileRoutes } from "./routes/projectFiles.js";
import { registerDrawioRoutes } from "./routes/drawio.js";
import { registerProjectSearchRoutes } from "./routes/projectSearch.js";
import { registerProjectReferenceRoutes } from "./routes/projectReferences.js";
import { registerProjectHistoryRoutes } from "./routes/projectHistory.js";
import { registerProjectGitRoutes } from "./routes/projectGit.js";
import { DifferencePdfJobs } from "./routes/differencePdf.js";
import { registerProjectCatalogRoutes } from "./routes/projects.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerUserManagementRoutes } from "./routes/users.js";
import { registerWordCountRoutes } from "./routes/wordCount.js";
import { registerTikzGalleryRoutes } from "./routes/tikzGallery.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerAgentConsultationRoutes } from "./routes/agentConsultation.js";
import { registerAgentCommentReviewRoutes } from "./routes/agentCommentReview.js";
import { createAgentBatchGate } from "./routes/agentBatchGate.js";
import type { runAgentConsultation } from "./agents/adapters/consultation.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { CommentNotifications } from "./commentNotifications.js";
import { registerNotificationRoutes } from "./routes/commentNotifications.js";
import { AgentService, type AgentServiceOptions } from "./agents/sessions.js";
import { HarperService } from "./harper.js";
import { ChktexService } from "./chktex.js";
import { TexcountService } from "./texcount.js";
import { basePathHref, basePathPrefix, withBasePath, withoutBasePath } from "../shared/basePath.js";
import { MCP_PATH } from "../shared/mcp.js";

// Retained public helper for callers and tests; implementation lives with the file routes.
export { escapeGlobPattern } from "./routes/projectShared.js";

const SESSION_CLEANUP_INTERVAL_MS = 15 * 60_000;
const now = (): string => new Date().toISOString();

/** Inject the runtime mount point into a single, path-independent Vite build. */
export function renderClientIndex(source: string, basePath: string): string {
  const href = escapeHtmlAttribute(basePathHref(basePath));
  const value = escapeHtmlAttribute(basePath);
  const baseElement = `<base href="${href}" />`;
  const metaElement = `<meta name="texlite-base-path" content="${value}" />`;
  let hadBase = false;
  let rendered = source.replace(/<base\s+href=(?:"[^"]*"|'[^']*')\s*\/?\s*>/i, () => {
    hadBase = true;
    return baseElement;
  });
  if (!hadBase) rendered = rendered.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}\n    ${baseElement}`);
  let hadMeta = false;
  rendered = rendered.replace(/<meta\s+name=(?:"texlite-base-path"|'texlite-base-path')\s+content=(?:"[^"]*"|'[^']*')\s*\/?\s*>/i, () => {
    hadMeta = true;
    return metaElement;
  });
  if (!hadMeta) rendered = rendered.replace(baseElement, `${baseElement}\n    ${metaElement}`);
  return rendered;
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}


export async function buildApp(
  config: Config,
  db: DatabaseConnection,
  options: { logger?: boolean; githubFetch?: typeof fetch; updateFetch?: typeof fetch; agents?: AgentServiceOptions;
    agentConsultation?: typeof runAgentConsultation; feishuFetch?: typeof fetch; discordFetch?: typeof fetch;
    notifications?: CommentNotifications } = {}
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? true,
    bodyLimit: Math.max(12 * 1024 * 1024, config.maxUploadBytes + 1024 * 1024)
  });
  const updates = new UpdateChecker(db, { enabled: config.updatesEnabled, fetch: options.updateFetch });
  app.addHook("onListen", async () => { updates.start(); });
  app.addHook("onClose", async () => { await updates.dispose(); });
  const notifications = options.notifications ?? new CommentNotifications(config, db, options.feishuFetch, () => app.log.warn("Comment notification delivery failed"), options.discordFetch);
  app.addHook("preClose", async () => { await notifications.close(); });
  const queue = new CompileQueue(config.maxCompileJobs);
  const compileCoordinator = new ProjectCompileCoordinator(queue);
  const differencePdfShutdown = new AbortController();
  const differencePdfJobs = new DifferencePdfJobs(queue, differencePdfShutdown.signal);
  app.addHook("preClose", async () => { differencePdfShutdown.abort(); });
  // Windows PM2 uses a bounded IPC shutdown. Do not change when a POSIX
  // instance drains in-flight compile requests.
  if (process.platform === "win32") app.addHook("preClose", async () => { await compileCoordinator.close(); });
  const metrics = new MetricRegistry(200);
  const eventLoopDelay = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
  eventLoopDelay.enable();
  const history = new ProjectHistoryService(config, db, (error, directory) => {
    app.log.warn({ err: error, directory }, "Could not clean up a snapshot restore directory");
  });
  const editHistory = new ProjectEditHistoryService(db, config.editHistoryMaxStorageBytes, config.editHistoryMaxSegments);
  const historyRetention = new HistoryRetentionScheduler(history, {
    onError: (error, projectId) => app.log.error({ err: error, projectId }, "Failed to enforce project history retention")
  });
  const latexCompletions = new LatexCompletionService(config);
  const projectOutlines = new ProjectOutlineService(config);
  const harper = new HarperService();
  const chktex = new ChktexService();
  const texcount = new TexcountService();
  // Probe the optional host Harper CLI without delaying startup. Its absence is
  // supported: the browser spellchecker remains the writing-check fallback.
  void harper.preload().catch((error) => app.log.info({ err: error }, "Optional Harper CLI is unavailable"));
  // ChkTeX is optional and disabled by default. Probe it in the background so
  // enabling the project setting does not make the first editor request pay a
  // process-discovery cost.
  void chktex.preload().catch((error) => app.log.info({ err: error }, "Optional ChkTeX command is unavailable"));
  const failedSnapshots = new Set<string>();
  const failedEdits = new Map<string, "retrying" | "incomplete">();
  const signalHistory = (id: string) => collaboration.setHistoryWarning(id, failedSnapshots.has(id) || failedEdits.has(id));
  const signalAgentReview = (id: string, authors: ReadonlySet<string>) => {
    // Notification is best-effort; never retry an already committed history batch.
    try { collaboration.signalAgentReview(id, authors); }
    catch (err) { app.log.warn({ err, projectId: id }, "Could not notify agent review sessions"); }
  };
  const editRetry = new EditHistoryRetry((id, edits) => {
    editHistory.record(id, edits);
    signalAgentReview(id, new Set(edits.filter((edit) => edit.hasAgent && !edit.agentReviewRetired).map((edit) => edit.authorId)));
  },
    (id) => Boolean(db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)),
    (id, state, error) => {
      if (state === "discarded") {
        failedEdits.delete(id);
        failedSnapshots.delete(id);
        signalHistory(id);
        return;
      }
      if (failedEdits.get(id) !== "incomplete") {
        if (state === "ok") failedEdits.delete(id); else failedEdits.set(id, state);
      }
      if (error) app.log.error({ err: error, projectId: id }, "Failed to record project edit history");
      signalHistory(id);
    });
  const recordHistory = (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[],
    { hasAgent = false, throwOnFailure = false }: { hasAgent?: boolean; throwOnFailure?: boolean } = {}) => {
    try {
      const version = history.record(projectId, userId, reason, failedSnapshots.has(projectId) ? undefined : paths,
        { deferRetention: reason === "autosave", hasAgent });
      if (failedSnapshots.delete(projectId)) signalHistory(projectId);
      if (version && reason === "autosave") historyRetention.schedule(projectId);
      return version;
    }
    catch (error) {
      failedSnapshots.add(projectId);
      signalHistory(projectId);
      app.log.error({ err: error, projectId }, "Failed to record project history");
      if (throwOnFailure) throw error;
      return null;
    }
  };
  const collaboration = new CollaborationService(config, db, ({ projectId, userId, paths, edits, durationMs }) => {
    const started = performance.now();
    editRetry.save(projectId, edits);
    // A coding agent's text reaches the source through the live room, so the
    // autosave that persists it carries the flag of its edit segments.
    recordHistory(projectId, userId, "autosave", paths, { hasAgent: edits.some((edit) => edit.hasAgent) });
    metrics.record("collaboration.persist", durationMs + performance.now() - started);
  }, (id, filePath) => {
    const affected = editHistory.retireAgentReviewPaths(id, filePath);
    editRetry.retireAgentReviewPaths(id, filePath);
    signalAgentReview(id, affected);
  });
  const projectMutations = new ProjectMutationCoordinator(collaboration);
  const projectDeletionCleanup = new ProjectDeletionCleanup(db, (id) =>
    projectMutations.runExclusive(id, "admin user deletion cleanup", () => {
      collaboration.resetProject(id);
      latexCompletions.invalidate(id);
      projectOutlines.invalidate(id);
      removeProjectDirectory(config, id);
    }, { flush: false }),
  (err, projectId) => app.log.warn({ err, projectId }, "Pending project directory cleanup will be retried"));
  app.addHook("onListen", async () => { projectDeletionCleanup.start(); });
  app.addHook("preClose", async () => { projectMutations.drawioLocks.close(); });
  const agents = new AgentService({ config, db, collaboration, projectMutations, recordHistory,
    recordEdits: (id, edits) => editRetry.save(id, edits)
  }, { onError: (error) => app.log.error({ err: error }, "External agent operation failed"), ...options.agents });
  await agents.ready();
  app.addHook("onResponse", async (request) => {
    if (request.method === "GET" || request.method === "HEAD"
      || request.routeOptions.url === withBasePath(config.basePath, MCP_PATH)) return;
    try { await agents.reconcilePermissions(request.method === "DELETE"); }
    catch (error) { app.log.error({ err: error }, "Failed to revoke external agent access"); }
    if (request.method === "POST" && request.routeOptions.url?.includes("/compile")) {
      const { id } = request.params as { id?: string };
      if (id) {
        try { await agents.refreshProjectContext(id); }
        catch (error) { app.log.error({ err: error }, "Failed to refresh agent compilation context"); }
      }
    }
  });
  const projectGit = new ProjectGitService(config, db, options.githubFetch);
  const loginLimiter = new LoginRateLimiter();
  for (const row of db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>) {
    reconcilePublishedCompileRuns(config, db, row.id);
  }
  db.prepare(`UPDATE compile_runs SET status = 'failed',
    log = CASE WHEN log = '' THEN 'Server restarted before compilation finished.' ELSE log END,
    finished_at = ? WHERE status IN ('queued', 'running')`).run(now());
  const pruneCompileRuns = (projectId: string): void => {
    const keep = new Set(listPublishedCompileArtifacts(config, projectId).map((artifact) => artifact.runId));
    const completed = db.prepare(`SELECT id, main_file, status FROM compile_runs
      WHERE project_id = ? AND status NOT IN ('queued', 'running')
      ORDER BY created_at DESC, rowid DESC`).all(projectId) as Array<{ id: string; main_file: string; status: string }>;
    const latestTargets = new Set<string>();
    for (const run of completed) {
      if (!latestTargets.has(run.main_file)) {
        latestTargets.add(run.main_file);
        keep.add(run.id);
      }
    }
    const remove = db.prepare("DELETE FROM compile_runs WHERE id = ?");
    db.transaction(() => {
      for (const run of completed) {
        // The retired bundle can still serve open viewers during the cleanup
        // grace period. Keep its project/root/status binding until it is gone.
        if (!keep.has(run.id) && !(run.status === "succeeded" && compileRunPdf(config, projectId, run.main_file, run.id))) {
          remove.run(run.id);
        }
      }
    })();
  };
  const compileContext = { config, db, collaboration, projectMutations, compileCoordinator, metrics, pruneCompileRuns };
  const mcp = new McpService({ ...compileContext, notifications, recordHistory, refreshAgentContext: async (id) => {
    try { await agents.refreshProjectContext(id); }
    catch (error) { app.log.error({ err: error }, "Failed to refresh agent compilation context"); }
  } }, app, readPackageVersion());
  app.addHook("preClose", async () => mcp.close());
  // No second TexLite instance can mutate the data directory while the
  // instance lock is held. Finish cleanup before accepting requests so a
  // freshly started server never races a stale trash/tmp removal.
  await pruneTrashDirectory(config);
  await projectDeletionCleanup.retryPending();
  for (const row of db.prepare("SELECT id FROM projects").all() as Array<{ id: string }>) {
    history.pruneRestoreBackups(row.id);
    history.enforceRetention(row.id);
    editHistory.enforceRetention(row.id);
    pruneOrphanedCompileRuns(config, row.id, (err, directory) => app.log.warn({ err, directory }, "Could not remove a retired compile run"));
    pruneCompileRuns(row.id);
  }
  app.addHook("onClose", async () => {
    eventLoopDelay.disable();
    historyRetention.dispose();
    editRetry.dispose();
    await harper.dispose();
    await chktex.dispose();
    await texcount.dispose();
  });
  await app.register(cookie, { hook: "onRequest" });
  await app.register(websocket, { options: { maxPayload: 6 * 1024 * 1024 } });
  await app.register(multipart, {
    limits: { files: 1, fileSize: config.maxUploadBytes }
  });
  const requestStarts = new WeakMap<object, number>();
  app.addHook("onRequest", async (request) => { requestStarts.set(request, performance.now()); });
  app.addHook("onResponse", async (request) => {
    const startedAt = requestStarts.get(request);
    if (startedAt === undefined) return;
    const registeredRoute = request.routeOptions.url;
    const route = registeredRoute
      ? withoutBasePath(config.basePath, registeredRoute) ?? registeredRoute
      : null;
    if (!route) return;
    const metric = ({
      "/api/projects/:id": "workspace.project",
      "/api/projects/:id/files": "workspace.files",
      "/api/projects/:id/compile/latest": "workspace.compileState"
    } as Record<string, string>)[route];
    if (metric) metrics.record(metric, performance.now() - startedAt);
  });

  app.setErrorHandler((error, _request, reply) => {
    app.log.error(error);
    const rawStatus = typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : undefined;
    const isClientError = rawStatus !== undefined && rawStatus >= 400 && rawStatus < 500;
    const status = isClientError ? rawStatus : 500;

    if (isClientError) {
      const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
        ? error.code
        : "REQUEST_INVALID";
      // Only structured HttpError details are included in the response. This
      // prevents operational Error messages (paths, command output, etc.) from
      // leaking while still allowing safe interpolation such as minLength.
      const details = error instanceof HttpError ? error.details : {};
      void apiError(reply, status, code, details);
    } else {
      void apiError(reply, 500, "SERVER_ERROR");
    }
  });

  app.addHook("onClose", async () => collaboration.destroy());
  // Fastify runs close hooks in reverse registration order. Drain external
  // writers while Yjs rooms and history retry/retention services still exist.
  app.addHook("onClose", async () => { await agents.dispose(); });
  app.addHook("onClose", async () => { await projectDeletionCleanup.close(); });

  const indexPath = path.join(config.clientDir, "index.html");
  const renderedIndex = fs.existsSync(indexPath)
    ? renderClientIndex(fs.readFileSync(indexPath, "utf8"), config.basePath)
    : null;
  const routePrefix = basePathPrefix(config.basePath);
  await app.register(async (routes) => {
    routes.addHook("onRequest", async (request, reply) => {
      const requestPath = (withoutBasePath(config.basePath, request.url) ?? request.url).split("?")[0];
      if (requestPath.startsWith("/api/")
        && requestPath !== "/api/auth/login"
        && requestPath !== "/api/health"
        && requestPath !== "/api/config") {
        const token = request.cookies.texlite_session;
        const user = token ? currentUser(request, db) : null;
        if (token && !user) {
          db.prepare("DELETE FROM sessions WHERE id = ?").run(digestToken(token));
        }
        if (user?.must_change_password
          && !["/api/me", "/api/me/password", "/api/auth/logout"].includes(requestPath)) {
          return apiError(reply, 403, "PASSWORD_CHANGE_REQUIRED");
        }
      }
    });

    registerSystemRoutes(routes, {
      config,
      db,
      queue,
      collaboration,
      latexCompletions,
      projectOutlines,
      metrics,
      eventLoopDelay,
      updates
    });
    registerCollaborationRoutes(routes, { db, collaboration, metrics });
    registerAgentRoutes(routes, { db, agents });
    const commentContext = { config, db, collaboration, projectMutations, notifications };
    const agentBatchGate = createAgentBatchGate();
    registerAgentConsultationRoutes(routes, commentContext, agents, agentBatchGate, options.agentConsultation);
    registerAgentCommentReviewRoutes(routes, commentContext, agents, agentBatchGate, options.agentConsultation);
    routes.addHook("preClose", agentBatchGate.close);
    registerAuthRoutes(routes, { config, db, loginLimiter, collaboration });
    mcp.registerTransport(routes);
    registerMcpRoutes(routes, db, mcp);
    registerNotificationRoutes(routes, db, notifications);
    registerAvatarRoutes(routes, { db, collaboration });
    registerCitationRoutes(routes, { db });
    registerUserManagementRoutes(routes, {
      db,
      collaboration,
      projectMutations,
      projectDeletionCleanup
    });
    registerCommentRoutes(routes, commentContext);
    registerProjectMemberRoutes(routes, { db, collaboration, projectMutations });
    registerProjectViewLinkRoutes(routes, { db, config, projectMutations, projectOutlines });
    registerProjectFileRoutes(routes, {
      movePendingEdits: (id, source, destination) => editRetry.movePaths(id, source, destination),
      config,
      db,
      collaboration,
      projectMutations,
      latexCompletions,
      projectOutlines,
      metrics,
      recordHistory
    });
    registerProjectSearchRoutes(routes, { config, db, projectMutations, collaboration });
    registerDrawioRoutes(routes, { config, db, collaboration, projectMutations, recordHistory });
    registerProjectReferenceRoutes(routes, { config, db, projectMutations });
    registerProjectHistoryRoutes(routes, { config, db, history, editHistory, projectMutations, recordHistory,
      differencePdfJobs,
      clearPendingEdits: (id) => { editRetry.clear(id); failedEdits.delete(id); signalHistory(id); },
      scheduleHistoryRetention: (id) => historyRetention.schedule(id) });
    registerProjectGitRoutes(routes, { config, db, collaboration, projectMutations, projectGit, recordHistory, differencePdfJobs });
    registerProjectCatalogRoutes(routes, {
      projectDeletionCleanup,
      config,
      db,
      collaboration,
      projectMutations,
      latexCompletions,
      projectOutlines,
      harper,
      chktex,
      recordHistory
    });
    registerWordCountRoutes(routes, { config, db, projectMutations, texcount });
    registerTikzGalleryRoutes(routes, { config, db });
    registerCompileRoutes(routes, compileContext);

    // The factory owns shared services and lifecycle hooks; route modules own endpoint behavior.
    if (renderedIndex !== null) {
      await routes.register(staticPlugin, {
        root: config.clientDir,
        wildcard: false,
        index: false,
        globIgnore: ["index.html"],
        // Select build-time Brotli/gzip variants without compressing requests
        // on the server. Older builds without variants fall back to originals.
        preCompressed: true,
        // Build assets use fingerprints or a PDF.js version namespace, so
        // JS/WASM and CMaps can be cached indefinitely. The rendered SPA
        // shell below always remains fresh.
        cacheControl: false,
        setHeaders(reply, filePath) {
          const relativePath = path.relative(config.clientDir, filePath).split(path.sep).join("/");
          if (relativePath.startsWith("assets/")) {
            reply.header("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            reply.header("Cache-Control", "public, max-age=3600");
          }
        }
      });
      const sendIndex = async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header("Cache-Control", "no-store");
        if ((withoutBasePath(config.basePath, request.url) ?? request.url).startsWith("/share/")) {
          reply.header("Referrer-Policy", "no-referrer");
          reply.header("X-Robots-Tag", "noindex, nofollow");
        }
        return reply.type("text/html; charset=utf-8").send(renderedIndex);
      };
      routes.get("/", sendIndex);
      routes.get("/index.html", sendIndex);
      routes.get("/*", async (request, reply) => {
        const pathname = request.url.split("?", 1)[0];
        const requestPath = withoutBasePath(config.basePath, pathname) ?? pathname;
        if (requestPath.startsWith("/api/")) return apiError(reply, 404, "API_NOT_FOUND");
        if (requestPath === MCP_PATH || requestPath.startsWith(MCP_PATH + "/")) {
          return reply.header("Cache-Control", "no-store").code(404).send();
        }
        // An open page may still request a hashed chunk from the previous build.
        // Do not send HTML (or cache the miss) for a missing static asset.
        if (requestPath === "/assets" || requestPath.startsWith("/assets/")) {
          return reply.header("Cache-Control", "no-store").callNotFound();
        }
        return sendIndex(request, reply);
      });
    }
  }, { prefix: routePrefix });

  const cleanupExpiredSessions = (): void => {
    try {
      pruneExpiredSessions(db, now());
      loginLimiter.prune();
    } catch (error) {
      app.log.error({ err: error }, "Failed to prune expired sessions");
    }
  };
  // Clean up at startup as well as periodically so long-running deployments do
  // not retain one row per historical login indefinitely.
  cleanupExpiredSessions();
  const sessionCleanupTimer = setInterval(cleanupExpiredSessions, SESSION_CLEANUP_INTERVAL_MS);
  sessionCleanupTimer.unref();
  app.addHook("onClose", async () => { clearInterval(sessionCleanupTimer); });

  return app;
}
