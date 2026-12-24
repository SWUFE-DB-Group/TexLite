import fs from "node:fs";
import type { FastifyReply } from "fastify";
import { withBasePath } from "../shared/basePath.js";
import { MCP_DOWNLOAD_PATH } from "../shared/mcp.js";
import { availablePdf, compileRunPdf, isSuccessfulCompile } from "./compileArtifacts.js";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { isMissingPathError, texFileStem } from "./files.js";
import { contentDisposition, httpError } from "./http.js";
import type { AccessibleProject } from "./projects.js";

export const compileRunIdPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function mcpPdfDownloadPath(config: Config, projectId: string, mainFile: string, runId: string): string {
  const query = new URLSearchParams({ projectId, mainFile, runId });
  return withBasePath(config.basePath, `${MCP_DOWNLOAD_PATH}/pdf?${query}`);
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

export async function sendMcpPdf(config: Config, db: DatabaseConnection, reply: FastifyReply,
  projectId: string, mainFile: string, runId: string, signal: AbortSignal,
  authorize: () => AccessibleProject): Promise<FastifyReply> {
  const project = authorize();
  let handle: fs.promises.FileHandle | undefined;
  let streaming = false;
  try {
    const absolute = findMcpPdf(config, db, projectId, mainFile, runId).path;
    handle = await fs.promises.open(absolute, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) throw httpError(404, "PDF_NOT_FOUND");
    signal.throwIfAborted();
    authorize();
    const stream = handle.createReadStream();
    const abort = () => stream.destroy();
    stream.once("close", () => signal.removeEventListener("abort", abort));
    signal.addEventListener("abort", abort, { once: true });
    streaming = true;
    return reply.type("application/pdf")
      .header("Content-Length", stat.size)
      .header("Content-Disposition", contentDisposition(mcpPdfFilename(project, mainFile), "attachment"))
      .send(stream);
  } catch (error) {
    if (isMissingPathError(error)) throw httpError(404, "PDF_NOT_FOUND");
    throw error;
  } finally {
    if (!streaming) await handle?.close().catch(() => undefined);
  }
}
