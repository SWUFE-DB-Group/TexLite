import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import { maxCollaborativeFileBytes } from "../collaboration.js";
import { hasDocumentClass } from "../zip.js";
import type { Config } from "../config.js";
import type { DatabaseConnection, UserRow } from "../db.js";
import { assertNoSourceSymlinks, listProjectFilesAsync, readProjectText, safeRelativePath, sourceRoot } from "../files.js";
import { findLatexSourceIncludes } from "../../shared/latexDependencies.js";
import { isStaticLatexInclude, latexPathLookup, resolveLatexInclude } from "../latexDocumentGraph.js";
import { apiError, httpError } from "../http.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import { accessibleProject } from "../projects.js";
import { TexcountExecutionError, TexcountService, TexcountUnavailableError } from "../texcount.js";

interface WordCountRouteContext {
  config: Config;
  db: DatabaseConnection;
  projectMutations: ProjectMutationCoordinator;
  texcount: TexcountService;
}

/** Register host TeXcount-backed full-document and editor-selection counts. */
export function registerWordCountRoutes(app: FastifyInstance, context: WordCountRouteContext): void {
  const { config, db, projectMutations, texcount } = context;

  // Each request runs two TeXcount passes. Reserve capacity before reading
  // source so queued callers cannot accumulate whole-project snapshots.
  let active = 0;
  app.post("/api/projects/:id/word-count", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = (request.body ?? {}) as {
      mode?: unknown;
      mainFile?: unknown;
      path?: unknown;
      source?: unknown;
    };
    const mode = body.mode;
    if (mode !== "full" && mode !== "selection") return apiError(reply, 400, "WORD_COUNT_SOURCE_INVALID");

    if (active >= 4) return apiError(reply, 429, "WORD_COUNT_BUSY");
    active++;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    if (reply.raw.destroyed) cancel();
    try {
      const { signal } = controller;
      signal.throwIfAborted();
      const input = mode === "selection" ? countSelection(config, body)
        : await countDocument(config, db, projectMutations, id, user, body.mainFile, signal);
      signal.throwIfAborted();
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
      const counts = await texcount.countSource(sourceRoot(config, id), input.source, signal);
      return { ...counts, mode, path: input.path, files: input.files ?? counts.files };
    } catch (error) {
      if (controller.signal.aborted) return reply;
      if (error instanceof TexcountUnavailableError) return apiError(reply, 503, "WORD_COUNT_UNAVAILABLE");
      if (error instanceof TexcountExecutionError) return apiError(reply, 422, "WORD_COUNT_FAILED");
      throw error;
    } finally {
      reply.raw.off("close", cancel);
      active--;
    }
  });
}

function countSelection(
  config: Config,
  body: { path?: unknown; source?: unknown }
) {
  if (typeof body.path !== "string" || typeof body.source !== "string") {
    throw httpError(400, "WORD_COUNT_SOURCE_INVALID");
  }
  let filePath: string;
  try { filePath = safeRelativePath(body.path); }
  catch { throw httpError(400, "WORD_COUNT_SOURCE_INVALID"); }
  // TeXcount's stdin parser is intended for TeX-like source. Keep BibTeX and
  // binary resources out of this endpoint while allowing .sty/.cls snippets.
  if (!/\.(?:tex|sty|cls)$/i.test(filePath) || !body.source.trim()) {
    throw httpError(400, "WORD_COUNT_SOURCE_INVALID");
  }
  if (Buffer.byteLength(body.source, "utf8") > maxCollaborativeFileBytes(config)) {
    throw httpError(413, "WORD_COUNT_SOURCE_TOO_LARGE");
  }
  return { path: filePath, source: body.source, files: null };
}

async function countDocument(
  config: Config,
  db: DatabaseConnection,
  projectMutations: ProjectMutationCoordinator,
  projectId: string,
  user: UserRow,
  requestedMainFile: unknown,
  signal: AbortSignal
) {
  const initialProject = accessibleProject(db, projectId, user);
  if (!initialProject) throw httpError(404, "PROJECT_NOT_FOUND");
  // Validate the class from the bounded read below. The synchronous compiler
  // root check would read an entire oversized upload before the size check.
  const selectMain = (fallback: string) => {
    try { return safeRelativePath(typeof requestedMainFile === "string" && requestedMainFile ? requestedMainFile : fallback); }
    catch { throw httpError(400, "MAIN_DOCUMENT_INVALID"); }
  };
  const mainFile = selectMain(initialProject.main_file);
  if (!/\.tex$/i.test(mainFile)) throw httpError(400, "MAIN_DOCUMENT_INVALID");
  return await projectMutations.runConsistentRead(projectId, async () => {
    assertNoSourceSymlinks(config, projectId);
    const files = await listProjectFilesAsync(config, projectId);
    const available = new Map(files.filter(file => file.type === "file").map(file => [file.path, file.size]));
    const lookup = latexPathLookup(available);
    const root = lookup(mainFile);
    if (!root) throw httpError(400, "MAIN_DOCUMENT_INVALID");
    const seen = new Set<string>();
    const parts: string[] = [];
    const limit = maxCollaborativeFileBytes(config);
    let remaining = 32 * 1024 * 1024;
    // Expand at the directive, since TeXcount ignores text appended after
    // \end{document}. Only names from the project listing can be opened.
    const expand = async (file: string, base: string): Promise<void> => {
      signal.throwIfAborted();
      if (seen.has(file)) return;
      seen.add(file);
      const budget = Math.min(limit, remaining);
      if ((available.get(file) ?? 0) > budget || seen.size > 2000) throw httpError(413, "WORD_COUNT_SOURCE_TOO_LARGE");
      const source = await readProjectText(config, projectId, file, budget);
      if (source === null) throw httpError(400, "WORD_COUNT_SOURCE_INVALID");
      if (file === root && !hasDocumentClass(source)
        && files.some(entry => entry.type === "file" && entry.path !== root && /\.tex$/i.test(entry.path))) {
        throw httpError(400, "MAIN_DOCUMENT_INVALID");
      }
      remaining -= Buffer.byteLength(source);
      let cursor = 0;
      for (const include of findLatexSourceIncludes(source)) {
        if (include.commandFrom < cursor || !isStaticLatexInclude(include)) continue;
        const target = resolveLatexInclude(include, base, lookup);
        if (!target) continue;
        parts.push(source.slice(cursor, include.commandFrom), "\n");
        await expand(target.path, target.importBase);
        cursor = include.commandTo;
        parts.push("\n");
      }
      parts.push(source.slice(cursor));
    };
    await expand(root, "");
    return { path: mainFile, source: parts.join(""), files: seen.size };
  }, {
    preflight: () => {
      signal.throwIfAborted();
      const current = accessibleProject(db, projectId, user);
      if (!current) throw httpError(404, "PROJECT_NOT_FOUND");
      if (selectMain(current.main_file) !== mainFile) throw httpError(400, "MAIN_DOCUMENT_INVALID");
    }
  });
}
