import fs from "node:fs";
import { editorText } from "../sourceLines.js";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import { createSourceAnchor, offsetToLine } from "../anchors.js";
import type { CollaborationService } from "../collaboration.js";
import type { Config } from "../config.js";
import type { DatabaseConnection } from "../db.js";
import { resolveSourcePath, safeRelativePath } from "../files.js";
import { apiError, httpError } from "../http.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import { accessibleProject, canEdit } from "../projects.js";
import { isCollaborativeTextFile } from "../collaboration.js";
import { attachSuggestion, suggestionReviewers, suggestionRow } from "../commentSuggestions.js";
import { registerSuggestionRoutes } from "./commentSuggestions.js";
import { defaultSuggestionComments } from "../../shared/suggestionMessages.js";
import { serverLocale } from "../i18n.js";
import {
  commentMentionForUser,
  createCommentMentions,
  listCommentMentions,
  markAllCommentMentionsRead,
  markCommentMentionRead,
  markCommentMentionsResolved,
  mentionableUsersForProject,
  unreadMentionCountsForProjects
} from "../commentMentions.js";
import { commentsForFile, commentsForProject, commentsSummaryForProject, now, repliesForComment, text } from "./projectShared.js";
import type { CommentMutationResult } from "../../shared/comments.js";

export interface CommentRouteContext {
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
}

function shouldWriteDiscussionText(current: string, content: string, expectedContent: unknown): boolean {
  if (typeof expectedContent !== "string") throw httpError(400, "REQUEST_INVALID");
  // A retry after a lost response must not update timestamps or notify again.
  if (content === current) return false;
  if (expectedContent !== current) throw httpError(409, "COMMENT_CONTENT_CHANGED");
  return true;
}

