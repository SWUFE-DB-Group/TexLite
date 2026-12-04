import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CompileCancelledError, type CompileQueue } from "../compiler.js";
import { apiError, contentDisposition, pdfDownloadTimestamp } from "../http.js";

/** Both version sources share the compile queue and one comparison per user. */
export class DifferencePdfJobs {
  private readonly activeUsers = new Set<string>();

  constructor(private readonly queue: CompileQueue, private readonly shutdown: AbortSignal) {}

  async send(request: FastifyRequest, reply: FastifyReply, userId: string,
    preflight: () => { name: string }, render: (root: string, signal: AbortSignal) => Promise<Buffer>) {
    if (this.activeUsers.has(userId)) return apiError(reply, 409, "HISTORY_DIFF_BUSY");
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.shutdown]);
    const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    this.activeUsers.add(userId);
    try {
      const pdf = await this.queue.add(async () => {
        preflight();
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "texlite-version-diff-"));
        try { return await render(root, signal); }
        finally {
          await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
            .catch((error) => request.log.warn({ err: error }, "Could not remove difference PDF workspace"));
        }
      }, signal);
      signal.throwIfAborted();
      const { name } = preflight();
      return reply.type("application/pdf").header("Cache-Control", "private, no-store")
        .header("Content-Disposition", contentDisposition(differencePdfFilename(name), "inline")).send(pdf);
    } catch (error) {
      if (controller.signal.aborted && reply.raw.destroyed) return reply;
      if (signal.aborted || error instanceof CompileCancelledError) return apiError(reply, 503, "HISTORY_DIFF_CANCELLED");
      throw error;
    } finally {
      this.activeUsers.delete(userId);
      reply.raw.off("close", disconnect);
    }
  }
}

function differencePdfFilename(projectName: string): string {
  const safeName = projectName.replace(/[<>:"/\\|?*\p{Cc}\p{Cs}]/gu, "_").trim();
  // Leave room for the suffix within common filesystem filename limits, even
  // when the project name contains multi-byte characters.
  let stem = "";
  let bytes = 0;
  for (const character of safeName) {
    bytes += Buffer.byteLength(character);
    if (bytes > 200) break;
    stem += character;
  }
  stem = stem.replace(/[. ]+$/, "") || "project";
  return `${stem}-latexdiff-${pdfDownloadTimestamp()}.pdf`;
}
