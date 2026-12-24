import { agentReviewCommentLimit } from "../shared/agentCommentReview.js";
import type { CommentNotifications } from "./commentNotifications.js";
import { McpCommentReviews } from "./mcpCommentReviews.js";
import fs from "node:fs";
import path from "node:path";
import { resourceFileKind } from "../shared/fileTypes.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes } from "./collaboration.js";
import { availablePdf, compileMainFile, readCompileRun } from "./compileArtifacts.js";
import { loadSubmissionBuild, submissionFilename } from "./compileSubmission.js";
import { MAX_COMPILE_LOG_SIZE } from "./compiler.js";
import { isMissingPathError, readProjectText, resolveSourcePath, resolveSourceRoot } from "./files.js";
import { HttpError } from "./http.js";
import { validateMainDocument } from "./latexRoot.js";
import { artifactDownloadPath, compileRunIdPattern, findMcpPdf, mcpPdfFilename, requireMcpSubmissionPaths } from "./mcpArtifacts.js";
import { getMcpCommentThread, listMcpComments, maxCommentPage } from "./mcpComments.js";
import { visibleMcpName as visibleName, visibleMcpPath } from "./mcpPaths.js";
import { fileStat, maxMcpSourceBytes as maxFileBytes, safeText, mcpSourceVersion as version } from "./mcpSource.js";
import { McpToolError, type McpIdentity, type McpTokens } from "./mcpTokens.js";
import { finishMcpWrite, replayMcpWrite, reserveMcpWrite, uncertainMcpWrite } from "./mcpWriteReceipts.js";
import { createProjectTextFile, type ProjectFileCreationContext } from "./projectFileCreate.js";
import { canEdit, type AccessibleProject } from "./projects.js";
import { executeProjectCompile, type ProjectCompileContext } from "./projectCompile.js";
import { digestToken } from "./security.js";
import { editorText } from "./sourceLines.js";

const maxReadBytes = 64 * 1024;
const maxDirectoryEntries = 10_000;
const maxEdits = 50;
const maxCompileCalls = 4;
const maxLogCharacters = 16_384;
const maxLogOffset = MAX_COMPILE_LOG_SIZE + 1;
const maxSubmissionPage = 200;

const string = (maxLength: number, minLength = 1) => ({ type: "string", minLength, maxLength });
const integer = (maximum: number) => ({ type: "integer", minimum: 1, maximum });
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const sourcePath = string(1024);
const runIdSchema = { ...string(36, 36), pattern: compileRunIdPattern.source };
const idempotencyKey = { ...string(128), pattern: "^[A-Za-z0-9_-]+$" };
const sourceVersionSchema = { ...string(64, 64), pattern: "^[a-f0-9]{64}$" };
const commentCursor = string(8192);
const defaultDrafts = 20;
const maxDrafts = 100;
const draftSchema = object({ path: sourcePath, expectedVersion: sourceVersionSchema, quote: string(600),
  line: integer(maxFileBytes + 1), content: string(agentReviewCommentLimit) }, ["path", "expectedVersion", "quote", "content"]);
