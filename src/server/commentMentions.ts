import { randomUUID } from "node:crypto";
import type { DatabaseConnection } from "./db.js";
import type { CommentMention, MentionableUser } from "../shared/comments.js";
import { foldUsername } from "../shared/usernames.js";
import { commentMentionNames } from "../shared/commentMentionTokens.js";
export type { CommentMention, MentionableUser } from "../shared/comments.js";

export interface CreatedCommentMention {
  id: string;
  userId: string;
}

interface MentionRow {
  kind: "mention" | "review";
  id: string;
  project_id: string;
  comment_id: string;
  reply_id: string | null;
  file_path: string;
  comment_content: string;
  reply_content: string | null;
  resolved: number;
  created_at: string;
  read_at: string | null;
  read_reason: "opened" | "resolved" | "manual" | null;
}

/**
 * List active users who can access a project.  The owner is included even
 * though they have no project_members row.  Callers can exclude the author
 * when presenting a mention picker.
 */
export function mentionableUsersForProject(db: DatabaseConnection, projectId: string, excludeUserId?: string): MentionableUser[] {
  const exclusion = excludeUserId ? "AND user.id <> ?" : "";
  const parameters = excludeUserId ? [projectId, excludeUserId] : [projectId];
  const rows = db.prepare(`SELECT DISTINCT user.id, user.username, user.display_name
    FROM users user
    JOIN projects project ON project.id = ?
    LEFT JOIN project_members member ON member.project_id = project.id AND member.user_id = user.id
    WHERE user.disabled = 0
      AND (user.id = project.owner_id OR member.user_id IS NOT NULL)
      ${exclusion}
    ORDER BY user.display_name COLLATE NOCASE, user.username COLLATE NOCASE`)
    .all(...parameters) as Array<{ id: string; username: string; display_name: string }>;
  return rows.map((user) => ({ id: user.id, username: user.username, displayName: user.display_name }));
}

/** Reconcile an item's ordinary mentions; only currently accessible users receive new notifications. */
export function createCommentMentions(db: DatabaseConnection, input: {
  projectId: string;
  commentId: string;
  replyId?: string | null;
  authorId: string;
  content: string;
  /** On edits, only newly added @users should generate a fresh notification. */
  previousContent?: string;
  createdAt: string;
}): CreatedCommentMention[] {
  const candidates = mentionableUsersForProject(db, input.projectId);
  const previousUsernames = commentMentionNames(input.previousContent ?? "");
  const usernames = commentMentionNames(input.content);
  const replyId = input.replyId ?? null;
  if (input.previousContent !== undefined) {
    // An edit can withdraw an ordinary @, but it cannot cancel an independent
    // request to review the suggested edit attached to the same comment.
    const existing = db.prepare(`SELECT m.id, u.username FROM comment_mentions m JOIN users u ON u.id = m.mentioned_user_id
      WHERE m.comment_id = ? AND m.reply_id IS ? AND m.kind = 'mention'`).all(input.commentId, replyId) as Array<{ id: string; username: string }>;
    const remove = db.prepare("DELETE FROM comment_mentions WHERE id = ?");
    for (const mention of existing) if (!usernames.has(foldUsername(mention.username))) remove.run(mention.id);
  }
  const recipients = candidates.filter(({ id, username }) => {
    if (id === input.authorId) return false;
    const key = foldUsername(username);
    return usernames.has(key) && !previousUsernames.has(key);
  });
  if (!recipients.length) return [];

  const insert = db.prepare(`INSERT INTO comment_mentions
    (id, project_id, comment_id, reply_id, mentioned_user_id, mentioned_by_user_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET
      id = excluded.id,
      mentioned_by_user_id = excluded.mentioned_by_user_id,
      created_at = excluded.created_at,
      kind = CASE WHEN excluded.reply_id IS NULL AND EXISTS (
        SELECT 1 FROM comment_suggestions suggestion WHERE suggestion.comment_id = excluded.comment_id
          AND suggestion.status = 'pending' AND suggestion.reviewer_id = excluded.mentioned_user_id
      ) THEN 'review' ELSE 'mention' END,
      read_at = NULL,
      read_reason = NULL`);
  const created: CreatedCommentMention[] = [];
  for (const recipient of recipients) {
    const id = randomUUID();
    insert.run(id, input.projectId, input.commentId, replyId, recipient.id, input.authorId, input.createdAt);
    created.push({ id, userId: recipient.id });
  }
  return created;
}

