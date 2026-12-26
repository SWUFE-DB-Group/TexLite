import { randomUUID } from "node:crypto";
import { createSourceAnchor, offsetToLine } from "./anchors.js";
import { maxCollaborativeFileBytes } from "./collaboration.js";
import { insertSourceComment } from "./commentCreation.js";
import { HttpError } from "./http.js";
import { isMissingPathError, resolveSourcePath } from "./files.js";
import { requireMcpProjectPath, type McpProjectCheck } from "./mcpPaths.js";
import { fileStat, maxMcpSourceBytes, mcpSourceVersion, safeText } from "./mcpSource.js";
import { McpToolError, type McpIdentity } from "./mcpTokens.js";
import type { McpToolContext } from "./mcpTools.js";
import { finishMcpWrite, replayMcpWrite, reserveMcpWrite } from "./mcpWriteReceipts.js";
import { now, readCommentSource } from "./routes/projectShared.js";
import { digestToken } from "./security.js";

interface Proposal {
  path: string;
  expectedVersion: string;
  quote: string;
  line?: number;
  content: string;
}

interface Draft extends Proposal {
  line: number;
  draftId: string;
  from: number;
  published?: boolean;
}

interface Review {
  tokenId: string;
  userId: string;
  projectId: string;
  expires: number;
  drafts: Map<string, Draft>;
}

function conflict(): never {
  throw new McpToolError("VERSION_CONFLICT", "Read the current source and call draft_comments again.");
}

// Keep full source text only for the duration of one synchronous snapshot.
function reviewSources(context: McpToolContext, projectId: string, live: boolean) {
  const sources = new Map<string, { text: string; version: string }>();
  const limit = Math.min(maxMcpSourceBytes, maxCollaborativeFileBytes(context.config));
  let remaining = 8 * maxMcpSourceBytes;
  return (path: string) => {
    let source = sources.get(path);
    if (!source) {
      const stat = fileStat(resolveSourcePath(context.config, projectId, path));
      if (!stat.isFile()) throw new McpToolError("NOT_FOUND", "The source file does not exist.");
      let raw = live ? context.collaboration.fileContent(projectId, path) : null;
      if (raw === null) {
        if (stat.size > limit) throw new McpToolError("FILE_TOO_LARGE", "The file exceeds the MCP size limit.");
        const disk = readCommentSource(context.config, projectId, path);
        if (disk.error) {
          throw new McpToolError(disk.status === 404 ? "NOT_FOUND" : disk.error, "Cannot read the comment source.");
        }
        raw = disk.raw;
      }
      const text = safeText(raw, limit);
      remaining -= Buffer.byteLength(text);
      if (remaining < 0) throw new McpToolError("FILE_TOO_LARGE", "Review at most 8 MiB of source files per preview.");
      source = { text, version: mcpSourceVersion(projectId, path, text) };
      sources.set(path, source);
    }
    return source;
  };
}

function verifyDraft(read: ReturnType<typeof reviewSources>, draft: Draft): string {
  const location = JSON.stringify(draft.path) + " (original line " + draft.line + ")";
  const guidance = " No comments were published. Tell the user, reread the source and call draft_comments again for approval.";
  let source;
  try {
    source = read(draft.path);
  } catch (error) {
    if (error instanceof McpToolError || (error instanceof HttpError && error.statusCode < 500) || isMissingPathError(error)) {
      throw new McpToolError("ANCHOR_LOST", "Cannot verify the comment anchor because the source is unavailable at " + location + "." + guidance);
    }
    throw error;
  }
  if (source.text.slice(draft.from, draft.from + draft.quote.length) !== draft.quote) {
    throw new McpToolError("ANCHOR_LOST", "The quoted text no longer matches its original position in " + location + "." + guidance);
  }
  if (source.version !== draft.expectedVersion) {
    throw new McpToolError("VERSION_CONFLICT", "The file changed after drafting the comment at " + location + "." + guidance);
  }
  return source.text;
}

function locate(source: string, { quote, line }: Proposal) {
  let start = 0;
  for (let n = 1; line && n < line; n++) {
    start = source.indexOf("\n", start) + 1;
    if (!start) throw new McpToolError("NO_MATCH", "The requested line is beyond the end of the file.");
  }
  const newline = line ? source.indexOf("\n", start) : -1;
  const end = newline < 0 ? source.length : newline;
  const from = source.indexOf(quote, start);
  if (from < 0 || from > end) throw new McpToolError("NO_MATCH", "Quote the exact text at the requested location.");
  const next = source.indexOf(quote, from + 1);
  if (next >= 0 && next <= end) throw new McpToolError("AMBIGUOUS_MATCH", "Specify the starting line or use a longer unique quote.");
  const lineStart = from ? source.lastIndexOf("\n", from - 1) + 1 : 0;
  let column = 1;
  for (let i = lineStart; i < from; i++) {
    if (source.codePointAt(i)! > 0xffff) i++;
    column++;
  }
  return { from, line: line ?? offsetToLine(source, from), column };
}