const tools = {
  list_projects: { description: "List projects this account can currently access, with IDs and current permissions. Use nextCursor for the next page.",
    inputSchema: object({ cursor: string(128), limit: integer(100) }), write: false },
  get_project: { description: "Get the name, main file and compiler of the authorized TexLite project.",
    inputSchema: object({}), write: false },
  set_main_document: { description: "Change the project's default main document to an existing LaTeX root file. Only the project owner can do this. Pass expectedMainFile to reject a concurrent settings change.",
    inputSchema: object({ mainFile: sourcePath, expectedMainFile: sourcePath }, ["mainFile"]), write: true },
  compile_project: { description: "Compile the default main document, or pass mainFile for this build only. Requires edit access. Waits for the shared compile queue and returns the run ID, result and a log excerpt.",
    inputSchema: object({ mainFile: sourcePath }), write: true },
  get_compile_status: { description: "Get the active or latest build for the default main document (or mainFile), or inspect a specific runId. Also reports the separate last published PDF run and the log tail. Pass logOffset=1 to read the retained log from the start, then follow nextLogOffset.",
    inputSchema: object({ mainFile: sourcePath, runId: runIdSchema, logOffset: integer(maxLogOffset) }), write: false },
  download_pdf: { description: "Get a URL for the published PDF or a specific successful run. Make an HTTP GET on the same server with the same MCP Bearer token to download the bytes.",
    inputSchema: object({ mainFile: sourcePath, runId: runIdSchema }), write: false },
  download_submission_package: { description: "Preview the recorded source files and get an authenticated download URL. HTTP GET with the same MCP Bearer token builds and downloads a ZIP from the selected published run. includeBbl defaults to false.",
    inputSchema: object({ mainFile: sourcePath, runId: runIdSchema, includeBbl: { type: "boolean" },
      offset: integer(16 * 1024 * 1024), limit: integer(maxSubmissionPage) }), write: false },
  list_files: { description: "List immediate children of a source directory. Use nextCursor for the next page; the default is the project source root.",
    inputSchema: object({ directory: string(1024, 0), cursor: string(8192), limit: integer(100) }), write: false },
  read_file: { description: "Read current collaborative UTF-8 text and its version. Lines and columns are one-based; use continuation to resume a truncated response.",
    inputSchema: object({ path: sourcePath, startLine: integer(maxFileBytes + 1), endLine: integer(maxFileBytes + 1), startColumn: integer(maxFileBytes + 1) }, ["path"]), write: false },
  list_comments: { description: "List published project comments, newest first, with excerpts and reply counts. Defaults to open threads; optionally filter by file or include resolved threads. Follow nextCursor even if a page is empty.",
    inputSchema: object({ file: sourcePath, status: { enum: ["open", "resolved", "all"] }, cursor: commentCursor, limit: integer(maxCommentPage) }), write: false },
  get_comment_thread: { description: "Read a published comment, its current anchor location (if still attached), and replies in time order. Use nextCursor to continue the replies.",
    inputSchema: object({ commentId: string(128), cursor: commentCursor, limit: integer(maxCommentPage) }, ["commentId"]), write: false },
  draft_comments: { description: "Prepare new top-level source comment drafts for user review without publishing them. Supply up to 20 by default (no replies). Set limit only if the user requests another maximum (1-100). Use exact source quotes and expectedVersion from read_file. For repeated quotes specify the 1-based starting line. Show the numbered preview and wait for explicit user approval before calling publish_comments. No comments or notifications are sent.",
    inputSchema: object({ drafts: { type: "array", items: draftSchema, minItems: 1, maxItems: maxDrafts },
      limit: { ...integer(maxDrafts), default: defaultDrafts } }, ["drafts"]), write: false },
  publish_comments: { description: "Call draft_comments first. Publish only user-approved draft IDs from that review within 30 minutes using the same token and project. Direct comment text is rejected. On ANCHOR_LOST or VERSION_CONFLICT, inform the user and obtain approval for new drafts. Requires edit permission. Posts top-level comments as the token owner and may notify mentioned users. Retry with the same idempotencyKey.",
    inputSchema: object({ reviewId: string(36, 36), draftIds: { type: "array", items: string(36, 36), uniqueItems: true,
      minItems: 1, maxItems: maxDrafts }, idempotencyKey }, ["reviewId", "draftIds", "idempotencyKey"]), write: true },
  create_file: { description: "Create a new UTF-8 source file in an existing directory. Requires project edit permission. Never overwrites a file. Reuse the same idempotencyKey only when retrying the same request.",
    inputSchema: object({ path: sourcePath, content: string(maxFileBytes, 0), idempotencyKey }, ["path", "content", "idempotencyKey"]), write: true },
  edit_file: { description: "Apply unique, nonoverlapping exact text replacements to the version returned by read_file. Requires project edit permission. After a conflict, read the file again before deciding whether to retry.",
    inputSchema: object({ path: sourcePath, expectedVersion: sourceVersionSchema,
      edits: { type: "array", minItems: 1, maxItems: maxEdits, items: object({ oldText: string(maxFileBytes), newText: string(maxFileBytes, 0) }, ["oldText", "newText"]) },
      idempotencyKey }, ["path", "expectedVersion", "edits", "idempotencyKey"]), write: true }
} as const;
type ToolName = keyof typeof tools;
type JsonObject = Record<string, unknown>;
interface Replacement { oldText: string; newText: string }
type Audit = (event: { tokenId: string; userId: string; projectId: string | null; tool: string; path?: string; outcome: string; version?: string }) => void;

export function jsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message: string): never { throw new McpToolError("INVALID_ARGUMENT", message); }
function limitedString(value: unknown, name: string, limit: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.length) || value.length > limit || /\p{Surrogate}/u.test(value)) {
    invalid("Invalid " + name + ".");
  }
  return value;
}

