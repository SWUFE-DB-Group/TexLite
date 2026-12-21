import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { performance } from "node:perf_hooks";
import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth.js";
import { reanchorFileComments } from "../anchors.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes, type CollaborationService } from "../collaboration.js";
import { compileMainFile } from "../compileArtifacts.js";
import type { Config } from "../config.js";
import type { DatabaseConnection } from "../db.js";
import {
  assertNoSourceSymlinks,
  listProjectFilesAsync,
  outputRoot,
  removeProjectSourcePath,
  renameProjectPath,
  resolveProjectMoveDestination,
  resolveSourcePath,
  safePathSegment,
  safeRelativePath,
  sourceRoot
} from "../files.js";
import type { HistoryReason } from "../history.js";
import { apiError, contentDisposition, HttpError, httpError } from "../http.js";
import type { LatexCompletionService } from "../latexCompletion.js";
import type { MetricRegistry } from "../metrics.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import type { ProjectOutlineService } from "../projectOutline.js";
import { saveProjectText } from "../projectTextSave.js";
import { moveEditHistoryPaths } from "../editHistory.js";
import { accessibleProject, canEdit } from "../projects.js";
import { mainDocumentCandidates } from "../latexRoot.js";
import { inspectPdfFonts } from "../pdfFonts.js";
import { DRAWIO_LOCK_HEADER } from "../../shared/drawio.js";
import { isTextContent } from "../../shared/fileTypes.js";
import {
  commentsForFile,
  escapeGlobPattern,
  movedProjectPath,
  now,
  requireEditableProject,
  touchProject
} from "./projectShared.js";

interface ProjectFileRouteContext {
  movePendingEdits: (id: string, source: string, destination: string) => void;
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  latexCompletions: LatexCompletionService;
  projectOutlines: ProjectOutlineService;
  metrics: MetricRegistry;
  recordHistory: (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[]) => unknown;
}

