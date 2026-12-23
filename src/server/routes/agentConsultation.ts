import type { FastifyInstance } from "fastify";
import { isAgentId } from "../../shared/agentProtocol.js";
import { currentUser, requireUser } from "../auth.js";
import { browserOriginAllowed } from "../browserOrigin.js";
import { apiError, httpError } from "../http.js";
import { serverLocale } from "../i18n.js";
import { commentConsultationContext, consultationPrompt } from "../agents/commentConsultation.js";
import { runAgentConsultation } from "../agents/adapters/consultation.js";
import type { AgentService } from "../agents/sessions.js";
import { requireEditableProject } from "./projectShared.js";
import type { CommentRouteContext } from "./comments.js";
import { availableBatchAgents, type AgentBatchGate } from "./agentBatchGate.js";

export function registerAgentConsultationRoutes(app: FastifyInstance, context: CommentRouteContext,
  agents: AgentService, gate: AgentBatchGate, runner = runAgentConsultation): void {
  const { db, config, projectMutations } = context;
  const url = "/api/projects/:id/comments/:commentId/agent-opinion";
  app.get(url, async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId } = request.params as { id: string; commentId: string };
    requireEditableProject(db, id, user);
    if (!db.prepare("SELECT 1 FROM comments WHERE id = ? AND project_id = ?").get(commentId, id)) throw httpError(404, "COMMENT_NOT_FOUND");
    const choices = await availableBatchAgents(agents);
    const refreshed = currentUser(request, db, true);
    if (!refreshed) return apiError(reply, 401, "AUTH_REQUIRED");
    requireEditableProject(db, id, refreshed);
    reply.header("Cache-Control", "private, no-store");
    return { agents: choices };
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
    return gate.run(reply, user.id, authorize, async (signal, preflight) => {
      const snapshot = () => projectMutations.runConsistentRead(id,
        () => commentConsultationContext(db, config, id, commentId, serverLocale(request.headers)), { preflight });
      const detected = await agents.registry.detect(agentId);
      if (!detected.executable) throw httpError(409, "AGENT_UNAVAILABLE");
      const context = await snapshot();
      preflight();
      const answer = await runner(agents.registry, agentId, detected, consultationPrompt(context), signal, preflight);
      preflight();
      const current = await snapshot();
      preflight();
      return { commentId, agentId, text: answer, stale: JSON.stringify(context) !== JSON.stringify(current) };
    });
  });
}