function boundedInteger(value: unknown, name: string, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) invalid("Invalid " + name + ".");
  return value;
}

export function relativePath(value: unknown, name: string, rootAllowed = false): string {
  const relative = limitedString(value, name, 1024, rootAllowed);
  if (rootAllowed && !relative) return "";
  if (!visibleMcpPath(relative)) {
    throw new McpToolError("INVALID_PATH", "Use an allowed project-relative source path.");
  }
  return relative;
}

function boundedLog(log: string, offset?: number) {
  let start = offset === undefined ? Math.max(0, log.length - maxLogCharacters) : Math.min(offset - 1, log.length);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(log.charAt(start))) start++;
  let end = Math.min(start + maxLogCharacters, log.length);
  if (/[\uDC00-\uDFFF]/.test(log.charAt(end))) end--;
  return { log: log.slice(start, end), logStart: start + 1, nextLogOffset: end < log.length ? end + 1 : null,
    logTruncated: start > 0 || end < log.length };
}

export interface McpToolContext extends ProjectFileCreationContext, ProjectCompileContext {
  notifications: CommentNotifications;
  refreshAgentContext: (projectId: string) => Promise<void>;
}

function requireTextPath(relative: string): void {
  if (!isCollaborativeTextFile(relative)) throw new McpToolError("UNSUPPORTED_FILE", "This path is not a supported text file.");
}

function takeLines(content: string, startLine: number, endLine: number, startColumn: number): JsonObject {
  const lines = content.split("\n");
  if (startLine > lines.length) invalid("startLine is beyond the end of the file.");
  const lastLine = Math.min(lines.length, endLine);
  const chars = lines[startLine - 1][Symbol.iterator]();
  let startOffset = 0;
  for (let column = 1; column < startColumn; column++) {
    const next = chars.next();
    if (next.done) invalid("startColumn is beyond the end of the line.");
    startOffset += next.value.length;
  }
  const excerpt: string[] = [];
  let bytes = 0;
  let includedLine = startLine;
  const result = (line?: number, column?: number) => ({
    content: excerpt.join(""), startLine, startColumn, endLine: includedLine, totalLines: lines.length,
    truncated: line !== undefined, continuation: line !== undefined ? { startLine: line, startColumn: column } : null
  });
  for (let line = startLine; line <= lastLine; line++) {
    if (line > startLine) {
      // Resume at the end of the previous line if even its separator didn't fit.
      if (bytes === maxReadBytes) return result(line - 1, Array.from(lines[line - 2]).length + 1);
      excerpt.push("\n");
      bytes++;
    }
    includedLine = line;
    const value = line === startLine ? lines[line - 1].slice(startOffset) : lines[line - 1];
    const length = Buffer.byteLength(value);
    if (bytes + length <= maxReadBytes) { excerpt.push(value); bytes += length; continue; }
    let offset = 0;
    let column = line === startLine ? startColumn : 1;
    for (const char of value) {
      const size = Buffer.byteLength(char);
      if (bytes + size > maxReadBytes) break;
      bytes += size; offset += char.length; column++;
    }
    excerpt.push(value.slice(0, offset));
    return result(line, column);
  }
  return result(lastLine < lines.length ? lastLine + 1 : undefined, 1);
}

export class McpTools {
  private readonly reviews = new McpCommentReviews();
  private activeCompiles = 0;

  constructor(private readonly context: McpToolContext, private readonly tokens: McpTokens, private readonly audit: Audit,
    private readonly warnCompile: (error: unknown, directory: string) => void) {}

  list(identity: McpIdentity): JsonObject[] {
    const allProjects = identity.boundProjectId === null;
    if (allProjects) this.tokens.authorize(identity);
    // With account scope, discovery does not target a specific project.
    // Each write still checks the selected project's current access.
    const boundProject = identity.boundProjectId === null ? null : this.tokens.authorizeProject(identity, identity.boundProjectId);
    const writeAvailable = !boundProject || canEdit(boundProject);
    return Object.entries(tools).filter(([name, tool]) => (allProjects || name !== "list_projects") && (!tool.write || writeAvailable)
      && (name !== "set_main_document" || !boundProject || boundProject.permission === "owner"))
      .map(([name, { description, inputSchema, write }]) => ({ name, description,
        inputSchema: allProjects && name !== "list_projects" ? object({
          projectId: { ...string(128), description: "Project ID returned by list_projects." }, ...inputSchema.properties
        }, ["projectId", ...inputSchema.required]) : inputSchema,
        annotations: { readOnlyHint: !write, destructiveHint: name === "edit_file" || name === "set_main_document",
          idempotentHint: name !== "compile_project", openWorldHint: name === "publish_comments" }
      }));
  }