/** Register project file-tree, editor content, and upload routes. */
export function registerProjectFileRoutes(app: FastifyInstance, context: ProjectFileRouteContext): void {
  const { config, db, collaboration, projectMutations, latexCompletions, projectOutlines, metrics, recordHistory } = context;

  app.get("/api/projects/:id/files", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    // Directory walks can be slow on external/project-mounted storage. Keep
    // this request off the event loop and unblocked by Yjs room initialization
    // so the file tree and retained-PDF stream can be served concurrently, but
    // still serialize it with source-tree mutations and collaborative flushes.
    return await projectMutations.runFilesystemRead(id, async () => ({
      files: await listProjectFilesAsync(config, id)
    }), {
      preflight: () => {
        if (!accessibleProject(db, id, user)) {
          throw httpError(404, "PROJECT_NOT_FOUND");
        }
      }
    });
  });

  app.get("/api/projects/:id/main-files", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    return await projectMutations.runFilesystemRead(id, async () => {
      const files = await listProjectFilesAsync(config, id);
      return await mainDocumentCandidates(config, id, files);
    }, {
      preflight: () => {
        if (!accessibleProject(db, id, user)) {
          throw httpError(404, "PROJECT_NOT_FOUND");
        }
      }
    });
  });

  app.get("/api/projects/:id/outline", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { mainFile?: string };
    const mainFile = compileMainFile(config, id, project.main_file, query.mainFile);
    if (!mainFile) return apiError(reply, 400, "MAIN_DOCUMENT_INVALID");
    const startedAt = performance.now();
    try {
      return await projectMutations.runConsistentRead(id, async () => ({
        outline: await projectOutlines.build(id, mainFile), mainFile
      }), {
        preflight: () => {
          const current = accessibleProject(db, id, user);
          if (!current) throw httpError(404, "PROJECT_NOT_FOUND");
          const selected = compileMainFile(config, id, current.main_file, query.mainFile);
          if (!selected || selected !== mainFile) throw httpError(400, "MAIN_DOCUMENT_INVALID");
        }
      });
    }
    finally { metrics.record("outline.build", performance.now() - startedAt); }
  });

  app.get("/api/projects/:id/completions", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { mainFile?: unknown };
    const mainFile = compileMainFile(config, id, project.main_file, query.mainFile);
    if (!mainFile) return apiError(reply, 400, "MAIN_DOCUMENT_INVALID");
    const startedAt = performance.now();
    try {
      return await projectMutations.runConsistentRead(id, async () => ({ index: await latexCompletions.build(id, mainFile) }), {
        preflight: () => {
          const current = accessibleProject(db, id, user);
          if (!current) throw httpError(404, "PROJECT_NOT_FOUND");
          const selected = compileMainFile(config, id, current.main_file, query.mainFile);
          if (!selected || selected !== mainFile) throw httpError(400, "MAIN_DOCUMENT_INVALID");
        }
      });
    }
    finally { metrics.record("completions.build", performance.now() - startedAt); }
  });

  app.post("/api/projects/:id/folders", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown };
    const folderPath = safeRelativePath(typeof body.path === "string" ? body.path : "");
    return await projectMutations.runWrite(id, () => {
      const absolute = resolveSourcePath(config, id, folderPath);
      if (fs.existsSync(absolute)) return apiError(reply, 409, "PATH_EXISTS", { path: folderPath });
      projectMutations.drawioLocks.assertUnlocked(id, [folderPath]);
      try {
        fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
      } catch (error) {
        if (["EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          return apiError(reply, 409, "PATH_EXISTS", { path: folderPath });
        }
        throw error;
      }
      touchProject(db, id, user.id);
      // Empty folders have no file entry to trigger a refresh on their own.
      // Publish a source-tree event so other open sessions see the folder
      // immediately instead of waiting for a later file operation.
      collaboration.invalidateSourceTree(id, folderPath);
      return reply.code(201).send({ ok: true, path: folderPath });
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.patch("/api/projects/:id/path", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { source?: unknown; destinationDirectory?: unknown; destinationName?: unknown };
    const source = safeRelativePath(typeof body.source === "string" ? body.source : "");
    const destinationDirectory = body.destinationDirectory === "" ? ""
      : safeRelativePath(typeof body.destinationDirectory === "string" ? body.destinationDirectory : "");
    const destinationName = body.destinationName === undefined
      ? path.posix.basename(source)
      : safePathSegment(typeof body.destinationName === "string" ? body.destinationName : "");
    const destination = destinationDirectory ? `${destinationDirectory}/${destinationName}` : destinationName;

    const sourceAbsolute = resolveSourcePath(config, id, source);
    if (!fs.existsSync(sourceAbsolute)) return apiError(reply, 404, "PATH_NOT_FOUND", { path: source });
    if (destination === source) return { ok: true, path: source };
    // Moving the configured root to (for example) main.tex.bak used to
    // silently store that non-TeX path as main_file. The next compilation
    // then failed long after the rename had appeared to succeed. Keep the
    // current root a TeX file; users can first select another root document
    // in project settings when they genuinely want to retire this one.
    if (source === project.main_file && !/\.tex$/i.test(destination)) {
      return apiError(reply, 400, "MAIN_DOCUMENT_INVALID");
    }
    const initialSourceStat = fs.statSync(sourceAbsolute);
    if (initialSourceStat.isDirectory() && (destinationDirectory === source || destinationDirectory.startsWith(`${source}/`))) {
      return apiError(reply, 400, "MOVE_INTO_SELF", { path: source });
    }
    const destinationRoot = destinationDirectory
      ? resolveSourcePath(config, id, destinationDirectory)
      : sourceRoot(config, id);
    if (!fs.existsSync(destinationRoot) || !fs.statSync(destinationRoot).isDirectory()) {
      return apiError(reply, 404, "DIRECTORY_NOT_FOUND", { path: destinationDirectory });
    }
    const destinationAbsolute = resolveProjectMoveDestination(config, id, source, destination);
    let currentProject = project;
    const validateMove = (): void => {
      currentProject = requireEditableProject(db, id, user);
      projectMutations.drawioLocks.assertUnlocked(id, [source, destination]);
      assertNoSourceSymlinks(config, id);
      if (source === currentProject.main_file && !/\.tex$/i.test(destination)) {
        throw httpError(400, "MAIN_DOCUMENT_INVALID");
      }
      if (!fs.existsSync(sourceAbsolute)) {
        throw httpError(404, "PATH_NOT_FOUND", { path: source });
      }
      const sourceStat = fs.statSync(sourceAbsolute);
      if (sourceStat.isDirectory() && (destinationDirectory === source || destinationDirectory.startsWith(`${source}/`))) {
        throw httpError(400, "MOVE_INTO_SELF", { path: source });
      }
      if (!fs.existsSync(destinationRoot) || !fs.statSync(destinationRoot).isDirectory()) {
        throw httpError(404, "DIRECTORY_NOT_FOUND", { path: destinationDirectory });
      }
      resolveProjectMoveDestination(config, id, source, destination);
    };

    // Moving/renaming is collaboration-aware: movePath() remaps the live Yjs
    // texts and publishes a files event.  It therefore needs the ordinary
    // durable write lock, not maintenance mode.  Maintenance resets the Yjs
    // epoch and makes every connected browser reload after an otherwise safe
    // drag-and-drop move.
    return await projectMutations.runWrite(id, async () => {
      // Once a file leaves collaboration, disk becomes its only copy. Recover
      // any crash draft while the original path and comment anchors still exist.
      if (collaboration.needsMoveRecovery(id, source, destination) && fs.statSync(sourceAbsolute).isFile()) {
        await collaboration.prepareSourceEditRoom(id);
        validateMove();
        projectMutations.flushProject(id);
      }
      let hasCommentUpdates = false;
      let publishMove: () => void;
      let renamed = false;
      db.exec("BEGIN IMMEDIATE");
      try {
        renameProjectPath(sourceAbsolute, destinationAbsolute);
        renamed = true;
        const mainFile = movedProjectPath(currentProject.main_file, source, destination)!;
        const latexmkrc = movedProjectPath(currentProject.latexmkrc, source, destination);
        const changedAt = now();
        db.prepare(`UPDATE projects SET main_file = ?, latexmkrc = ?, updated_at = ?, last_modified_by = ? WHERE id = ?`)
          .run(mainFile, latexmkrc, changedAt, user.id, id);
        const comments = db.prepare("SELECT id, file_path FROM comments WHERE project_id = ?").all(id) as Array<{ id: string; file_path: string }>;
        const updateComment = db.prepare("UPDATE comments SET file_path = ?, updated_at = ? WHERE id = ?");
        for (const comment of comments) {
          const nextPath = movedProjectPath(comment.file_path, source, destination);
          if (nextPath !== comment.file_path) {
            updateComment.run(nextPath, changedAt, comment.id);
            hasCommentUpdates = true;
          }
        }
        moveEditHistoryPaths(db, id, (filePath) => movedProjectPath(filePath, source, destination)!, destination);
        publishMove = collaboration.prepareMovePath(id, source, destination, user.id);
        db.exec("COMMIT");
      } catch (error) {
        // SQLITE_FULL and some I/O errors can already have rolled back the transaction.
        if (db.inTransaction) db.exec("ROLLBACK");
        if (renamed) renameProjectPath(destinationAbsolute, sourceAbsolute);
        throw error;
      }
      context.movePendingEdits(id, source, destination);
      publishMove();
      if (hasCommentUpdates) collaboration.signalComments(id);
      recordHistory(id, user.id, "file", [source, destination]);
      return { ok: true, path: destination };
    }, { preflight: validateMove });
  });

  app.get("/api/projects/:id/file/fonts", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { path?: unknown };
    const filePath = safeRelativePath(typeof query.path === "string" ? query.path : "");
    if (!/\.pdf$/i.test(filePath)) return apiError(reply, 400, "REQUEST_INVALID");
    const controller = new AbortController();
    const cancel = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", cancel);
    reply.header("Cache-Control", "private, no-store");
    let temporaryDirectory: string | undefined;
    try {
      const temporaryRoot = path.join(config.dataDir, "tmp");
      await fs.promises.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
      temporaryDirectory = await fs.promises.mkdtemp(path.join(temporaryRoot, "pdf-fonts-"));
      const snapshot = path.join(temporaryDirectory, "document.pdf");
      // Inspect stable bytes without holding the source-tree queue while a
      // host process runs. Moving/replacing the original cannot change this copy.
      await projectMutations.runFilesystemRead(id, async () => {
        const absolute = resolveSourcePath(config, id, filePath);
        const stat = await fs.promises.stat(absolute).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        });
        if (!stat?.isFile()) throw httpError(404, "FILE_NOT_FOUND", { path: filePath });
        await fs.promises.copyFile(absolute, snapshot);
      }, { preflight: () => {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
      } });
      const result = await inspectPdfFonts(snapshot, controller.signal);
      if (controller.signal.aborted) return;
      if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
      return { path: filePath, ...result };
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
      if (error instanceof HttpError) return apiError(reply, error.statusCode, error.code, error.details);
      throw error;
    } finally {
      reply.raw.removeListener("close", cancel);
      if (temporaryDirectory) await fs.promises.rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  app.get("/api/projects/:id/file/raw", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const query = request.query as { path?: string; download?: string };
    const filePath = safeRelativePath(query.path ?? "");
    const temporaryDirectory = path.join(config.dataDir, "tmp");
    const temporaryFile = path.join(temporaryDirectory, `file-${id}-${randomUUID()}`);
    try {
      await fs.promises.mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
      await projectMutations.runConsistentRead(id, async () => {
        const absolute = resolveSourcePath(config, id, filePath);
        if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
          throw httpError(404, "FILE_NOT_FOUND", { path: filePath });
        }
        await fs.promises.copyFile(absolute, temporaryFile);
      }, { preflight: () => {
        if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
      } });
    } catch (error) {
      await fs.promises.rm(temporaryFile, { force: true }).catch(() => undefined);
      throw error;
    }
    const extension = path.extname(filePath).toLocaleLowerCase();
    const contentTypes: Record<string, string> = {
      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
      ".svg": "image/svg+xml", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif", ".tif": "image/tiff", ".tiff": "image/tiff",
      ".pdf": "application/pdf"
    };
    const contentType = contentTypes[extension] ?? "application/octet-stream";
    const downloading = query.download === "1";
    reply.header("Content-Type", contentType);
    reply.header("X-Content-Type-Options", "nosniff");
    // Uploaded SVGs and raw files must never execute as active same-origin
    // documents when opened directly; keep PDFs unsandboxed for iframe viewing.
    if (contentType !== "application/pdf") {
      reply.header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    }
    reply.header("Content-Disposition", contentDisposition(path.basename(filePath), downloading ? "attachment" : "inline"));
    reply.header("Cache-Control", "private, no-cache");
    reply.header("Content-Length", fs.statSync(temporaryFile).size);
    const stream = fs.createReadStream(temporaryFile);
    const cleanup = () => { void fs.promises.rm(temporaryFile, { force: true }).catch(() => undefined); };
    stream.once("close", cleanup);
    stream.once("error", cleanup);
    return reply.send(stream);
  });

  app.get("/api/projects/:id/file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const { path: filePath, validate } = request.query as { path?: string; validate?: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const relative = safeRelativePath(filePath ?? "");
    return await projectMutations.runConsistentRead(id, () => {
      const absolute = resolveSourcePath(config, id, relative);
      if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return apiError(reply, 404, "FILE_NOT_FOUND", { path: relative });
      if (!isCollaborativeTextFile(relative)) return apiError(reply, 400, "FILE_CONTENT_INVALID");
      if (fs.statSync(absolute).size > maxCollaborativeFileBytes(config)) {
        return apiError(reply, 413, "FILE_TOO_LARGE", { path: relative });
      }
      const bytes = fs.readFileSync(absolute);
      if (!isTextContent(bytes)) return apiError(reply, 400, "FILE_CONTENT_INVALID");
      // Opening a file can validate it without downloading a second copy of
      // source that the editor already receives through Yjs.
      return validate === "1" ? { path: relative } : { path: relative, content: bytes.toString("utf8") };
    }, { preflight: () => {
      if (!accessibleProject(db, id, user)) throw httpError(404, "PROJECT_NOT_FOUND");
    } });
  });

  // Creating a file is intentionally separate from updating one.  The editor
  // uses PUT for autosaves, but a user action such as "New file" must never
  // silently replace an existing file.
  app.post("/api/projects/:id/file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown; content?: unknown };
    const filePath = safeRelativePath(typeof body.path === "string" ? body.path : "");
    if (typeof body.content !== "string") return apiError(reply, 400, "FILE_CONTENT_INVALID");
    const content = body.content;
    if (!isTextContent(Buffer.from(content, "utf8"))) return apiError(reply, 400, "FILE_CONTENT_INVALID");
    const byteLength = Buffer.byteLength(content, "utf8");
    const limit = isCollaborativeTextFile(filePath) ? maxCollaborativeFileBytes(config) : config.maxUploadBytes;
    if (byteLength > limit) {
      return apiError(reply, 413, "FILE_TOO_LARGE", { path: filePath, size: Math.floor(limit / 1024 / 1024) });
    }
    return await projectMutations.runWrite(id, () => {
      const absolute = resolveSourcePath(config, id, filePath);
      projectMutations.drawioLocks.assertUnlocked(id, [filePath]);
      try {
        fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
      } catch (error) {
        if (["EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          return apiError(reply, 409, "PATH_EXISTS", { path: filePath });
        }
        throw error;
      }
      try {
        fs.writeFileSync(absolute, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return apiError(reply, 409, "FILE_EXISTS", { path: filePath });
        }
        throw error;
      }
      touchProject(db, id, user.id);
      if (isCollaborativeTextFile(filePath)) collaboration.updateFile(id, filePath, content, user.id);
      else collaboration.invalidateSourceTree(id, filePath);
      recordHistory(id, user.id, "file", [filePath]);
      return reply.code(201).send({ ok: true, path: filePath, comments: commentsForFile(db, config, id, filePath) });
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  // Duplicate a file next to itself. The server chooses the name under the
  // write lock, so two quick copies cannot race for the same "(copy)" name.
  app.post("/api/projects/:id/file/copy", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown };
    const source = safeRelativePath(typeof body.path === "string" ? body.path : "");
    return await projectMutations.runWrite(id, () => {
      assertNoSourceSymlinks(config, id);
      // runWrite() has flushed live Yjs edits, so the copy has the text
      // collaborators currently see rather than an older file on disk.
      const sourceAbsolute = resolveSourcePath(config, id, source);
      if (!fs.existsSync(sourceAbsolute) || !fs.statSync(sourceAbsolute).isFile()) {
        return apiError(reply, 404, "FILE_NOT_FOUND", { path: source });
      }
      const destination = copiedFilePath(source, (candidate) => fs.existsSync(resolveSourcePath(config, id, candidate)));
      const destinationAbsolute = resolveSourcePath(config, id, destination);
      fs.copyFileSync(sourceAbsolute, destinationAbsolute, fs.constants.COPYFILE_EXCL);
      touchProject(db, id, user.id);
      const bytes = isCollaborativeTextFile(destination) && fs.statSync(destinationAbsolute).size <= maxCollaborativeFileBytes(config)
        ? fs.readFileSync(destinationAbsolute) : null;
      if (bytes !== null && isTextContent(bytes)) collaboration.updateFile(id, destination, bytes.toString("utf8"), user.id);
      else collaboration.invalidateSourceTree(id, destination);
      recordHistory(id, user.id, "file", [destination]);
      return reply.code(201).send({ ok: true, path: destination });
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.put("/api/projects/:id/file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const body = request.body as { path?: unknown; content?: unknown };
    const filePath = safeRelativePath(typeof body.path === "string" ? body.path : "");
    if (typeof body.content !== "string") return apiError(reply, 400, "FILE_CONTENT_INVALID");
    const content = body.content;
    if (!isTextContent(Buffer.from(content, "utf8"))) return apiError(reply, 400, "FILE_CONTENT_INVALID");
    const byteLength = Buffer.byteLength(content, "utf8");
    const limit = isCollaborativeTextFile(filePath) ? maxCollaborativeFileBytes(config) : config.maxUploadBytes;
    if (byteLength > limit) {
      return apiError(reply, 413, "FILE_TOO_LARGE", { path: filePath, size: Math.floor(limit / 1024 / 1024) });
    }
    return await projectMutations.runWrite(id, () => {
      const absolute = resolveSourcePath(config, id, filePath);
      if (!isCollaborativeTextFile(filePath)) return apiError(reply, 400, "FILE_CONTENT_INVALID");
      let previous: fs.Stats | undefined;
      try {
        previous = fs.statSync(absolute, { throwIfNoEntry: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return apiError(reply, 409, "PATH_EXISTS", { path: filePath });
        throw error;
      }
      if (previous && !previous.isFile()) return apiError(reply, 409, "PATH_EXISTS", { path: filePath });
      if (previous && previous.size > maxCollaborativeFileBytes(config)) {
        return apiError(reply, 413, "FILE_TOO_LARGE", { path: filePath });
      }
      try {
        fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
      } catch (error) {
        if (["EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          return apiError(reply, 409, "PATH_EXISTS", { path: filePath });
        }
        throw error;
      }
      const previousBytes = previous ? fs.readFileSync(absolute) : Buffer.alloc(0);
      if (!isTextContent(previousBytes)) return apiError(reply, 400, "FILE_CONTENT_INVALID");
      const previousContent = previousBytes.toString("utf8");
      saveProjectText(db, outputRoot(config, id), absolute, Buffer.from(content, "utf8"), previous, () => {
        reanchorFileComments(db, id, filePath, previousContent, content);
        touchProject(db, id, user.id);
      }, (err, directory) => app.log.warn({ err, directory }, "Could not clean up source save staging"));
      collaboration.updateFile(id, filePath, content, user.id);
      if (previousContent !== content) collaboration.signalComments(id);
      recordHistory(id, user.id, "file", [filePath]);
      return { ok: true, comments: commentsForFile(db, config, id, filePath) };
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.delete("/api/projects/:id/file", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const { path: filePath } = request.query as { path?: string };
    const relative = safeRelativePath(filePath ?? "");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    return await projectMutations.runWrite(id, () => {
      const currentProject = requireEditableProject(db, id, user);
      const releaseDrawio = projectMutations.drawioLocks.prepareDelete(id, relative, user.id, request.headers[DRAWIO_LOCK_HEADER]);
      if (relative === currentProject.main_file || currentProject.main_file.startsWith(`${relative}/`)) {
        return apiError(reply, 400, "MAIN_FILE_DELETE_FORBIDDEN", { path: relative });
      }
      const absolute = resolveSourcePath(config, id, relative, { allowFinalSymlink: true });
      try { fs.lstatSync(absolute); }
      catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          return apiError(reply, 404, "PATH_NOT_FOUND", { path: relative });
        }
        throw error;
      }
      removeProjectSourcePath(config, absolute);
      releaseDrawio();
      if (currentProject.latexmkrc === relative || currentProject.latexmkrc?.startsWith(`${relative}/`)) {
        db.prepare("UPDATE projects SET latexmkrc = NULL WHERE id = ?").run(id);
      }
      const deleteResult = db.prepare("DELETE FROM comments WHERE project_id = ? AND (file_path = ? OR file_path GLOB ?)").run(id, relative, `${escapeGlobPattern(relative)}/*`);
      touchProject(db, id, user.id);
      collaboration.removePath(id, relative);
      if (deleteResult.changes > 0) collaboration.signalComments(id);
      recordHistory(id, user.id, "file", [relative]);
      return { ok: true };
    }, { preflight: () => { requireEditableProject(db, id, user); } });
  });

  app.post("/api/projects/:id/upload", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || !canEdit(project)) return apiError(reply, 403, "PROJECT_EDIT_FORBIDDEN");
    const part = await request.file();
    if (!part) return apiError(reply, 400, "UPLOAD_EMPTY");
    const { directory, overwrite } = request.query as { directory?: string; overwrite?: string };
    const relative = safeRelativePath(directory ? `${safeRelativePath(directory)}/${part.filename}` : part.filename);
    // Uploads may be larger than editable text (for example datasets). They
    // remain downloadable without hydrating them into the collaboration room.
    const uploadLimit = config.maxUploadBytes;
    const tmpDir = path.join(config.dataDir, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(tmpDir, `upload-${randomUUID()}.tmp`);
    let byteLength = 0;
    try {
      const output = fs.createWriteStream(tmpPath, { mode: 0o600 });
      await pipeline(part.file, output);
      byteLength = output.bytesWritten;
      // Multipart can end the stream normally after discarding excess bytes.
      if (part.file.truncated || byteLength > uploadLimit) throw new Error("FILE_TOO_LARGE");
    } catch (error) {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      if (error instanceof Error && error.message === "FILE_TOO_LARGE") {
        return apiError(reply, 413, "FILE_TOO_LARGE", { path: relative, size: Math.floor(uploadLimit / 1024 / 1024) });
      }
      throw error;
    }
    try {
      return await projectMutations.runWrite(id, () => {
        projectMutations.drawioLocks.assertUnlocked(id, [relative]);
        const absolute = resolveSourcePath(config, id, relative);
        try {
          fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
        } catch (error) {
          if (["EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            return apiError(reply, 409, "PATH_EXISTS", { path: relative });
          }
          throw error;
        }
        const replacing = overwrite === "1";
        const existed = fs.existsSync(absolute);
        if (existed && fs.statSync(absolute).isDirectory()) {
          return apiError(reply, 409, "PATH_EXISTS", { path: relative });
        }
        if (!replacing && existed) {
          return apiError(reply, 409, "FILE_EXISTS", { path: relative });
        }
        const uploadedBytes = isCollaborativeTextFile(relative) && byteLength <= maxCollaborativeFileBytes(config)
          ? fs.readFileSync(tmpPath) : null;
        const collaborativeText = uploadedBytes !== null && isTextContent(uploadedBytes);
        let previousContent: string | null = null;
        if (replacing && collaborativeText && existed) {
          // runWrite() has flushed any live Yjs edits before entering this
          // callback. Prefer the room's text so comment anchors are based on
          // exactly what collaborators last saved, then fall back to disk for
          // projects without an active collaboration room.
          previousContent = collaboration.fileContent(id, relative);
          if (previousContent === null && fs.statSync(absolute).size <= maxCollaborativeFileBytes(config)) {
            const previousBytes = fs.readFileSync(absolute);
            if (isTextContent(previousBytes)) previousContent = previousBytes.toString("utf8");
          }
        }
        try {
          renameProjectPath(tmpPath, absolute);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          // A separately mounted project needs a same-directory staged copy.
          // Never copy directly over the live file, especially on a sharing violation.
          const staged = path.join(path.dirname(absolute), `.texlite-upload-${randomUUID()}.tmp`);
          try {
            fs.copyFileSync(tmpPath, staged, fs.constants.COPYFILE_EXCL);
            renameProjectPath(staged, absolute);
          } finally { fs.rmSync(staged, { force: true }); }
        }
        touchProject(db, id, user.id);
        if (collaborativeText) {
          const content = uploadedBytes!.toString("utf8");
          if (previousContent !== null && previousContent !== content) {
            reanchorFileComments(db, id, relative, previousContent, content);
            collaboration.signalComments(id);
          }
          collaboration.updateFile(id, relative, content, user.id);
        } else {
          if (existed && isCollaborativeTextFile(relative)) collaboration.removePath(id, relative);
          collaboration.invalidateSourceTree(id, relative);
        }
        recordHistory(id, user.id, "file", [relative]);
        return reply.code(201).send({ ok: true, path: relative });
      }, { preflight: () => { requireEditableProject(db, id, user); } });
    } finally {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
  });
}

/**
 * Name a copy beside its source: `main.tex` becomes `main (copy).tex`, then
 * `main (copy 2).tex`. A leading dot is part of the name, not an extension.
 */
export function copiedFilePath(source: string, exists: (candidate: string) => boolean): string {
  const slash = source.lastIndexOf("/");
  const directory = slash < 0 ? "" : source.slice(0, slash + 1);
  const name = source.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let attempt = 1; ; attempt += 1) {
    const candidate = `${directory}${stem} (copy${attempt === 1 ? "" : ` ${attempt}`})${extension}`;
    if (!exists(candidate)) return candidate;
  }
}