/** Return unread mention counts scoped to one receiving user. */
export function unreadMentionCountsForProjects(db: DatabaseConnection, projectIds: readonly string[], userId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let offset = 0; offset < projectIds.length; offset += 200) {
    const chunk = projectIds.slice(offset, offset + 200);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT project_id, COUNT(*) AS count
      FROM comment_mentions m
      WHERE mentioned_user_id = ? AND read_at IS NULL AND project_id IN (${placeholders})
        AND (EXISTS (SELECT 1 FROM projects p WHERE p.id = m.project_id AND p.owner_id = m.mentioned_user_id)
          OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = m.project_id AND pm.user_id = m.mentioned_user_id))
      GROUP BY project_id`).all(userId, ...chunk) as Array<{ project_id: string; count: number }>;
    for (const row of rows) counts.set(row.project_id, Number(row.count) || 0);
  }
  return counts;
}

function mentionFromRow(row: MentionRow): CommentMention {
  return {
    kind: row.kind,
    id: row.id,
    projectId: row.project_id,
    commentId: row.comment_id,
    replyId: row.reply_id,
    filePath: row.file_path,
    content: row.reply_id ? row.reply_content ?? "" : row.comment_content,
    resolved: Boolean(row.resolved),
    createdAt: row.created_at,
    readAt: row.read_at,
    readReason: row.read_reason
  };
}

const mentionSelect = `SELECT mention.kind, mention.id, mention.project_id, mention.comment_id, mention.reply_id,
  comment.file_path, comment.content AS comment_content, reply.content AS reply_content,
  comment.resolved, mention.created_at, mention.read_at, mention.read_reason
  FROM comment_mentions mention
  JOIN comments comment ON comment.id = mention.comment_id
  LEFT JOIN comment_replies reply ON reply.id = mention.reply_id`;

export function listCommentMentions(db: DatabaseConnection, projectId: string, userId: string, options: { unreadOnly?: boolean; limit?: number; filePath?: string } = {}): CommentMention[] {
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const unreadClause = options.unreadOnly ? "AND mention.read_at IS NULL" : "";
  const fileClause = options.filePath ? "AND comment.file_path = ?" : "";
  const parameters = options.filePath
    ? [projectId, userId, options.filePath, limit]
    : [projectId, userId, limit];
  const rows = db.prepare(`${mentionSelect}
    WHERE mention.project_id = ? AND mention.mentioned_user_id = ? ${unreadClause} ${fileClause}
    ORDER BY mention.created_at DESC LIMIT ?`).all(...parameters) as MentionRow[];
  return rows.map(mentionFromRow);
}

export function commentMentionForUser(db: DatabaseConnection, mentionId: string, projectId: string, userId: string): CommentMention | null {
  const row = db.prepare(`${mentionSelect}
    WHERE mention.id = ? AND mention.project_id = ? AND mention.mentioned_user_id = ?`)
    .get(mentionId, projectId, userId) as MentionRow | undefined;
  return row ? mentionFromRow(row) : null;
}

/** Mark an item read after the UI has opened and located its target thread. */
export function markCommentMentionRead(db: DatabaseConnection, mentionId: string, userId: string, readAt: string, reason: "opened" | "manual" = "opened"): boolean {
  return db.prepare(`UPDATE comment_mentions
    SET read_at = ?, read_reason = ?
    WHERE id = ? AND mentioned_user_id = ? AND read_at IS NULL`)
    .run(readAt, reason, mentionId, userId).changes > 0;
}

/** Explicitly clear every unread notification in a project for one recipient. */
export function markAllCommentMentionsRead(db: DatabaseConnection, projectId: string, userId: string, readAt: string): number {
  return db.prepare(`UPDATE comment_mentions
    SET read_at = ?, read_reason = 'manual'
    WHERE project_id = ? AND mentioned_user_id = ? AND read_at IS NULL`)
    .run(readAt, projectId, userId).changes;
}

/** Resolving a thread makes all existing unread mentions in it non-actionable. */
export function markCommentMentionsResolved(db: DatabaseConnection, commentId: string, resolvedAt: string): number {
  return db.prepare(`UPDATE comment_mentions
    SET read_at = ?, read_reason = 'resolved'
    WHERE comment_id = ? AND read_at IS NULL`)
    .run(resolvedAt, commentId).changes;
}