export class McpCommentReviews {
  private readonly reviews = new Map<string, Review>();

  async preview(context: McpToolContext, { tokenId, userId }: McpIdentity, projectId: string,
    proposals: Proposal[], limit: number, preflight: McpProjectCheck) {
    return context.projectMutations.runSnapshot(projectId, async () => {
      await context.collaboration.recoverPersistedRoom(projectId);
      const { latexmkrc } = preflight();
      const paths = [...new Set(proposals.map(proposal => proposal.path))];
      for (const path of paths) requireMcpProjectPath(path, latexmkrc);
      context.projectMutations.reconcileExternalSources(projectId, paths);
      const read = reviewSources(context, projectId, true);
      const drafts = new Map<string, Draft>();
      const seen = new Set<string>();
      const preview = proposals.map(proposal => {
        const source = read(proposal.path);
        if (source.version !== proposal.expectedVersion) conflict();
        const { from, line, column } = locate(source.text, proposal);
        const { path, quote, content } = proposal;
        const key = JSON.stringify([path, from, quote, content]);
        if (seen.has(key)) throw new McpToolError("INVALID_ARGUMENT", "Duplicate comment draft.");
        seen.add(key);
        const draftId = randomUUID();
        drafts.set(draftId, { ...proposal, draftId, from, line });
        return { draftId, path, line, column, quote, content };
      });
      const time = Date.now();
      const owned: string[] = [];
      for (const [id, review] of this.reviews) {
        if (review.expires <= time) this.reviews.delete(id);
        else if (review.tokenId === tokenId) owned.push(id);
      }
      if (owned.length >= 8) this.reviews.delete(owned[0]);
      if (this.reviews.size >= 64) this.reviews.delete(this.reviews.keys().next().value!);
      const reviewId = randomUUID();
      const expires = time + 30 * 60_000;
      this.reviews.set(reviewId, { tokenId, userId, projectId, expires, drafts });
      return { reviewId, expiresAt: new Date(expires).toISOString(), limit, drafts: preview };
    }, { preflight });
  }

  async publish(context: McpToolContext, { tokenId, userId }: McpIdentity, projectId: string,
    reviewId: string, ids: string[], key: string, preflight: McpProjectCheck): Promise<Record<string, unknown>> {
    const { db, collaboration, projectMutations, notifications } = context;
    const digest = digestToken(JSON.stringify(["publish_comments", projectId, reviewId, ids]));
    return projectMutations.runSnapshot(projectId, async () => {
      const replay = replayMcpWrite(db, tokenId, key, digest);
      if (replay) return replay;
      const review = this.reviews.get(reviewId);
      if (!review || review.tokenId !== tokenId || review.userId !== userId || review.projectId !== projectId || review.expires <= Date.now()) {
        throw new McpToolError("REVIEW_NOT_FOUND", "Call draft_comments first with this token and project.");
      }
      const drafts = ids.map(id => {
        const draft = review.drafts.get(id);
        if (!draft) throw new McpToolError("INVALID_ARGUMENT", "Select drafts from the specified review.");
        if (draft.published) throw new McpToolError("ALREADY_PUBLISHED", "A selected comment has already been published.");
        return draft;
      });
      await collaboration.recoverPersistedRoom(projectId);
      const { latexmkrc } = preflight();
      const paths = [...new Set(drafts.map(draft => draft.path))];
      for (const path of paths) requireMcpProjectPath(path, latexmkrc);
      if (this.reviews.get(reviewId) !== review || review.expires <= Date.now()) {
        throw new McpToolError("REVIEW_NOT_FOUND", "Call draft_comments first with this token and project.");
      }
      projectMutations.reconcileExternalSources(projectId, paths);
      projectMutations.flushProject(projectId);
      preflight();
      const read = reviewSources(context, projectId, false);
      const inputs = drafts.map(draft => {
        const source = verifyDraft(read, draft);
        const end = draft.from + draft.quote.length;
        return { projectId, filePath: draft.path, authorId: userId, content: draft.content, source,
          anchor: createSourceAnchor(source, draft.from, end), createdAt: now() };
      });
      const { inserted, result } = db.transaction(() => {
        reserveMcpWrite(db, tokenId, key, digest);
        const inserted = inputs.map(input => insertSourceComment(db, input));
        const result = { reviewId, published: inserted.map(({ id }, i) => ({ draftId: ids[i], commentId: id })) };
        finishMcpWrite(db, tokenId, key, result);
        return { inserted, result };
      })();
      for (const draft of drafts) draft.published = true;
      collaboration.signalComments(projectId);
      for (const { id, mentions } of inserted) notifications.notifyComment({ projectId, commentId: id, authorId: userId, mentions });
      return result;
    }, { preflight });
  }
}