  async call(identity: McpIdentity, name: ToolName, args: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const spec = tools[name];
    const checkSignal = () => {
      if (signal.aborted) throw new McpToolError("REQUEST_CANCELLED", "The request is no longer active.");
    };
    let projectId = identity.boundProjectId;
    let relative: string | undefined;
    const audit = (outcome: string, version?: string) =>
      this.audit({ tokenId: identity.tokenId, userId: identity.userId, projectId, tool: name, path: relative, outcome, version });
    try {
      checkSignal();
      const acceptsProject = projectId === null && name !== "list_projects";
      if (Object.keys(args).some(key => !(acceptsProject && key === "projectId") && !Object.hasOwn(spec.inputSchema.properties, key))) {
        invalid("Unexpected tool argument.");
      }
      if (name === "list_projects") {
        const cursor = args.cursor === undefined ? "" : limitedString(args.cursor, "cursor", 128);
        const result = this.tokens.listProjects(identity, cursor, boundedInteger(args.limit, "limit", 100, 50));
        audit("ok");
        return result;
      }
      const targetId = projectId ?? limitedString(args.projectId, "projectId", 128);
      projectId = targetId;
      const preflight = () => {
        checkSignal();
        return this.tokens.authorizeProject(identity, targetId, spec.write);
      };
      const project = preflight();
      if (name === "get_project") {
        audit("ok");
        return { id: project.id, name: project.name, mainFile: project.main_file, engine: project.engine,
          permission: project.permission, scopes: [...(canEdit(project) ? ["files:read", "files:write"] : ["files:read"]), "comments:read", ...(canEdit(project) ? ["comments:write"] : [])] };
      }
      if (name === "draft_comments") {
        const limit = boundedInteger(args.limit, "limit", maxDrafts, defaultDrafts);
        if (!Array.isArray(args.drafts) || !args.drafts.length || args.drafts.length > limit) {
          invalid("Provide between 1 and " + limit + " drafts.");
        }
        const drafts = args.drafts.map(draft => {
          if (!jsonObject(draft) || Object.keys(draft).some(key => !Object.hasOwn(draftSchema.properties, key))) invalid("Invalid draft.");
          const path = relativePath(draft.path, "path");
          requireTextPath(path);
          const quote = editorText(limitedString(draft.quote, "quote", 600));
          const content = limitedString(draft.content, "content", agentReviewCommentLimit).trim();
          if (!quote.trim() || !content || content.includes("\0")) invalid("Provide a nonempty quote and comment.");
          return { path, quote, content, expectedVersion: requireVersion(draft.expectedVersion, "expectedVersion"),
            line: draft.line === undefined ? undefined : boundedInteger(draft.line, "line", maxFileBytes + 1, 1) };
        });
        const result = await this.reviews.preview(this.context, identity, targetId, drafts, limit, preflight);
        audit("ok");
        return result;
      }
      if (name === "publish_comments") {
        const reviewId = limitedString(args.reviewId, "reviewId", 36);
        if (!Array.isArray(args.draftIds) || !args.draftIds.length || args.draftIds.length > maxDrafts) invalid("Select drafts to publish.");
        const ids = args.draftIds.map(id => limitedString(id, "draftId", 36));
        if (new Set(ids).size !== ids.length) invalid("Duplicate draft ID.");
        const result = await this.reviews.publish(this.context, identity, targetId, reviewId, ids, requireIdempotencyKey(args.idempotencyKey), preflight);
        audit(result.replayed ? "replayed" : "ok");
        return result;
      }
      if (name === "list_comments" || name === "get_comment_thread") {
        const paging = { cursor: args.cursor === undefined ? undefined : limitedString(args.cursor, "cursor", 8192),
          limit: boundedInteger(args.limit, "limit", maxCommentPage, 15) };
        if (name === "list_comments") {
          relative = args.file === undefined ? undefined : relativePath(args.file, "file");
          const status = args.status === undefined ? "open" : args.status;
          if (status !== "open" && status !== "resolved" && status !== "all") invalid("Invalid comment status.");
          const result = await listMcpComments(this.context, targetId, { ...paging, file: relative, status }, preflight);
          audit("ok");
          return result;
        }
        const result = await getMcpCommentThread(this.context, targetId, {
          ...paging, commentId: limitedString(args.commentId, "commentId", 128)
        }, preflight);
        relative = result.comment.file;
        audit("ok");
        return result;
      }
      if (name === "set_main_document") {
        relative = relativePath(args.mainFile, "mainFile");
        const expected = args.expectedMainFile === undefined ? undefined : relativePath(args.expectedMainFile, "expectedMainFile");
        const owner = () => {
          const current = preflight();
          if (current.permission !== "owner") throw new McpToolError("PROJECT_OWNER_ONLY", "Only the project owner can change the main document.");
          return current;
        };
        owner();
        const result = await this.setMainDocument(targetId, relative, expected, identity.userId, owner);
        audit("ok");
        return result;
      }
      if (name === "compile_project") {
        const mainFile = args.mainFile === undefined ? undefined : relativePath(args.mainFile, "mainFile");
        relative = mainFile ?? project.main_file;
        if (this.activeCompiles >= maxCompileCalls) throw new McpToolError("COMPILE_BUSY", "Too many MCP compile requests are active. Try again shortly.");
        const authorize = () => {
          const current = this.tokens.authorizeProject(identity, targetId, true);
          relativePath(mainFile ?? current.main_file, "mainFile");
          return current;
        };
        this.activeCompiles++;
        try {
          const compiled = await executeProjectCompile(this.context, {
            id: targetId, user: this.tokens.authorize(identity), body: { mainFile }, authorize, checkAdmission: checkSignal, warn: this.warnCompile
          });
          void this.context.refreshAgentContext(targetId);
          preflight();
          const result = compiled.response;
          if (!result) throw new McpToolError(compiled.errorCode, "The source was busy. Try compiling again shortly.");
          audit(result.ok ? "ok" : result.cancelled ? "cancelled" : "compile_failed");
          return { mainFile: result.mainFile, runId: result.runId, ok: result.ok, cancelled: result.cancelled,
            skipped: result.skipped, stale: result.stale, pdfAvailable: result.pdfSizeBytes !== null, ...boundedLog(result.log) };
        } finally {
          this.activeCompiles--;
        }
      }
      if (name === "get_compile_status" || name === "download_pdf" || name === "download_submission_package") {
        const { config, db } = this.context;
        relative = relativePath(args.mainFile === undefined ? project.main_file : args.mainFile, "mainFile");
        const mainFile = compileMainFile(config, targetId, project.main_file, relative);
        if (!mainFile) throw new McpToolError("MAIN_DOCUMENT_INVALID", "The selected main document is not available.");
        const runId = args.runId === undefined ? undefined : limitedString(args.runId, "runId", 36);
        if (runId !== undefined && !compileRunIdPattern.test(runId)) invalid("Invalid runId.");
        if (name === "get_compile_status") {
          const logOffset = args.logOffset === undefined ? undefined : boundedInteger(args.logOffset, "logOffset", maxLogOffset, 1);
          const run = readCompileRun(db, targetId, mainFile, runId);
          if (runId !== undefined && !run) throw new McpToolError("COMPILE_RUN_NOT_FOUND", "This compile run is not available for the selected main document.");
          const pdf = availablePdf(config, targetId, mainFile);
          audit("ok");
          return { mainFile, latestRun: run ? { runId: run.id, status: run.status, createdAt: run.created_at,
            finishedAt: run.finished_at, ...boundedLog(run.log, logOffset) } : null, publishedPdfRunId: pdf?.version ?? null };
        }
        if (name === "download_pdf") {
          const pdf = findMcpPdf(config, db, targetId, mainFile, runId);
          audit("ok");
          return { mainFile, runId: pdf.version, filename: mcpPdfFilename(project, mainFile), contentType: "application/pdf", method: "GET",
            downloadPath: artifactDownloadPath(config, "pdf", targetId, mainFile, pdf.version) };
        }
        if (args.includeBbl !== undefined && typeof args.includeBbl !== "boolean") invalid("Invalid includeBbl.");
        const includeBbl = args.includeBbl === true;
        const offset = boundedInteger(args.offset, "offset", 16 * 1024 * 1024, 1) - 1;
        const limit = boundedInteger(args.limit, "limit", maxSubmissionPage, 100);
        const { published, manifest } = await loadSubmissionBuild(config, db, targetId, mainFile, runId);
        const current = preflight();
        requireMcpSubmissionPaths(manifest, includeBbl);
        const availableBblPaths = manifest.bbl.map(({ path }) => path).filter(visibleMcpPath);
        const total = manifest.sources.length + availableBblPaths.length;
        const end = offset + limit;
        audit("ok");
        return { mainFile, runId: published.runId, sources: manifest.sources.slice(offset, end),
          availableBblPaths: availableBblPaths.slice(Math.max(0, offset - manifest.sources.length), Math.max(0, end - manifest.sources.length)),
          totalSourceFiles: manifest.sources.length, nextOffset: end < total ? end + 1 : null,
          includeBbl, filename: submissionFilename(current.name), contentType: "application/zip", method: "GET",
          downloadPath: artifactDownloadPath(config, "submission", targetId, mainFile, published.runId, includeBbl) };
      }
      if (name === "list_files") {
        relative = relativePath(args.directory ?? "", "directory", true);
        const result = await this.listFiles(targetId, relative, args, preflight);
        audit("ok");
        return result;
      }
      relative = relativePath(args.path, "path");
      requireTextPath(relative);
      if (name === "read_file") {
        const result = await this.readFile(targetId, relative, args, preflight);
        audit("ok", String(result.version));
        return result;
      }
      const result = await this.writeFile(identity, targetId, name, relative, args, preflight);
      audit(result.replayed ? "replayed" : "ok", String(result.version));
      return result;
    } catch (error) {
      const mapped = mapError(error);
      // The raw request, text matches, and error messages never enter the audit log.
      audit(mapped.code);
      throw mapped;
    }
  }

