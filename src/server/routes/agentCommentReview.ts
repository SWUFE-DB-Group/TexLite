import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { agentReviewFocus, agentReviewNoteLimit, defaultAgentReviewLanguage, isAgentReviewLanguage, type AgentReviewFocus, type AgentReviewOptions, type AgentReviewResult, type AgentReviewScope } from "../../shared/agentCommentReview.js";
import { isAgentId } from "../../shared/agentProtocol.js";
import { captureReview, reviewFilePath, reviewPrompt, reviewSource, reviewSourceVersion, verifyReviewOutput, type VerifiedReviewDraft } from "../agents/commentReview.js";
import { runAgentConsultation } from "../agents/adapters/consultation.js";
import type { AgentService } from "../agents/sessions.js";
import { createSourceAnchor } from "../anchors.js";
import { currentUser, requireUser } from "../auth.js";
import { browserOriginAllowed } from "../browserOrigin.js";
import { insertSourceComment } from "../commentCreation.js";
import { HttpError, httpError } from "../http.js";
import { serverLocale } from "../i18n.js";
import { sourceReviewSections } from "../projectOutline.js";
import { availableBatchAgents, type AgentBatchGate } from "./agentBatchGate.js";
import type { CommentRouteContext } from "./comments.js";
import { now, requireEditableProject } from "./projectShared.js";

const lifetime = 30 * 60_000;
const maxStoredReviews = 128;
type StoredDraft = VerifiedReviewDraft & { decision?: "published" | "rejected"; commentId?: string };
type StoredReview = { userId: string; projectId: string; expires: number; drafts: Map<string, StoredDraft> };

function parseScope(value: unknown): AgentReviewScope {
  if (!value || typeof value !== "object" || !("kind" in value)) throw httpError(400, "REQUEST_INVALID");
  if (value.kind === "project") return { kind: "project" };
  const path = "path" in value && typeof value.path === "string" ? reviewFilePath(value.path) : null;
  if (path && value.kind === "file") return { kind: "file", path };
  if (path && value.kind === "section" && /\.tex$/i.test(path)
    && "from" in value && typeof value.from === "number" && Number.isSafeInteger(value.from) && value.from >= 0
    && "version" in value && typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version)) {
    return { kind: "section", path, from: value.from, version: value.version };
  }
  throw httpError(400, "REQUEST_INVALID");
}

