import fs from "node:fs";
import path from "node:path";
import { isTextContent } from "../shared/fileTypes.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes, type CollaborationService } from "./collaboration.js";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { resolveSourcePath } from "./files.js";
import type { HistoryReason } from "./history.js";
import { httpError } from "./http.js";
import type { ProjectMutationCoordinator } from "./projectMutations.js";
import { touchProject } from "./routes/projectShared.js";

export interface ProjectFileCreationContext {
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  recordHistory: (id: string, userId: string, reason: HistoryReason, paths: readonly string[]) => unknown;
}

export function validateNewProjectText(config: Config, filePath: string, content: string): void {
  if (!isTextContent(Buffer.from(content))) throw httpError(400, "FILE_CONTENT_INVALID");
  const limit = isCollaborativeTextFile(filePath) ? maxCollaborativeFileBytes(config) : config.maxUploadBytes;
  if (Buffer.byteLength(content) > limit) throw httpError(413, "FILE_TOO_LARGE", { path: filePath, size: Math.floor(limit / 1024 / 1024) });
}

/** Call under the write queue with authenticated, size-checked UTF-8 text. */
export function createProjectTextFile(
  context: ProjectFileCreationContext, id: string, userId: string, filePath: string, content: string, createParents = true
): void {
  const { config, db, collaboration, projectMutations, recordHistory } = context;
  const collaborative = isCollaborativeTextFile(filePath);
  const absolute = resolveSourcePath(config, id, filePath);
  projectMutations.drawioLocks.assertUnlocked(id, [filePath]);
  if (createParents) {
    try { fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 }); }
    catch (error) {
      if (["EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw httpError(409, "PATH_EXISTS", { path: filePath });
      throw error;
    }
  }
  try { fs.writeFileSync(absolute, content, { encoding: "utf8", mode: 0o600, flag: "wx" }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw httpError(409, "FILE_EXISTS", { path: filePath });
    if (code === "ENOTDIR" || code === "ENOENT") throw httpError(404, "PATH_NOT_FOUND", { path: filePath });
    throw error;
  }
  touchProject(db, id, userId);
  if (collaborative) collaboration.updateFile(id, filePath, content, userId);
  else collaboration.invalidateSourceTree(id, filePath);
  recordHistory(id, userId, "file", [filePath]);
}