  private async setMainDocument(projectId: string, mainFile: string, expected: string | undefined, userId: string,
    authorize: () => AccessibleProject): Promise<JsonObject> {
    const { config, db, collaboration, projectMutations, recordHistory } = this.context;
    if (collaboration.isMaintaining(projectId)) throw new McpToolError("PROJECT_BUSY", "The project is busy.");
    return projectMutations.runWrite(projectId, async () => {
      const current = authorize();
      if (expected !== undefined && expected !== current.main_file) {
        throw new McpToolError("PROJECT_SETTINGS_CONFLICT", "The main document changed. Read the project settings before retrying.");
      }
      await validateMainDocument(config, projectId, mainFile, true);
      authorize();
      if (mainFile === current.main_file) return { mainFile, changed: false };
      db.prepare("UPDATE projects SET main_file = ?, updated_at = ?, last_modified_by = ? WHERE id = ?")
        .run(mainFile, new Date().toISOString(), userId, projectId);
      collaboration.signalCompilerSettings(projectId);
      collaboration.signalComments(projectId);
      recordHistory(projectId, userId, "settings", []);
      return { mainFile, changed: true };
    }, { preflight: authorize });
  }

  private async listFiles(projectId: string, directory: string, args: JsonObject, preflight: () => void): Promise<JsonObject> {
    const { config, projectMutations } = this.context;
    const limit = boundedInteger(args.limit, "limit", 100, 50);
    let after = "";
    if (args.cursor !== undefined) {
      const cursor = limitedString(args.cursor, "cursor", 8192);
      try {
        const data = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
        if (!jsonObject(data) || data.projectId !== projectId || data.directory !== directory || typeof data.after !== "string" || !visibleName(data.after)) invalid("Invalid directory cursor.");
        after = data.after;
      } catch { invalid("Invalid directory cursor."); }
    }
    return projectMutations.runSnapshot(projectId, async () => {
      const absolute = directory ? resolveSourcePath(config, projectId, directory) : resolveSourceRoot(config, projectId);
      if (!fileStat(absolute).isDirectory()) throw new McpToolError("NOT_FOUND", "The source directory does not exist.");
      const names: string[] = [];
      let scanned = 0;
      for await (const entry of await fs.promises.opendir(absolute)) {
        if (++scanned > maxDirectoryEntries) throw new McpToolError("DIRECTORY_TOO_LARGE", "This directory has too many entries to list through MCP.");
        if (scanned % 128 === 0) preflight();
        if (entry.name > after && visibleName(entry.name) && (entry.isFile() || entry.isDirectory())) names.push(entry.name);
      }
      preflight();
      names.sort();
      const items = names.slice(0, limit).flatMap(name => {
        const stat = fs.lstatSync(path.join(absolute, name), { throwIfNoEntry: false });
        if (!stat || !(stat.isDirectory() || stat.isFile())) return [];
        const relative = directory ? directory + "/" + name : name;
        return [stat.isDirectory() ? { path: relative, type: "directory" }
          : { path: relative, type: "file", size: stat.size, kind: resourceFileKind(relative) }];
      });
      const nextCursor = names.length > limit ? Buffer.from(JSON.stringify({ projectId, directory, after: names[limit - 1] })).toString("base64url") : null;
      return { directory, items, nextCursor };
    }, { preflight });
  }

