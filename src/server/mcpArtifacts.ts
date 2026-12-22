import fs from "node:fs";
import type { FastifyReply } from "fastify";
import { withBasePath } from "../shared/basePath.js";
import { MCP_DOWNLOAD_PATH } from "../shared/mcp.js";
import { availablePdf, compileRunPdf, isSuccessfulCompile } from "./compileArtifacts.js";
import { createSubmissionArchive } from "./compileSubmission.js";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { isMissingPathError, texFileStem } from "./files.js";
import { contentDisposition, httpError } from "./http.js";
import { visibleMcpPath } from "./mcpPaths.js";
import { McpToolError } from "./mcpTokens.js";
import type { AccessibleProject } from "./projects.js";

export type McpArtifact = "pdf" | "submission";
export const compileRunIdPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function requireMcpSubmissionPaths(manifest: { sources: string[]; bbl: { path: string }[] }, includeBbl: boolean): void {
  if (!manifest.sources.every(visibleMcpPath) || (includeBbl && !manifest.bbl.every(({ path }) => visibleMcpPath(path)))) {
    throw new McpToolError("FORBIDDEN", "The submission includes files that cannot be downloaded through MCP.");
  }
}

export function artifactDownloadPath(config: Config, kind: McpArtifact, projectId: string, mainFile: string,
  runId: string, includeBbl = false): string {
  const query = new URLSearchParams({ projectId, mainFile, runId });
  if (includeBbl) query.set("includeBbl", "1");
  return withBasePath(config.basePath, `${MCP_DOWNLOAD_PATH}/${kind}?${query}`);
}

export function findMcpPdf(config: Config, db: DatabaseConnection, projectId: string, mainFile: string, runId?: string) {
  const selectedRun = runId ?? availablePdf(config, projectId, mainFile)?.version;
  if (!selectedRun || !isSuccessfulCompile(db, projectId, mainFile, selectedRun)) throw httpError(404, "PDF_NOT_FOUND");
  const pdf = compileRunPdf(config, projectId, mainFile, selectedRun);
  if (!pdf) throw httpError(404, "PDF_NOT_FOUND");
  return pdf;
}

export function mcpPdfFilename(project: AccessibleProject, mainFile: string): string {
  const suffix = mainFile === project.main_file ? "" : "-" + texFileStem(mainFile);
  return `${project.name}${suffix}.pdf`.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_");
}

export async function sendMcpArtifact(config: Config, db: DatabaseConnection, reply: FastifyReply, kind: McpArtifact,
  projectId: string, mainFile: string, runId: string, includeBbl: boolean, signal: AbortSignal,
  authorize: () => AccessibleProject): Promise<FastifyReply> {
  const project = authorize();
  const archive = kind === "submission"
    ? await createSubmissionArchive(config, db, projectId, mainFile, runId, includeBbl, signal, authorize, requireMcpSubmissionPaths)
    : null;
  let handle: fs.promises.FileHandle | undefined;
  let streaming = false;
  try {
    const absolute = archive?.archive ?? findMcpPdf(config, db, projectId, mainFile, runId).path;
    handle = await fs.promises.open(absolute, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) throw httpError(404, "PDF_NOT_FOUND");
    signal.throwIfAborted();
    authorize();
    const stream = handle.createReadStream();
    const abort = () => stream.destroy();
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      void archive?.cleanup();
    };
    stream.once("close", cleanup);
    signal.addEventListener("abort", abort, { once: true });
    streaming = true;
    return reply.type(archive ? "application/zip" : "application/pdf")
      .header("Content-Length", stat.size)
      .header("Content-Disposition", contentDisposition(archive?.filename ?? mcpPdfFilename(project, mainFile), "attachment"))
      .send(stream);
  } catch (error) {
    if (isMissingPathError(error)) throw archive ? httpError(409, "SUBMISSION_PACKAGE_UNAVAILABLE") : httpError(404, "PDF_NOT_FOUND");
    throw error;
  } finally {
    if (!streaming) {
      await handle?.close().catch(() => undefined);
      await archive?.cleanup();
    }
  }
}
