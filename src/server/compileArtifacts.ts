import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import type { DatabaseConnection } from "./db.js";
import { publishedCompileArtifacts } from "./compiler.js";
import { isMissingPathError, outputRoot, resolveSourcePath, safeRelativePath, texFileStem } from "./files.js";
import { isMainDocumentCandidateSync } from "./latexRoot.js";
import { MAX_TEXT_PREVIEW_BYTES } from "./limits.js";
import { withBasePath } from "../shared/basePath.js";
import type { LatexEngine } from "../shared/latexEngines.js";

export type PdfLoadingMode = "full" | "range";

export function pdfLoadingMode(
  config: Pick<Config, "pdfLoadingStrategy" | "pdfRangeThresholdBytes">,
  pdfSizeBytes: number
): PdfLoadingMode {
  if (config.pdfLoadingStrategy === "full" || config.pdfLoadingStrategy === "range") {
    return config.pdfLoadingStrategy;
  }
  return pdfSizeBytes > config.pdfRangeThresholdBytes ? "range" : "full";
}

export function pdfResponseMetadata(config: Config, pdfPath: string | null): {
  pdfSizeBytes: number | null;
  pdfLoadingMode: "full" | "range" | null;
} {
  if (!pdfPath) return { pdfSizeBytes: null, pdfLoadingMode: null };
  const stat = regularFileStat(pdfPath);
  if (!stat) return {
    pdfSizeBytes: null,
    pdfLoadingMode: config.pdfLoadingStrategy === "range" ? "range" : "full"
  };
  return { pdfSizeBytes: stat.size, pdfLoadingMode: pdfLoadingMode(config, stat.size) };
}

export interface CompileArtifact {
  path: string;
  size: number;
  viewable: boolean;
}

export function availablePdf(
  config: Config,
  projectId: string,
  mainFile: string
): { path: string; version: string } | null {
  const published = publishedCompileArtifacts(config, projectId, mainFile);
  return published ? { path: published.pdf, version: published.runId } : null;
}

/** Resolve the PDF bytes belonging to one successful compile run. */
export function compileRunPdf(
  config: Config,
  projectId: string,
  mainFile: string,
  runId: string
): { path: string; version: string } | null {
  if (!/^[a-f0-9-]{36}$/i.test(runId)) return null;
  const output = path.join(outputRoot(config, projectId), ".texlite", "runs", runId, "output");
  const pdf = path.join(output, `${texFileStem(mainFile)}.pdf`);
  return regularFileStat(pdf) ? { path: pdf, version: runId } : null;
}

export function isSuccessfulCompile(db: DatabaseConnection, projectId: string, mainFile: string, runId: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM compile_runs WHERE id = ? AND project_id = ? AND main_file = ? AND status = 'succeeded'`)
    .get(runId, projectId, mainFile));
}

export function readCompileRun(db: DatabaseConnection, projectId: string, mainFile: string, runId?: string) {
  // Keep the same active-first ordering for the workspace and MCP callers.
  return db.prepare(`SELECT run.id, run.status, run.log, run.created_at, run.finished_at,
      run.requested_by, user.username AS requested_by_username, user.display_name AS requested_by_name
      FROM compile_runs run LEFT JOIN users user ON user.id = run.requested_by
      WHERE run.project_id = ? AND run.main_file = ? ${runId === undefined ? "" : "AND run.id = ?"}
      ORDER BY CASE run.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, run.created_at DESC, run.rowid DESC LIMIT 1`)
    .get(projectId, mainFile, ...(runId === undefined ? [] : [runId])) as {
      id: string; status: string; log: string; created_at: string; finished_at: string | null;
      requested_by: string | null; requested_by_username: string | null; requested_by_name: string | null;
    } | undefined;
}

/** Read the engine banner from this PDF's immutable final TeX log. The
 * configured engine can differ (e.g. after a settings change or a latexmkrc). */
export async function compiledPdfEngine(pdfPath: string | null | undefined): Promise<LatexEngine | null> {
  if (!pdfPath) return null;
  const logPath = `${pdfPath.slice(0, -".pdf".length)}.log`;
  try {
    if (!(await fs.promises.lstat(logPath)).isFile()) return null;
    const handle = await fs.promises.open(logPath, "r");
    try {
      const buffer = Buffer.alloc(512);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const banner = /^\uFEFF?This is (pdfTeX|XeTeX|Lua(?:HB)?TeX)(?=[, \t])/.exec(buffer.toString("utf8", 0, bytesRead))?.[1];
      if (banner === "pdfTeX") return "pdflatex";
      if (banner === "XeTeX") return "xelatex";
      if (banner === "LuaTeX" || banner === "LuaHBTeX") return "lualatex";
    } finally {
      await handle.close();
    }
  } catch { /* Missing diagnostic metadata must not hide a usable PDF. */ }
  return null;
}

export function syncArtifacts(
  config: Config,
  projectId: string,
  mainFile: string,
  runId: string
): { source: string; pdf: string; synctex: string } | null {
  const artifact = compileRunPdf(config, projectId, mainFile, runId);
  if (!artifact) return null;
  const output = path.dirname(artifact.path);
  const source = path.join(output, "..", "source");
  const synctex = path.join(output, `${texFileStem(mainFile)}.synctex.gz`);
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory() || !regularFileStat(synctex)) return null;
  return { source, pdf: artifact.path, synctex };
}

export function compileMainFile(
  config: Config,
  projectId: string,
  defaultMainFile: string,
  value: unknown
): string | null {
  let mainFile: string;
  try { mainFile = typeof value === "string" && value ? safeRelativePath(value) : defaultMainFile; }
  catch { return null; }
  if (!mainFile.toLocaleLowerCase().endsWith(".tex")) return null;
  const absolute = resolveSourcePath(config, projectId, mainFile);
  try {
    if (!fs.statSync(absolute).isFile()) return null;
    if (!isMainDocumentCandidateSync(config, projectId, mainFile)) return null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  return mainFile;
}

export function compilePdfUrl(config: Pick<Config, "basePath">, projectId: string, mainFile: string, version: string): string {
  return withBasePath(config.basePath, `/api/projects/${projectId}/pdf?mainFile=${encodeURIComponent(mainFile)}&run=${encodeURIComponent(version)}`);
}

export function listCompileArtifacts(directory: string): CompileArtifact[] {
  const artifacts: CompileArtifact[] = [];
  const visit = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) visit(absolute, relative);
      else if (entry.isFile()) {
        const size = fs.statSync(absolute).size;
        artifacts.push({ path: relative, size, viewable: size <= MAX_TEXT_PREVIEW_BYTES && isTextCompileArtifact(relative) });
      }
    }
  };
  visit(directory, "");
  return artifacts.sort((left, right) => left.path.localeCompare(right.path));
}

export function isTextCompileArtifact(filePath: string): boolean {
  return /(?:\.aux|\.bbl|\.bcf|\.blg|\.fls|\.log|\.lof|\.lot|\.nav|\.out|\.run\.xml|\.snm|\.toc|\.vrb|\.fdb_latexmk)$/i.test(filePath);
}

function regularFileStat(filePath: string): fs.Stats | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}