/** Register source-anchored comments and reply routes. */
export function registerCommentRoutes(app: FastifyInstance, context: CommentRouteContext): void {
  const { config, db, collaboration, projectMutations } = context;
  registerSuggestionRoutes(app, context);

  app.get("/api/projects/mention-counts", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { ids } = request.query as { ids?: unknown };
    if (typeof ids !== "string" || !ids || ids.length > 6_500) return apiError(reply, 400, "REQUEST_INVALID");
    const projectIds = [...new Set(ids.split(","))];
    if (projectIds.length > 100 || projectIds.some((id) => !id || id.length > 64 || /[^A-Za-z0-9-]/.test(id))) return apiError(reply, 400, "REQUEST_INVALID");
    return { counts: Object.fromEntries(unreadMentionCountsForProjects(db, projectIds, user.id)) };
  });

  app.get("/api/projects/:id/mention-candidates", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    // Mentions are intended to notify another participant. Excluding the
    // author avoids offering a no-op self notification in every composer.
    return { users: mentionableUsersForProject(db, id, user.id) };
  });

  app.get("/api/projects/:id/mentions", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { unread?: string; limit?: string; path?: string };
    const requestedLimit = Number.parseInt(query.limit ?? "50", 10);
    return {
      mentions: listCommentMentions(db, id, user.id, {
        unreadOnly: query.unread === "1" || query.unread === "true",
        limit: Number.isFinite(requestedLimit) ? requestedLimit : 50,
        filePath: typeof query.path === "string" && query.path ? safeRelativePath(query.path) : undefined
      })
    };
  });

  app.get("/api/projects/:id/mentions/:mentionId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, mentionId } = request.params as { id: string; mentionId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const mention = commentMentionForUser(db, mentionId, id, user.id);
    if (!mention) return apiError(reply, 404, "MENTION_NOT_FOUND");
    return { mention };
  });

  app.post("/api/projects/:id/mentions/:mentionId/read", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, mentionId } = request.params as { id: string; mentionId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    if (!commentMentionForUser(db, mentionId, id, user.id)) return apiError(reply, 404, "MENTION_NOT_FOUND");
    const changed = markCommentMentionRead(db, mentionId, user.id, now(), "manual");
    if (changed) collaboration.signalComments(id);
    return { ok: true, changed };
  });

  app.post("/api/projects/:id/mentions/read-all", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const changed = markAllCommentMentionsRead(db, id, user.id, now());
    if (changed) collaboration.signalComments(id);
    return { ok: true, changed };
  });

  app.get("/api/projects/:id/comments", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const { path: filePath, scope } = request.query as { path?: string; scope?: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    if (scope !== undefined && scope !== "project") return apiError(reply, 400, "REQUEST_INVALID");
    if (scope === "project" && filePath !== undefined) return apiError(reply, 400, "REQUEST_INVALID");
    const load = scope === "project"
      ? () => commentsForProject(db, config, id)
      : () => commentsForFile(db, config, id, safeRelativePath(filePath ?? ""));
    return await projectMutations.runConsistentRead(id, async () => ({
      comments: await load(),
      summary: commentsSummaryForProject(db, id)
    }), {
      preflight: () => {
        if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
      }
    });
  });

  app.post("/api/projects/:id/comments", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = request.body as Record<string, unknown>;
    const createdAt = now();
    const filePath = safeRelativePath(typeof body.path === "string" ? body.path : "");
    return await projectMutations.runWrite(id, () => {
      const absolute = resolveSourcePath(config, id, filePath);
      if (!fs.existsSync(absolute)) return apiError(reply, 404, "COMMENT_FILE_NOT_FOUND");
      const source = editorText(fs.readFileSync(absolute, "utf8"));
      if (!Number.isInteger(body.startOffset) || !Number.isInteger(body.endOffset)) {
        return apiError(reply, 400, "COMMENT_RANGE_INVALID");
      }
      // The browser supplies the exact source revision the user selected.
      // Keep this optional for an already-open client during an upgrade;
      // current clients never bind an annotation to offsets from a different
      // revision.
      if (body.sourceHash !== undefined) {
        if (typeof body.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(body.sourceHash)) {
          return apiError(reply, 400, "REQUEST_INVALID");
        }
        const currentHash = createHash("sha256").update(source, "utf8").digest("hex");
        if (currentHash !== body.sourceHash) return apiError(reply, 409, "COMMENT_SOURCE_CHANGED");
      }
      const anchor = createSourceAnchor(source, Number(body.startOffset), Number(body.endOffset));
      if (body.suggestion !== undefined && (!isCollaborativeTextFile(filePath) || body.sourceHash === undefined
        || Number(body.startOffset) < 0 || Number(body.endOffset) > source.length || Number(body.endOffset) <= Number(body.startOffset))) throw httpError(400, "SUGGESTION_INVALID");
      const comment = {
        id: randomUUID(), filePath,
        content: text(body.suggestion !== undefined && (body.content === undefined || typeof body.content === "string" && !body.content.trim())
          ? defaultSuggestionComments[serverLocale(request.headers)] : body.content, 5000)
      };
      db.transaction(() => {
        db.prepare(`INSERT INTO comments
          (id, project_id, file_path, author_id, selected_text, start_offset, end_offset,
           context_before, context_after, orphaned, start_line, end_line, content, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
          .run(
            comment.id, id, comment.filePath, user.id, anchor.selectedText, anchor.startOffset, anchor.endOffset,
            anchor.contextBefore, anchor.contextAfter, offsetToLine(source, anchor.startOffset),
            offsetToLine(source, anchor.endOffset), comment.content, createdAt, createdAt
          );
        createCommentMentions(db, {
          projectId: id, commentId: comment.id, authorId: user.id,
          content: comment.content, createdAt
        });
        if (body.suggestion !== undefined) attachSuggestion(db, id, comment.id, user.id, anchor.selectedText, body.suggestion);
      })();
      const created = commentsForFile(db, config, id, filePath).find((item) => item.id === comment.id);
      collaboration.signalComments(id);
      const result: CommentMutationResult = { change: { kind: "created", comment: created! }, summary: commentsSummaryForProject(db, id) };
      return reply.code(201).send({ comment: created, ...result });
    }, { preflight: () => {
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
    } });
  });

  app.post("/api/projects/:id/comments/:commentId/replies", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId } = request.params as { id: string; commentId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const parent = db.prepare("SELECT file_path FROM comments WHERE id = ? AND project_id = ?").get(commentId, id) as { file_path: string } | undefined;
    if (!parent) {
      return apiError(reply, 404, "COMMENT_NOT_FOUND");
    }
    const body = (request.body ?? {}) as { content?: unknown; submissionId?: unknown };
    const submissionId = body.submissionId;
    if (submissionId !== undefined && (typeof submissionId !== "string" || submissionId.length !== 36
      || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(submissionId))) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    const content = text(body.content, 5000);
    const receipt = submissionId ? db.prepare<[string, string, string], { reply_id: string }>(`SELECT reply_id FROM comment_reply_submissions
      WHERE comment_id = ? AND author_id = ? AND submission_id = ?`).get(commentId, user.id, submissionId) : undefined;
    if (receipt) {
      const posted = repliesForComment(db, commentId).find((item) => item.id === receipt.reply_id);
      if (!posted) return apiError(reply, 404, "REPLY_NOT_FOUND");
      const result: CommentMutationResult = { change: { kind: "reply-saved", commentId, filePath: parent.file_path, reply: posted }, summary: commentsSummaryForProject(db, id) };
      return { reply: posted, ...result };
    }
    const createdAt = now();
    const replyId = randomUUID();
    db.transaction(() => {
      db.prepare(`INSERT INTO comment_replies (id, comment_id, author_id, content, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(replyId, commentId, user.id, content, createdAt, createdAt);
      if (submissionId) db.prepare(`INSERT INTO comment_reply_submissions (comment_id, author_id, submission_id, reply_id)
        VALUES (?, ?, ?, ?)`).run(commentId, user.id, submissionId, replyId);
      createCommentMentions(db, {
        projectId: id, commentId, replyId, authorId: user.id, content, createdAt
      });
    })();
    const created = repliesForComment(db, commentId).find((item) => item.id === replyId);
    collaboration.signalComments(id);
    const result: CommentMutationResult = { change: { kind: "reply-saved", commentId, filePath: parent.file_path, reply: created! }, summary: commentsSummaryForProject(db, id) };
    return reply.code(201).send({ reply: created, ...result });
  });

  app.patch("/api/projects/:id/comments/:commentId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId } = request.params as { id: string; commentId: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const comment = db.prepare("SELECT author_id, resolved, content FROM comments WHERE id = ? AND project_id = ?")
      .get(commentId, id) as { author_id: string | null; resolved: number; content: string } | undefined;
    if (!comment) return apiError(reply, 404, "COMMENT_NOT_FOUND");
    const body = (request.body ?? {}) as { resolved?: unknown; content?: unknown; expectedContent?: unknown };
    const changedAt = now();
    const content = typeof body.content === "string" ? text(body.content, 5000) : null;
    if (content !== null && comment.author_id !== user.id) return apiError(reply, 403, "COMMENT_EDIT_FORBIDDEN");
    if (typeof body.resolved === "boolean") {
      // Read-only members may discuss, but closing or reopening a thread is a
      // review decision for people who can change the project.
      if (!canEdit(project)) return apiError(reply, 403, "COMMENT_RESOLVE_FORBIDDEN");
      if (body.resolved) {
        const suggestion = suggestionRow(db, id, commentId);
        if (suggestion?.status === "pending" && (suggestion.apply_update
          || suggestionReviewers(db, id, suggestion.author_id).some(user => user.id === suggestion.reviewer_id))) {
          return apiError(reply, 409, "SUGGESTION_PENDING");
        }
      }
    }
    if (content === null && typeof body.resolved !== "boolean") return apiError(reply, 400, "COMMENT_UPDATE_EMPTY");
    const textChanged = content !== null && shouldWriteDiscussionText(comment.content, content, body.expectedContent);
    const resolutionChanged = typeof body.resolved === "boolean" && body.resolved !== Boolean(comment.resolved);
    if (textChanged || resolutionChanged) {
      db.transaction(() => {
        if (textChanged) {
          db.prepare("UPDATE comments SET content = ?, updated_at = ?, edited_at = ? WHERE id = ?")
            .run(content, changedAt, changedAt, commentId);
          createCommentMentions(db, {
            projectId: id, commentId, authorId: user.id, content, previousContent: comment.content, createdAt: changedAt
          });
        }
        if (resolutionChanged) {
          db.prepare("UPDATE comments SET resolved = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?")
            .run(body.resolved ? 1 : 0, body.resolved ? user.id : null, body.resolved ? changedAt : null, changedAt, commentId);
          if (body.resolved) markCommentMentionsResolved(db, commentId, changedAt);
        }
      })();
      collaboration.signalComments(id);
    }
    // Acknowledge the persisted state independently of a subsequent list GET.
    // Do not return source anchors here: their live positions belong to the
    // collaboration-aware comment readers, not this mutation response.
    const resolution = db.prepare(`
      SELECT c.id, c.file_path AS filePath, c.resolved,
             c.resolved_by AS resolvedById, u.username AS resolvedByUsername,
             u.display_name AS resolvedByDisplayName, c.resolved_at AS resolvedAt,
             c.updated_at AS updatedAt, c.edited_at AS editedAt
      FROM comments c LEFT JOIN users u ON u.id = c.resolved_by
      WHERE c.id = ? AND c.project_id = ?
    `).get(commentId, id) as {
      id: string; filePath: string; resolved: number; resolvedById: string | null;
      resolvedByUsername: string | null; resolvedByDisplayName: string | null;
      resolvedAt: string | null; updatedAt: string; editedAt: string | null;
    };
    const { editedAt, ...resolutionFields } = resolution;
    const persisted = { ...resolutionFields, resolved: Boolean(resolution.resolved) };
    const result: CommentMutationResult = { change: typeof body.resolved === "boolean"
      ? { kind: "resolved", resolution: persisted }
      : { kind: "edited", comment: { id: commentId, filePath: resolution.filePath, content: content!, updatedAt: resolution.updatedAt, editedAt } },
      summary: commentsSummaryForProject(db, id) };
    return { ok: true, resolution: persisted, ...result };
  });

  app.delete("/api/projects/:id/comments/:commentId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId } = request.params as { id: string; commentId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const comment = db.prepare("SELECT author_id, file_path FROM comments WHERE id = ? AND project_id = ?")
      .get(commentId, id) as { author_id: string | null; file_path: string } | undefined;
    if (!comment) return apiError(reply, 404, "COMMENT_NOT_FOUND");
    if (comment.author_id !== user.id) return apiError(reply, 403, "COMMENT_DELETE_FORBIDDEN");
    if (suggestionRow(db, id, commentId)?.apply_update) return apiError(reply, 409, "SUGGESTION_APPLYING");
    db.prepare("DELETE FROM comments WHERE id = ?").run(commentId);
    collaboration.signalComments(id);
    const result: CommentMutationResult = { change: { kind: "deleted", commentId, filePath: comment.file_path }, summary: commentsSummaryForProject(db, id) };
    return { ok: true, ...result };
  });

  app.patch("/api/projects/:id/comments/:commentId/replies/:replyId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId, replyId } = request.params as { id: string; commentId: string; replyId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const commentReply = db.prepare(`SELECT reply.author_id, reply.content, comment.file_path FROM comment_replies reply
      JOIN comments comment ON comment.id = reply.comment_id
      WHERE reply.id = ? AND reply.comment_id = ? AND comment.project_id = ?`)
      .get(replyId, commentId, id) as { author_id: string | null; content: string; file_path: string } | undefined;
    if (!commentReply) return apiError(reply, 404, "REPLY_NOT_FOUND");
    if (commentReply.author_id !== user.id) return apiError(reply, 403, "REPLY_EDIT_FORBIDDEN");
    const body = (request.body ?? {}) as { content?: unknown; expectedContent?: unknown };
    const content = text(body.content, 5000);
    if (shouldWriteDiscussionText(commentReply.content, content, body.expectedContent)) {
      const changedAt = now();
      db.transaction(() => {
        db.prepare("UPDATE comment_replies SET content = ?, updated_at = ?, edited_at = ? WHERE id = ?")
          .run(content, changedAt, changedAt, replyId);
        createCommentMentions(db, {
          projectId: id, commentId, replyId, authorId: user.id, content, previousContent: commentReply.content, createdAt: changedAt
        });
      })();
      collaboration.signalComments(id);
    }
    const updated = repliesForComment(db, commentId).find((item) => item.id === replyId);
    const result: CommentMutationResult = { change: { kind: "reply-saved", commentId, filePath: commentReply.file_path, reply: updated! }, summary: commentsSummaryForProject(db, id) };
    return { reply: updated, ...result };
  });

  app.delete("/api/projects/:id/comments/:commentId/replies/:replyId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, commentId, replyId } = request.params as { id: string; commentId: string; replyId: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const commentReply = db.prepare(`SELECT reply.author_id, comment.file_path FROM comment_replies reply
      JOIN comments comment ON comment.id = reply.comment_id
      WHERE reply.id = ? AND reply.comment_id = ? AND comment.project_id = ?`)
      .get(replyId, commentId, id) as { author_id: string | null; file_path: string } | undefined;
    if (!commentReply) return apiError(reply, 404, "REPLY_NOT_FOUND");
    if (commentReply.author_id !== user.id) return apiError(reply, 403, "REPLY_DELETE_FORBIDDEN");
    db.prepare("DELETE FROM comment_replies WHERE id = ?").run(replyId);
    collaboration.signalComments(id);
    const result: CommentMutationResult = { change: { kind: "reply-deleted", commentId, filePath: commentReply.file_path, replyId }, summary: commentsSummaryForProject(db, id) };
    return { ok: true, ...result };
  });
}
