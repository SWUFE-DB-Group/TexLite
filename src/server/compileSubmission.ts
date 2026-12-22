import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeSelectedArchive } from "./archive.js";
import { isSuccessfulCompile } from "./compileArtifacts.js";
import { publishedCompileArtifacts } from "./compiler.js";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { isMissingPathError } from "./files.js";
import { httpError } from "./http.js";
import { readSubmissionManifest, submissionArchiveEntries } from "./submissionPackage.js";

export const submissionUnavailable = () => httpError(409, "SUBMISSION_PACKAGE_UNAVAILABLE");

export async function loadSubmissionBuild(config: Config, db: DatabaseConnection, projectId: string, mainFile: string, runId?: string) {
  const published = publishedCompileArtifacts(config, projectId, mainFile);
  if (!published || (runId !== undefined && published.runId !== runId)
    || !isSuccessfulCompile(db, projectId, mainFile, published.runId)) throw submissionUnavailable();
  const manifest = await readSubmissionManifest(published.source, mainFile);
  if (!manifest || publishedCompileArtifacts(config, projectId, mainFile)?.runId !== published.runId) throw submissionUnavailable();
  return { published, manifest };
}

export const submissionFilename = (projectName: string) =>
  projectName.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_") + "-submission.zip";

/** Package the immutable inputs of the published build, never the live tree. */
export async function createSubmissionArchive(config: Config, db: DatabaseConnection, projectId: string,
  mainFile: string, runId: string, includeBbl: boolean, signal: AbortSignal, authorize: () => { name: string },
  validateManifest?: (manifest: Awaited<ReturnType<typeof loadSubmissionBuild>>["manifest"], includeBbl: boolean) => void) {
  const temporaryDirectory = path.join(config.dataDir, "tmp");
  const archive = path.join(temporaryDirectory, `submission-${randomUUID()}.zip`);
  const cleanup = () => fs.promises.rm(archive, { force: true }).catch(() => undefined);
  try {
    signal.throwIfAborted();
    authorize();
    const { published, manifest } = await loadSubmissionBuild(config, db, projectId, mainFile, runId);
    validateManifest?.(manifest, includeBbl);
    const entries = await submissionArchiveEntries(published.source, published.output, manifest, includeBbl, signal);
    await fs.promises.mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    await writeSelectedArchive(archive, entries, signal);
    const size = (await fs.promises.stat(archive)).size;
    signal.throwIfAborted();
    const { name } = authorize();
    if (publishedCompileArtifacts(config, projectId, mainFile)?.runId !== runId) throw submissionUnavailable();
    return { archive, size, filename: submissionFilename(name), cleanup };
  } catch (error) {
    await cleanup();
    if (isMissingPathError(error)) throw submissionUnavailable();
    throw error;
  }
}