export function registerAgentCommentReviewRoutes(app: FastifyInstance, { db, config, collaboration, projectMutations, notifications }: CommentRouteContext,
  agents: AgentService, gate: AgentBatchGate, runner = runAgentConsultation) {
  const reviews = new Map<string, StoredReview>();
  const url = "/api/projects/:id/agent-comment-reviews";
  const authorize = (request: FastifyRequest, projectId: string) => {
    const user = currentUser(request, db, true);
    if (!user) throw httpError(401, "AUTH_REQUIRED");
    const project = requireEditableProject(db, projectId, user);
    if (!agents.policy().allowed.length) throw httpError(403, "AGENT_DISABLED");
    return { user, project };
  };

  app.get(url, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!requireUser(request, reply, db)) return;
    const { id } = request.params as { id: string };
    const preflight = () => authorize(request, id);
    preflight();
    const { file } = request.query as { file?: unknown };
    const path = typeof file === "string" && file ? reviewFilePath(file) : null;
    const choices = await availableBatchAgents(agents);
    preflight();
    const options: AgentReviewOptions = { agents: choices, file: null };
    if (choices.length && path) {
      options.file = await projectMutations.runConsistentRead(id, () => {
        try {
          const source = reviewSource(config, id, path);
          return { path, version: reviewSourceVersion(source),
            sections: /\.tex$/i.test(path) ? sourceReviewSections(source).slice(0, 300)
              .map(({ from, line, title, level, kind }) => ({ from, line, title: title.slice(0, 160), level, kind })) : [] };
        } catch (error) {
          if (error instanceof HttpError && [400, 404, 413].includes(error.statusCode)) return null;
          throw error;
        }
      }, { preflight });
    }
    return options;
  });

  app.post(url, { bodyLimit: 16 * 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    if (!browserOriginAllowed(request)) throw httpError(403, "REQUEST_INVALID");
    const { id } = request.params as { id: string };
    const body = request.body as { agentId?: unknown; scope?: unknown; focus?: unknown; note?: unknown; language?: unknown } | null;
    if (!isAgentId(body?.agentId) || !Array.isArray(body.focus) || body.focus.length > agentReviewFocus.length
      || !body.focus.every((value): value is AgentReviewFocus => agentReviewFocus.includes(value))
      || typeof body.note !== "string" || body.note.length > agentReviewNoteLimit
      || (body.language !== undefined && !isAgentReviewLanguage(body.language))) throw httpError(400, "REQUEST_INVALID");
    const { agentId, note } = body;
    const language = body.language ?? defaultAgentReviewLanguage(serverLocale(request.headers));
    const focus = [...new Set<AgentReviewFocus>(body.focus)];
    const scope = parseScope(body.scope);
    const check = () => {
      const access = authorize(request, id);
      if (!agents.policy().allowed.includes(agentId)) throw httpError(403, "AGENT_DISABLED");
      return access;
    };
    return gate.run(reply, user.id, check, async (signal, preflight) => {
      const detected = await agents.registry.detect(agentId);
      if (!detected.executable) throw httpError(409, "AGENT_UNAVAILABLE");
      const { excerpts, partial } = await projectMutations.runConsistentRead(id,
        () => captureReview(config, id, check().project.main_file, scope), { preflight });
      preflight();
      const answer = await runner(agents.registry, agentId, detected, reviewPrompt(excerpts, scope.kind, focus, note.trim(), language), signal, preflight);
      preflight();
      const { drafts, omittedDrafts } = verifyReviewOutput(answer, excerpts);
      const reviewId = randomUUID();
      for (const [key, review] of reviews) if (review.expires <= Date.now()) reviews.delete(key);
      if (drafts.length) {
        if (reviews.size >= maxStoredReviews) reviews.delete(reviews.keys().next().value!);
        reviews.set(reviewId, { userId: user.id, projectId: id, expires: Date.now() + lifetime,
          drafts: new Map(drafts.map(draft => [draft.id, draft])) });
      }
      const result: AgentReviewResult = { id: reviewId, agentId, partial, filesReviewed: excerpts.length, omittedDrafts,
        drafts: drafts.map(({ id: draftId, path, line, column, quote, content }) => ({ id: draftId, path, line, column, quote, content })) };
      return result;
    });
  });

  app.post(`${url}/:reviewId/:draftId`, { bodyLimit: 1024 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    if (!browserOriginAllowed(request)) throw httpError(403, "REQUEST_INVALID");
    const { id, reviewId, draftId } = request.params as { id: string; reviewId: string; draftId: string };
    const { decision } = (request.body ?? {}) as { decision?: unknown };
    if (decision !== "publish" && decision !== "reject") throw httpError(400, "REQUEST_INVALID");
    const preflight = () => { authorize(request, id); };
    const draftForUser = () => {
      const review = reviews.get(reviewId);
      if (review && review.expires <= Date.now()) reviews.delete(reviewId);
      const draft = review && review.expires > Date.now() && review.userId === user.id && review.projectId === id && review.drafts.get(draftId);
      if (!draft) throw httpError(404, "AGENT_REVIEW_NOT_FOUND");
      return draft;
    };
    preflight();
    draftForUser();
    return projectMutations.runSerialized(id, () => {
      const draft = draftForUser();
      if (draft.decision) {
        if (draft.decision === (decision === "publish" ? "published" : "rejected")) return { decision: draft.decision, commentId: draft.commentId };
        throw httpError(409, "AGENT_REVIEW_DECIDED");
      }
      if (decision === "reject") {
        draft.decision = "rejected";
        return { decision: draft.decision };
      }
      let source: string;
      try {
        source = reviewSource(config, id, draft.path);
      } catch (error) {
        if (error instanceof HttpError && [400, 404, 409, 413].includes(error.statusCode)) throw httpError(409, "AGENT_REVIEW_SOURCE_CHANGED");
        throw error;
      }
      if (reviewSourceVersion(source) !== draft.version || source.slice(draft.from, draft.from + draft.quote.length) !== draft.quote) {
        throw httpError(409, "AGENT_REVIEW_SOURCE_CHANGED");
      }
      const anchor = createSourceAnchor(source, draft.from, draft.from + draft.quote.length);
      const { id: commentId, mentions } = db.transaction(() => insertSourceComment(db, {
        projectId: id, filePath: draft.path, authorId: user.id, source, anchor, content: draft.content, createdAt: now()
      }))();
      draft.commentId = commentId;
      draft.decision = "published";
      collaboration.signalComments(id);
      notifications?.notifyComment({ projectId: id, commentId, authorId: user.id, mentions });
      return { decision: draft.decision, commentId: draft.commentId };
    }, { preflight, flush: decision === "publish" });
  });
}