  private async readFile(projectId: string, relative: string, args: JsonObject, preflight: () => void): Promise<JsonObject> {
    const { config, collaboration, projectMutations } = this.context;
    const startLine = boundedInteger(args.startLine, "startLine", maxFileBytes + 1, 1);
    const endLine = boundedInteger(args.endLine, "endLine", maxFileBytes + 1, maxFileBytes + 1);
    const startColumn = boundedInteger(args.startColumn, "startColumn", maxFileBytes + 1, 1);
    if (endLine < startLine) invalid("endLine must not precede startLine.");
    const limit = Math.min(maxFileBytes, maxCollaborativeFileBytes(config));
    return projectMutations.runSnapshot(projectId, async () => {
      const stat = fileStat(resolveSourcePath(config, projectId, relative));
      if (!stat.isFile()) throw new McpToolError("NOT_FOUND", "The source file does not exist.");
      let content = collaboration.fileContent(projectId, relative);
      if (content === null) {
        if (stat.size > limit) throw new McpToolError("FILE_TOO_LARGE", "The file exceeds the MCP size limit.");
        const disk = await readProjectText(config, projectId, relative, limit);
        preflight();
        // A WebSocket may have opened a live room during the disk read.
        content = collaboration.fileContent(projectId, relative) ?? disk;
        if (content === null) throw new McpToolError("UNSUPPORTED_FILE", "The source file is not readable as bounded UTF-8 text.");
      }
      content = safeText(content, limit);
      return { path: relative, version: version(projectId, relative, content), encoding: "utf-8",
        maxReadBytes, ...takeLines(content, startLine, endLine, startColumn) };
    }, { preflight });
  }

