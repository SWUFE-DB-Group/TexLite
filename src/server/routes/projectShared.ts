import fs from "node:fs";
import { editorText } from "../sourceLines.js";
import { createHash } from "node:crypto";
import type { Config } from "../config.js";
import type { DatabaseConnection, ProjectRow, UserRow } from "../db.js";
import { reanchorFileComments, offsetToLine, upgradeCommentAnchors, type AnchorRow } from "../anchors.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes } from "../collaboration.js";
import { listProjectFiles, resolveRecordedSourcePath, resolveSourcePath } from "../files.js";
import { httpError, ValidationError } from "../http.js";
import { accessibleProject, canEdit } from "../projects.js";
import { isTextContent } from "../../shared/fileTypes.js";
import { DEFAULT_TEX_FMT_CONFIG } from "../../shared/texFmt.js";
import { sortProjectCommentsBySource } from "../commentSourceOrder.js";
import { suggestionsForProject } from "../commentSuggestions.js";

export const now = (): string => new Date().toISOString();
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
export { escapeGlobPattern } from "../files.js";
export function text(value: unknown, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ValidationError();
  }
  return value.trim();
}

export function dictionaryWord(value: unknown): string {
  if (typeof value !== "string") throw new ValidationError();
  const word = value.trim();
  if (!word || word.length > 64 || /[\s\\{}$%]/u.test(word)) throw new ValidationError();
  return word;
}

export interface ProjectTag {
  id: string;
  name: string;
  color: "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray";
}

export const tagColors = ["red", "orange", "yellow", "green", "blue", "purple", "gray"] as const;

export function tagsForProject(db: DatabaseConnection, projectId: string, userId: string): ProjectTag[] {
  return db.prepare(`SELECT tag.id, tag.name, tag.color
    FROM user_tags tag JOIN user_project_tag_links link ON link.tag_id = tag.id
    WHERE link.project_id = ? AND tag.user_id = ? ORDER BY tag.name COLLATE NOCASE`)
    .all(projectId, userId) as unknown as ProjectTag[];
}

