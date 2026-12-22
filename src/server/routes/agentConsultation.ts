import type { FastifyInstance } from "fastify";
import { AGENT_IDS, isAgentId } from "../../shared/agentProtocol.js";
import { currentUser, requireUser } from "../auth.js";
import { browserOriginAllowed } from "../browserOrigin.js";
import { apiError, HttpError, httpError } from "../http.js";
import { serverLocale } from "../i18n.js";
import { commentConsultationContext, consultationPrompt } from "../agents/commentConsultation.js";
import { runAgentConsultation } from "../agents/adapters/consultation.js";
import type { AgentService } from "../agents/sessions.js";
import { requireEditableProject } from "./projectShared.js";
import type { CommentRouteContext } from "./comments.js";

const maxConcurrent = 4;
const timeoutMs = 120_000;

export function registerAgentConsultationRoutes(app: FastifyInstance, { db, config, projectMutations }: CommentRouteContext,
  agents: AgentService, runner = runAgentConsultation): () => Promise<void> {
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let closing = false;
  const url = "/api/projects/:id/comments/:commentId/agent-opinion";
  app.get(url, async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId } = request.params as { id: string; commentId: string };
    requireEditableProject(db, id, user);
    if (!db.prepare("SELECT 1 FROM comments WHERE id = ? AND project_id = ?").get(commentId, id)) throw httpError(404, "COMMENT_NOT_FOUND");
    const allowed = agents.policy().allowed;
    const choices = await Promise.all(AGENT_IDS.filter(agent => allowed.includes(agent)).map(async agent => {
      const detected = await agents.registry.detect(agent);
      return detected.executable ? agent : null;
    }));
    const refreshed = currentUser(request, db, true);
    if (!refreshed) return apiError(reply, 401, "AUTH_REQUIRED");
    requireEditableProject(db, id, refreshed);
    reply.header("Cache-Control", "private, no-store");
    return { agents: choices.filter(choice => choice !== null && agents.policy().allowed.includes(choice)) };
  });
  app.post(url, { bodyLimit: 1024 }, async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    if (!browserOriginAllowed(request)) return apiError(reply, 403, "REQUEST_INVALID");
    const { id, commentId } = request.params as { id: string; commentId: string };
    const body = request.body as { agentId?: unknown } | null;
    if (!isAgentId(body?.agentId) || Object.keys(body).length !== 1) return apiError(reply, 400, "REQUEST_INVALID");
    const { agentId } = body;
    const authorize = () => {
      const current = currentUser(request, db, true);
      if (!current) throw httpError(401, "AUTH_REQUIRED");
      requireEditableProject(db, id, current);
      if (!agents.policy().allowed.includes(agentId)) throw httpError(403, "AGENT_DISABLED");
      if (!db.prepare("SELECT 1 FROM comments WHERE id = ? AND project_id = ?").get(commentId, id)) throw httpError(404, "COMMENT_NOT_FOUND");
    };
    authorize();
    if (closing || running.has(user.id) || running.size >= maxConcurrent) throw httpError(409, "AGENT_SESSION_BUSY");
    reply.header("Cache-Control", "private, no-store");
    const abort = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    running.set(user.id, { abort, done });
    const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
    reply.raw.once("close", onClose);
    const timer = setTimeout(() => abort.abort(httpError(504, "AGENT_OPINION_TIMEOUT")), timeoutMs);
    const permissionPoll = setInterval(() => {
      try { authorize(); } catch (error) { abort.abort(error); }
    }, 2_000);
    const preflight = () => { abort.signal.throwIfAborted(); authorize(); };
    const snapshot = () => projectMutations.runConsistentRead(id,
      () => commentConsultationContext(db, config, id, commentId, serverLocale(request.headers)), { preflight });
    try {
      const detected = await agents.registry.detect(agentId);
      if (!detected.executable) throw httpError(409, "AGENT_UNAVAILABLE");
      const context = await snapshot();
      preflight();
      const answer = await runner(agents.registry, agentId, detected, consultationPrompt(context), abort.signal, preflight);
      preflight();
      const current = await snapshot();
      preflight();
      return { commentId, agentId, text: answer, stale: JSON.stringify(context) !== JSON.stringify(current) };
    } catch (error) {
      if (reply.raw.destroyed) return reply;
      const reason = abort.signal.aborted ? abort.signal.reason : error;
      if (reason instanceof HttpError) return apiError(reply, reason.statusCode, reason.code);
      if (abort.signal.aborted) return apiError(reply, 409, "AGENT_OPINION_FAILED");
      return apiError(reply, 502, "AGENT_OPINION_FAILED");
    } finally {
      clearTimeout(timer);
      clearInterval(permissionPoll);
      reply.raw.removeListener("close", onClose);
      running.delete(user.id);
      finish();
    }
  });
  return async () => {
    closing = true;
    for (const { abort } of running.values()) abort.abort();
    await Promise.allSettled([...running.values()].map(job => job.done));
  };
}
