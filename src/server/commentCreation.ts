import { randomUUID } from "node:crypto";
import { offsetToLine, type SourceAnchor } from "./anchors.js";
import { createCommentMentions } from "./commentMentions.js";
import type { DatabaseConnection } from "./db.js";

/** Insert a native source comment and its mentions inside the caller's transaction. */
export function insertSourceComment(db: DatabaseConnection, input: {
  projectId: string; filePath: string; authorId: string; source: string; anchor: SourceAnchor; content: string; createdAt: string;
}): string {
  const { projectId, filePath, authorId, source, anchor, content, createdAt } = input;
  const id = randomUUID();
  db.prepare(`INSERT INTO comments
    (id, project_id, file_path, author_id, selected_text, start_offset, end_offset,
     context_before, context_after, orphaned, start_line, end_line, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
    .run(id, projectId, filePath, authorId, anchor.selectedText, anchor.startOffset, anchor.endOffset,
      anchor.contextBefore, anchor.contextAfter, offsetToLine(source, anchor.startOffset),
      offsetToLine(source, anchor.endOffset), content, createdAt, createdAt);
  createCommentMentions(db, { projectId, commentId: id, authorId, content, createdAt });
  return id;
}