export function tagsForProjects(db: DatabaseConnection, projectIds: string[], userId: string): Map<string, ProjectTag[]> {
  const result = new Map(projectIds.map((projectId) => [projectId, [] as ProjectTag[]]));
  for (let offset = 0; offset < projectIds.length; offset += 500) {
    const chunk = projectIds.slice(offset, offset + 500);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT link.project_id, tag.id, tag.name, tag.color
      FROM user_project_tag_links link JOIN user_tags tag ON tag.id = link.tag_id
      WHERE tag.user_id = ? AND link.project_id IN (${placeholders})
      ORDER BY tag.name COLLATE NOCASE`).all(userId, ...chunk) as unknown as Array<ProjectTag & { project_id: string }>;
    for (const row of rows) result.get(row.project_id)?.push({ id: row.id, name: row.name, color: row.color });
  }
  return result;
}

export function commentsSummaryForProjects(db: DatabaseConnection, projectIds: string[]): Map<string, { totalCount: number; unresolvedCount: number }> {
  const result = new Map<string, { totalCount: number; unresolvedCount: number }>();
  if (!projectIds.length) return result;
  for (let index = 0; index < projectIds.length; index += 100) {
    const chunk = projectIds.slice(index, index + 100);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`
      SELECT project_id,
        COUNT(*) AS total_count,
        SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS unresolved_count
      FROM comments
      WHERE project_id IN (${placeholders})
      GROUP BY project_id
    `).all(...chunk) as Array<{ project_id: string; total_count: number; unresolved_count: number }>;
    for (const row of rows) {
      result.set(row.project_id, {
        totalCount: Number(row.total_count) || 0,
        unresolvedCount: Number(row.unresolved_count) || 0
      });
    }
  }
  return result;
}

export function commentsSummaryForProject(db: DatabaseConnection, projectId: string): { totalCount: number; unresolvedCount: number; filePaths: string[] } {
  const rows = db.prepare(`
    SELECT
      file_path,
      COUNT(*) AS total_count,
      SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS unresolved_count
    FROM comments
    WHERE project_id = ?
    GROUP BY file_path ORDER BY file_path COLLATE NOCASE, file_path
  `).all(projectId) as Array<{ file_path: string; total_count: number; unresolved_count: number }>;
  return {
    totalCount: rows.reduce((sum, row) => sum + Number(row.total_count), 0),
    unresolvedCount: rows.reduce((sum, row) => sum + Number(row.unresolved_count), 0),
    filePaths: rows.map((row) => row.file_path)
  };
}

export function projectJson(project: ProjectRow & {
  permission?: string;
  owner_username?: string;
  owner_display_name?: string;
  last_modified_username?: string | null;
  last_modified_display_name?: string | null;
  shared_member_count?: number;
  archived?: boolean | number;
}, tags: ProjectTag[] = [], commentsSummary?: { totalCount: number; unresolvedCount: number }, unreadMentionCount = 0) {
  return {
    id: project.id,
    ownerId: project.owner_id,
    ownerUsername: project.owner_username,
    ownerDisplayName: project.owner_display_name,
    lastModifiedBy: project.last_modified_by,
    lastModifiedUsername: project.last_modified_username,
    lastModifiedDisplayName: project.last_modified_display_name,
    name: project.name,
    mainFile: project.main_file,
    latexmkrc: project.latexmkrc,
    engine: project.engine,
    icon: project.icon,
    iconColor: project.icon_color,
    chktexEnabled: Boolean(project.chktex_enabled),
    texFmtConfig: typeof project.tex_fmt_config === "string" ? project.tex_fmt_config : DEFAULT_TEX_FMT_CONFIG,
    permission: project.permission,
    sharedMemberCount: project.shared_member_count ?? 0,
    tags,
    unresolvedCommentCount: commentsSummary?.unresolvedCount ?? 0,
    commentCount: commentsSummary?.totalCount ?? 0,
    unreadMentionCount,
    archived: Boolean(project.archived),
    createdAt: project.created_at,
    updatedAt: project.updated_at
  };
}

export function touchProject(db: DatabaseConnection, projectId: string, userId: string | null): void {
  db.prepare("UPDATE projects SET updated_at = ?, last_modified_by = ? WHERE id = ?")
    .run(now(), userId, projectId);
}

export function requireActiveUser(db: DatabaseConnection, user: UserRow): void {
  const current = db.prepare("SELECT disabled FROM users WHERE id = ?").get(user.id) as { disabled: number } | undefined;
  if (!current || current.disabled) {
    throw httpError(401, "AUTH_REQUIRED");
  }
}

/**
 * Authorization must be checked again after a queued mutation acquires its
 * project lock.  A member can be revoked, or ownership can be transferred,
 * while the request is waiting behind another filesystem operation.
 */
export function requireEditableProject(db: DatabaseConnection, projectId: string, user: UserRow) {
  requireActiveUser(db, user);
  const project = accessibleProject(db, projectId, user);
  if (!project) throw httpError(404, "PROJECT_NOT_FOUND");
  if (!canEdit(project)) throw httpError(403, "PROJECT_EDIT_FORBIDDEN");
  return project;
}

/** Owner permission is granted only to the stored project owner. */
export function requireProjectOwnerPermission(db: DatabaseConnection, projectId: string, user: UserRow) {
  requireActiveUser(db, user);
  const project = accessibleProject(db, projectId, user);
  if (!project) throw httpError(404, "PROJECT_NOT_FOUND");
  if (project.permission !== "owner") {
    throw httpError(403, "PROJECT_OWNER_ONLY");
  }
  return project;
}

/** Operations such as ownership transfer require the actual stored owner. */
export function requireActualProjectOwner(db: DatabaseConnection, projectId: string, user: UserRow) {
  requireActiveUser(db, user);
  const project = accessibleProject(db, projectId, user);
  if (!project) throw httpError(404, "PROJECT_NOT_FOUND");
  if (project.owner_id !== user.id) {
    throw httpError(403, "PROJECT_OWNER_ONLY");
  }
  return project;
}

export function projectTextSnapshot(config: Config, projectId: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const entry of listProjectFiles(config, projectId)) {
    if (entry.type !== "file" || !isCollaborativeTextFile(entry.path) || (entry.size ?? 0) > maxCollaborativeFileBytes(config)) continue;
    const absolute = resolveSourcePath(config, projectId, entry.path);
    const bytes = fs.readFileSync(absolute);
    if (isTextContent(bytes)) snapshot.set(entry.path, bytes.toString("utf8"));
  }
  return snapshot;
}

export function reanchorProjectSnapshot(db: DatabaseConnection, projectId: string, before: Map<string, string>, after: Map<string, string>): void {
  for (const filePath of new Set([...before.keys(), ...after.keys()])) {
    reanchorFileComments(db, projectId, filePath, before.get(filePath) ?? "", after.get(filePath) ?? "");
  }
}

export function movedProjectPath(value: string | null, source: string, destination: string): string | null {
  if (value === null) return null;
  if (value === source) return destination;
  return value.startsWith(`${source}/`) ? `${destination}${value.slice(source.length)}` : value;
}

interface CommentRow extends AnchorRow {
  file_path: string;
  author_id: string | null;
  author_username: string | null;
  author_display_name: string | null;
  author_avatar_style: string | null;
  content: string;
  resolved: number;
  resolved_by: string | null;
  resolved_by_username: string | null;
  resolved_by_display_name: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  edited_at: string | null;
}

interface CommentReplyRow {
  id: string;
  author_id: string | null;
  author_username: string | null;
  author_display_name: string | null;
  author_avatar_style: string | null;
  content: string;
  created_at: string;
  updated_at: string;
  edited_at: string | null;
}

export function repliesForComment(db: DatabaseConnection, commentId: string) {
  const rows = db.prepare(`SELECT reply.*, user.username AS author_username,
      user.display_name AS author_display_name, user.avatar_style AS author_avatar_style
    FROM comment_replies reply LEFT JOIN users user ON user.id = reply.author_id
    WHERE reply.comment_id = ? ORDER BY reply.created_at`)
    .all(commentId) as unknown as CommentReplyRow[];
  return rows.map((reply) => ({
    id: reply.id,
    authorId: reply.author_id,
    authorUsername: reply.author_username,
    authorDisplayName: reply.author_display_name,
    authorAvatarStyle: reply.author_avatar_style,
    content: reply.content,
    createdAt: reply.created_at,
    updatedAt: reply.updated_at,
    editedAt: reply.edited_at
  }));
}

/** A formerly valid parent directory may have been replaced by a file.
 * Preserve all explicit path validation errors, including symlink rejection. */
export function resolveCommentSourcePath(config: Config, projectId: string, filePath: string, recorded = false): string | null {
  try {
    return recorded ? resolveRecordedSourcePath(config, projectId, filePath) : resolveSourcePath(config, projectId, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

/** Synchronous so anchor validation and the database write cannot be
 * separated by an incoming edit. Never follow a growing file past its size. */
export function readCommentSource(config: Config, projectId: string, filePath: string, recorded = false) {
  const absolute = resolveCommentSourcePath(config, projectId, filePath, recorded);
  if (absolute === null) return { error: "COMMENT_FILE_NOT_FOUND", status: 404 } as const;
  let fd: number;
  try {
    fd = fs.openSync(absolute, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      return { error: "COMMENT_FILE_NOT_FOUND", status: 404 } as const;
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: "COMMENT_FILE_NOT_FOUND", status: 404 } as const;
    if (stat.size > maxCollaborativeFileBytes(config)) return { error: "FILE_TOO_LARGE", status: 413 } as const;
    if (!isCollaborativeTextFile(filePath)) return { error: "FILE_CONTENT_INVALID", status: 400 } as const;
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== stat.size) return { error: "COMMENT_SOURCE_CHANGED", status: 409 } as const;
    const bytes = buffer.subarray(0, length);
    if (!isTextContent(bytes)) return { error: "FILE_CONTENT_INVALID", status: 400 } as const;
    return { raw: bytes.toString("utf8") };
  } finally {
    fs.closeSync(fd);
  }
}

function commentsForScope(db: DatabaseConnection, config: Config, projectId: string, filePath?: string, knownRaw?: string) {
  const hasFileScope = typeof filePath === "string";
  const fileClause = hasFileScope ? " AND c.file_path = ?" : "";
  // File-scoped reads retain chronological order for backwards compatibility.
  // Project review receives its expanded manuscript order after mapping rows.
  // This is a deterministic fallback, not the document's include order.
  const commentOrder = hasFileScope
    ? "c.created_at"
    : "c.file_path COLLATE NOCASE, c.start_line, c.created_at";
  const rows = db.prepare(`SELECT c.*, u.username AS author_username, u.display_name AS author_display_name, u.avatar_style AS author_avatar_style,
      resolver.username AS resolved_by_username, resolver.display_name AS resolved_by_display_name FROM comments c
    LEFT JOIN users u ON u.id = c.author_id
    LEFT JOIN users resolver ON resolver.id = c.resolved_by
    WHERE c.project_id = ?${fileClause} ORDER BY ${commentOrder}`)
    .all(projectId, ...(hasFileScope ? [filePath] : [])) as unknown as CommentRow[];
  const sourceByPath = new Map<string, string>();
  const hashByPath = new Map<string, string>();
  if (!rows.length) return { comments: [], sourceByPath };
  const byFile = new Map<string, CommentRow[]>();
  for (const row of rows) {
    const comments = byFile.get(row.file_path) ?? [];
    comments.push(row);
    byFile.set(row.file_path, comments);
  }
  for (const [name, comments] of byFile) {
    const raw = knownRaw ?? readCommentSource(config, projectId, name, true).raw;
    // An externally replaced file may now be binary or oversized. Do not
    // migrate its saved anchors against a fabricated empty document.
    if (raw === undefined) continue;
    const source = editorText(raw);
    upgradeCommentAnchors(db, raw, source, comments);
    sourceByPath.set(name, source);
    hashByPath.set(name, createHash("sha256").update(source, "utf8").digest("hex"));
  }

  const replies = db.prepare(`SELECT reply.*, user.username AS author_username, user.display_name AS author_display_name, user.avatar_style AS author_avatar_style
    FROM comment_replies reply
    JOIN comments c ON c.id = reply.comment_id
    LEFT JOIN users user ON user.id = reply.author_id
    WHERE c.project_id = ?${fileClause}
    ORDER BY reply.created_at`)
    .all(projectId, ...(hasFileScope ? [filePath] : [])) as unknown as Array<CommentReplyRow & { comment_id: string }>;

  const replyMap = new Map<string, Array<{
    id: string;
    authorId: string | null;
    authorUsername: string | null;
    authorDisplayName: string | null;
    authorAvatarStyle: string | null;
    content: string;
    createdAt: string;
    updatedAt: string;
    editedAt: string | null;
  }>>();

  for (const reply of replies) {
    const list = replyMap.get(reply.comment_id) ?? [];
    list.push({
      id: reply.id,
      authorId: reply.author_id,
      authorUsername: reply.author_username,
      authorDisplayName: reply.author_display_name,
      authorAvatarStyle: reply.author_avatar_style,
      content: reply.content,
      createdAt: reply.created_at,
      updatedAt: reply.updated_at,
      editedAt: reply.edited_at
    });
    replyMap.set(reply.comment_id, list);
  }

  const suggestions = suggestionsForProject(db, projectId, sourceByPath);
  const comments = rows.map((comment) => ({
    suggestion: suggestions.get(comment.id) ?? null,
    id: comment.id,
    filePath: comment.file_path,
    authorId: comment.author_id,
    authorUsername: comment.author_username,
    authorDisplayName: comment.author_display_name,
    authorAvatarStyle: comment.author_avatar_style,
    selectedText: comment.selected_text,
    contextBefore: comment.context_before,
    contextAfter: comment.context_after,
    anchorSourceHash: hashByPath.get(comment.file_path),
    startOffset: comment.start_offset,
    endOffset: comment.end_offset,
    startLine: offsetToLine(sourceByPath.get(comment.file_path) ?? "", comment.start_offset),
    endLine: offsetToLine(sourceByPath.get(comment.file_path) ?? "", comment.end_offset),
    content: comment.content,
    resolved: Boolean(comment.resolved),
    resolvedById: comment.resolved_by,
    resolvedByUsername: comment.resolved_by_username,
    resolvedByDisplayName: comment.resolved_by_display_name,
    resolvedAt: comment.resolved_at,
    orphaned: Boolean(comment.orphaned),
    createdAt: comment.created_at,
    updatedAt: comment.updated_at,
    editedAt: comment.edited_at,
    replies: replyMap.get(comment.id) ?? []
  }));
  return { comments, sourceByPath };
}

/** Comments anchored in one source file, used for editor decorations. */
export function commentsForFile(db: DatabaseConnection, config: Config, projectId: string, filePath: string, knownRaw?: string) {
  return commentsForScope(db, config, projectId, filePath, knownRaw).comments;
}

/** All project comments in the configured root's expanded reading order. */
export async function commentsForProject(db: DatabaseConnection, config: Config, projectId: string) {
  const { comments, sourceByPath } = commentsForScope(db, config, projectId);
  const project = db.prepare("SELECT main_file FROM projects WHERE id = ?").get(projectId) as { main_file: string } | undefined;
  return sortProjectCommentsBySource(config, projectId, project?.main_file ?? "", comments, sourceByPath);
}
