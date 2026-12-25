import { offsetToLine, upgradeCommentAnchors, type AnchorRow } from "./anchors.js";
import { httpError } from "./http.js";
import { visibleMcpPath, mcpProjectConfigMatcher, type McpProjectCheck } from "./mcpPaths.js";
import { McpToolError } from "./mcpTokens.js";
import type { ProjectFileCreationContext } from "./projectFileCreate.js";
import { readCommentSource } from "./routes/projectShared.js";
import { editorText } from "./sourceLines.js";

export const maxCommentPage = 25;
const maxCommentQuote = 8_192;
export type CommentStatus = "open" | "resolved" | "all";

type RowKey = { created_at: string; id: string };
type SummaryRow = RowKey & { file_path: string; author_username: string | null; author_name: string | null;
  resolved: number; orphaned: number; reply_count: number; content: string; selected_text: string };
type ThreadRow = SummaryRow & AnchorRow & { edited_at: string | null; resolved_at: string | null };
type ReplyRow = RowKey & { author_username: string | null; author_name: string | null; content: string; edited_at: string | null };

function decodeCursor(cursor: string | undefined, scope: readonly (string | null)[]): RowKey | undefined {
  if (cursor === undefined) return undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(decoded) && decoded.length === scope.length + 2 && scope.every((value, index) => decoded[index] === value)) {
      const [created_at, id] = decoded.slice(-2);
      if (typeof created_at === "string" && created_at.length <= 64 && typeof id === "string" && id.length <= 128) {
        return { created_at, id };
      }
    }
  } catch { /* Invalid cursor; never use it to query a different scope. */ }
  throw new McpToolError("INVALID_ARGUMENT", "Invalid comment cursor for this project, filter or thread.");
}

const encodeCursor = (scope: readonly (string | null)[], row: RowKey) =>
  Buffer.from(JSON.stringify([...scope, row.created_at, row.id])).toString("base64url");

const author = (row: { author_username: string | null; author_name: string | null }) =>
  ({ username: row.author_username, displayName: row.author_name });

function excerpt(value: string, limit: number): string {
  const chars = Array.from(value.slice(0, 2 * (limit + 1)));
  return chars.length > limit ? chars.slice(0, limit).join("") + "…" : value;
}

export async function listMcpComments(context: ProjectFileCreationContext, projectId: string, options: {
  file?: string; status: CommentStatus; cursor?: string; limit: number;
}, preflight: McpProjectCheck) {
  const { db, projectMutations } = context;
  const { file, status, cursor, limit } = options;
  const scope = ["comments", projectId, file ?? null, status];
  const after = decodeCursor(cursor, scope);
  return projectMutations.runSnapshot(projectId, () => {
    const filter = [file === undefined ? "" : "AND c.file_path = ?", status === "all" ? "" : "AND c.resolved = ?",
      after ? "AND (c.created_at, c.id) < (?, ?)" : ""].join(" ");
    const params = [...(file === undefined ? [] : [file]), ...(status === "all" ? [] : [Number(status === "resolved")]),
      ...(after ? [after.created_at, after.id] : [])];
    const rows = db.prepare(`SELECT c.id, c.file_path, c.created_at, c.resolved, c.orphaned,
        substr(c.content, 1, 601) AS content, substr(c.selected_text, 1, 321) AS selected_text,
        u.username AS author_username, u.display_name AS author_name,
        (SELECT count(*) FROM comment_replies r WHERE r.comment_id = c.id) AS reply_count
      FROM comments c LEFT JOIN users u ON u.id = c.author_id
      WHERE c.project_id = ? ${filter} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`)
      .all(projectId, ...params, limit + 1) as SummaryRow[];
    // Page on the underlying key, even if every row on this page was hidden.
    // Otherwise a filtered page could get stuck or stop before visible rows.
    const isConfig = mcpProjectConfigMatcher(preflight().latexmkrc);
    const comments = rows.slice(0, limit).filter(row => visibleMcpPath(row.file_path)
      && !isConfig(row.file_path)).map(row => ({
      id: row.id, file: row.file_path, status: row.resolved ? "resolved" : "open", author: author(row),
      anchorText: excerpt(row.selected_text, 320), anchorStatus: row.orphaned ? "orphaned" : "attached",
      messageExcerpt: excerpt(row.content, 600), replyCount: row.reply_count, createdAt: row.created_at
    }));
    return { comments, nextCursor: rows.length > limit ? encodeCursor(scope, rows[limit - 1]) : null };
  }, { preflight });
}

export async function getMcpCommentThread(context: ProjectFileCreationContext, projectId: string, options: {
  commentId: string; cursor?: string; limit: number;
}, preflight: McpProjectCheck) {
  const { db, config, projectMutations } = context;
  const { commentId, cursor, limit } = options;
  const scope = ["replies", projectId, commentId];
  const after = decodeCursor(cursor, scope);
  return projectMutations.runConsistentRead(projectId, () => {
    const row = db.prepare(`SELECT c.*, u.username AS author_username, u.display_name AS author_name,
        (SELECT count(*) FROM comment_replies r WHERE r.comment_id = c.id) AS reply_count
      FROM comments c LEFT JOIN users u ON u.id = c.author_id WHERE c.project_id = ? AND c.id = ?`)
      .get(projectId, commentId) as ThreadRow | undefined;
    if (!row || !visibleMcpPath(row.file_path) || mcpProjectConfigMatcher(preflight().latexmkrc)(row.file_path)) throw httpError(404, "COMMENT_NOT_FOUND");
    const snapshot = readCommentSource(config, projectId, row.file_path, true);
    const source = snapshot.raw === undefined ? null : editorText(snapshot.raw);
    if (source !== null) upgradeCommentAnchors(db, snapshot.raw!, source, [row]);
    const attached = source !== null && !row.orphaned && row.start_offset >= 0 && row.end_offset >= row.start_offset
      && row.end_offset <= source.length && source.slice(row.start_offset, row.end_offset) === row.selected_text;
    const replies = db.prepare(`SELECT r.id, r.content, r.created_at, r.edited_at,
        u.username AS author_username, u.display_name AS author_name
      FROM comment_replies r LEFT JOIN users u ON u.id = r.author_id
      WHERE r.comment_id = ? ${after ? "AND (r.created_at, r.id) > (?, ?)" : ""}
      ORDER BY r.created_at, r.id LIMIT ?`)
      .all(commentId, ...(after ? [after.created_at, after.id] : []), limit + 1) as ReplyRow[];
    return {
      comment: { id: row.id, file: row.file_path, status: row.resolved ? "resolved" : "open", author: author(row),
        message: row.content, createdAt: row.created_at, editedAt: row.edited_at, resolvedAt: row.resolved_at, replyCount: row.reply_count,
        anchor: { exactText: excerpt(row.selected_text, maxCommentQuote), status: attached ? "attached" : "orphaned",
          startLine: attached ? offsetToLine(source, row.start_offset) : null,
          endLine: attached ? offsetToLine(source, row.end_offset) : null } },
      replies: replies.slice(0, limit).map(reply => ({
        id: reply.id, author: author(reply), message: reply.content, createdAt: reply.created_at, editedAt: reply.edited_at
      })),
      nextCursor: replies.length > limit ? encodeCursor(scope, replies[limit - 1]) : null
    };
  }, { preflight });
}