  private async writeFile(identity: McpIdentity, projectId: string, name: "create_file" | "edit_file", relative: string, args: JsonObject, preflight: () => void): Promise<JsonObject> {
    const { config, db, collaboration, projectMutations } = this.context;
    const { tokenId, userId } = identity;
    const key = requireIdempotencyKey(args.idempotencyKey);
    const limit = Math.min(maxFileBytes, maxCollaborativeFileBytes(config));
    let expectedVersion: string | undefined;
    let content = "";
    let edits: Replacement[] = [];
    if (name === "create_file") {
      content = safeText(limitedString(args.content, "content", limit, true), limit);
    } else {
      expectedVersion = requireVersion(args.expectedVersion, "expectedVersion");
      if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > maxEdits) invalid("Invalid edits.");
      edits = args.edits.map(edit => {
        if (!jsonObject(edit) || Object.keys(edit).some(key => key !== "oldText" && key !== "newText")) invalid("Invalid replacement.");
        return { oldText: safeText(limitedString(edit.oldText, "oldText", limit), limit),
          newText: safeText(limitedString(edit.newText, "newText", limit, true), limit) };
      });
    }
    // Bound tokens kept their original request shape during migration, so
    // previously confirmed writes still replay. Account tokens have a target.
    const request = [name, relative, content, expectedVersion, edits];
    const requestDigest = digestToken(JSON.stringify(identity.boundProjectId === null ? [projectId, ...request] : request));
    return projectMutations.runSnapshot(projectId, async () => {
      preflight();
      const receipt = replayMcpWrite(db, tokenId, key, requestDigest);
      if (receipt) return receipt;
      const absolute = resolveSourcePath(config, projectId, relative);
      if (name === "edit_file") {
        if (!fileStat(absolute).isFile()) throw new McpToolError("NOT_FOUND", "The source file does not exist.");
        await collaboration.prepareSourceEditRoom(projectId);
        preflight();
        // Reconcile managed CLI updates before comparing the live revision.
        projectMutations.reconcileExternalSources(projectId, [relative]);
      }
      // Flush before taking the revision used for the compare-and-set. The
      // existing flush can also reconcile managed CLI changes synchronously.
      projectMutations.flushProject(projectId);
      preflight();
      projectMutations.drawioLocks.assertUnlocked(projectId, [relative]);
      let result: JsonObject;
      let apply: () => void;
      if (name === "create_file") {
        if (!fileStat(path.dirname(absolute)).isDirectory()) throw new McpToolError("NOT_FOUND", "Create the parent directory before calling create_file.");
        if (fs.lstatSync(absolute, { throwIfNoEntry: false })) throw new McpToolError("FILE_EXISTS", "The source path already exists.");
        result = { path: relative, version: version(projectId, relative, content), durable: true };
        apply = () => createProjectTextFile(this.context, projectId, userId, relative, content, false);
      } else {
        const source = collaboration.fileContent(projectId, relative);
        if (source === null) throw new McpToolError("UNSUPPORTED_FILE", "The source file is not available for collaborative editing.");
        const before = safeText(source, limit);
        if (version(projectId, relative, before) !== expectedVersion) throw new McpToolError("VERSION_CONFLICT", "The source changed. Read it again before editing.");
        const ranges = edits.map(({ oldText, newText }) => {
          const from = before.indexOf(oldText);
          if (from < 0) throw new McpToolError("NOT_FOUND", "A replacement's oldText was not found.");
          if (before.indexOf(oldText, from + 1) >= 0) throw new McpToolError("AMBIGUOUS_MATCH", "A replacement matches multiple occurrences. Include more context.");
          return { from, to: from + oldText.length, insert: newText, unchanged: oldText === newText };
        }).sort((a, b) => a.from - b.from);
        if (ranges.some((range, index) => index > 0 && range.from < ranges[index - 1].to)) {
          throw new McpToolError("OVERLAPPING_EDITS", "Replacements must not overlap.");
        }
        const changed = ranges.filter(range => !range.unchanged);
        let cursor = 0;
        const parts: string[] = [];
        for (const range of changed) {
          parts.push(before.slice(cursor, range.from), range.insert); cursor = range.to;
        }
        parts.push(before.slice(cursor));
        const after = safeText(parts.join(""), limit);
        result = { path: relative, version: version(projectId, relative, after), durable: true,
          ranges: changed.map(({ from, to, insert }) => ({ from, to, insertedLength: insert.length })) };
        apply = () => {
          if (changed.length) collaboration.applySourceEdits(projectId, [{ path: relative, before, edits: changed }], userId);
        };
      }
      // No await between the checks and application: a browser update or ACL
      // change cannot interleave with this operation.
      reserveMcpWrite(db, tokenId, key, requestDigest);
      try {
        apply();
        finishMcpWrite(db, tokenId, key, result);
      } catch (error) {
        // These business errors are raised before changing source. All other
        // failures leave the receipt pending so a retry cannot double-apply.
        if (error instanceof HttpError && ["FILE_EXISTS", "PATH_NOT_FOUND", "PATH_EXISTS", "PROJECT_BUSY", "SEARCH_SOURCE_CHANGED"].includes(error.code)) {
          db.prepare("DELETE FROM mcp_write_receipts WHERE token_id = ? AND key = ?").run(tokenId, key);
          throw error;
        }
        throw uncertainMcpWrite();
      }
      return result;
    }, { preflight });
  }
}

export function isMcpTool(name: unknown): name is ToolName {
  return typeof name === "string" && Object.hasOwn(tools, name);
}

function requireIdempotencyKey(value: unknown): string {
  const key = limitedString(value, "idempotencyKey", 128);
  if (!/^[A-Za-z0-9_-]+$/.test(key)) invalid("Invalid idempotencyKey.");
  return key;
}

function requireVersion(value: unknown, name: string): string {
  const hash = limitedString(value, name, 64);
  if (!/^[a-f0-9]{64}$/.test(hash)) invalid("Pass a version returned by read_file.");
  return hash;
}

export function mapError(error: unknown): McpToolError {
  if (error instanceof McpToolError) return error;
  if (error instanceof HttpError) {
    if (["INVALID_PATH", "RESERVED_PATH", "SYMLINK_FORBIDDEN"].includes(error.code)) {
      return new McpToolError("INVALID_PATH", "Use an allowed project-relative source path without symbolic links.");
    }
    if (error.code === "SEARCH_SOURCE_CHANGED") return new McpToolError("VERSION_CONFLICT", "The source changed. Read it again before editing.");
    if (error.statusCode < 500) return new McpToolError(error.code, error.message);
  }
  if (isMissingPathError(error)) return new McpToolError("NOT_FOUND", "The source path does not exist.");
  return new McpToolError("INTERNAL_ERROR", "TexLite could not complete the operation.");
}
