import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { listProjectFilesAsync, resolveSourcePath, safeRelativePath, symbolicLinkError, texFileStem } from "./files.js";
import type { HistoryManifest } from "./historyManifest.js";
import { HttpError, httpError } from "./http.js";
import { afterProcessStop, spawnOwnedCommand, stopProcessTree } from "./processTree.js";
import type { SnapshotDiffOptions } from "../shared/snapshotDiff.js";
import { historyTextCandidate } from "../shared/historyTracking.js";
import { resourceFileKind } from "../shared/fileTypes.js";

const MAX_LOG_CHARS = 64 * 1024;
const MAX_DIFF_TEX = 32 * 1024 * 1024;
const MAX_PDF = 64 * 1024 * 1024;

/** A version's materialized files and the settings needed to compile them. */
export interface DifferencePdfSource {
  files: Record<string, { size: number; textContent?: boolean }>;
  settings: Pick<HistoryManifest["settings"], "mainFile" | "engine" | "latexmkrc">;
}

export function snapshotDiffMain(config: Config, manifest: DifferencePdfSource, useEngine: boolean): string {
  if (!manifest.settings.mainFile) throw httpError(422, "HISTORY_DIFF_MAIN_MISSING");
  const main = safeRelativePath(manifest.settings.mainFile);
  if (!/\.tex$/i.test(main) || !Object.hasOwn(manifest.files, main)) throw httpError(422, "HISTORY_DIFF_MAIN_MISSING");
  if (useEngine && !config.allowedEngines.includes(manifest.settings.engine)) throw httpError(422, "HISTORY_DIFF_ENGINE");
  return main;
}

export function isDifferencePdfFigure(filePath: string): boolean {
  const kind = resourceFileKind(filePath);
  return kind === "image" || kind === "pdf" || /\.eps$/i.test(filePath);
}

/**
 * Unlike TeX, latexdiff's Perl flatten pass does not honour openin_any.
 * Reject path escapes in its literal file-reading commands before invoking it.
 * Commands resolved by TeX itself still use the restrictive Kpathsea policy.
 */
function checkIncludePaths(text: string, filePath: string): void {
  const commands = [
    /\\(?:input|include|subfile)\{([^{}\r\n]*)\}/g,
    /\\(?:sub)?(?:import|inputfrom|includefrom)\{([^{}\r\n]*)\}\s*\{([^{}\r\n]*)\}/g,
    /\\(?:verbatiminput\*?|lstinputlisting)\s*(?:\[[^\r\n]*?\]\s*)?\{([^{}\r\n]*)\}/g
  ];
  for (const pattern of commands) for (const [, first, second] of text.matchAll(pattern)) {
    if ([first, second].some((value) => value && /(?:^\s*[/\\]|:|(?:^|[/\\])\.\.(?:[/\\]|$))/.test(value))) {
      throw httpError(422, "HISTORY_DIFF_EXTERNAL_INCLUDE", { path: filePath });
    }
  }
}

/** Preserve TeX's normal figure-path and extension lookup in the disposable tree. */
export async function supplySnapshotDiffImages(
  config: Config, projectId: string, destination: string, signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  for (const entry of await listProjectFilesAsync(config, projectId)) {
    signal.throwIfAborted();
    if (entry.type !== "file") continue;
    if (!isDifferencePdfFigure(entry.path)) continue;
    const target = path.join(destination, safeRelativePath(entry.path));
    try {
      // Existing snapshot files and directories always win, including a
      // snapshot file that blocks a current image's parent directory.
      await fs.lstat(target);
      continue;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") continue;
      if (code !== "ENOENT") throw error;
    }
    try {
      const source = resolveSourcePath(config, projectId, entry.path);
      const stat = await fs.lstat(source);
      if (stat.isSymbolicLink()) throw symbolicLinkError(entry.path);
      if (!stat.isFile()) continue;
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(source, target, constants.COPYFILE_EXCL);
    } catch (error) {
      // A concurrent deletion must not make an unreferenced image fatal.
      // Some platforms only report a file/directory collision at mkdir.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EEXIST" && code !== "ENOTDIR") throw error;
    }
  }
}

export function snapshotDiffMarkupArgs(options: SnapshotDiffOptions): string[] {
  const args = [`--type=${options.style}`, `--math-markup=${options.mathMarkup}`];
  if (options.graphicsMarkup !== "auto") args.push(`--graphics-markup=${options.graphicsMarkup}`);
  return args;
}

export async function renderSnapshotDiff(
  config: Config, root: string, before: DifferencePdfSource, after: DifferencePdfSource,
  options: SnapshotDiffOptions, signal: AbortSignal,
  supplyImages?: (destination: string, signal: AbortSignal) => Promise<void>
): Promise<Buffer> {
  const oldMain = snapshotDiffMain(config, before, false);
  const newMain = snapshotDiffMain(config, after, true);
  const olderDir = path.join(root, "old");
  const newerDir = path.join(root, "new");
  const output = path.join(root, "pdf");
  const timeout = AbortSignal.timeout(config.compileTimeoutMs);
  const jobSignal = AbortSignal.any([signal, timeout]);
  const env = { ...process.env, openin_any: "p", openout_any: "p" };
  try {
    for (const [dir, manifest] of [[olderDir, before], [newerDir, after]] as const) {
      for (const [filePath, file] of Object.entries(manifest.files)) {
        jobSignal.throwIfAborted();
        if (!file.textContent && !historyTextCandidate(filePath)) continue;
        // Limit source bytes read into memory. The latexdiff output has a
        // separate cap and may grow much larger than its input.
        if (file.size > MAX_DIFF_TEX) throw httpError(422, "HISTORY_DIFF_TOO_LARGE");
        checkIncludePaths(await fs.readFile(path.join(dir, filePath), "utf8"), filePath);
      }
    }
    const diff = await runCommand("latexdiff",
      [...snapshotDiffMarkupArgs(options), "--flatten", path.join(olderDir, oldMain), path.join(newerDir, newMain)],
      newerDir, env, jobSignal, MAX_DIFF_TEX
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw httpError(503, "HISTORY_DIFF_TOOL_MISSING");
      throw error;
    });
    if (diff.status !== 0 || !diff.stdout.length || diff.missingIncludes) {
      throw httpError(422, "HISTORY_DIFF_MARKUP_FAILED", { log: diff.log });
    }
    // Preserve the new main path (including subdirectories and job name) in
    // the disposable copy. Only supplement images after both snapshot sources
    // have been compared, so latexdiff cannot read from the live project.
    await fs.writeFile(path.join(newerDir, newMain), diff.stdout, { signal: jobSignal, mode: 0o600 });
    await supplyImages?.(newerDir, jobSignal);
    await fs.mkdir(output, { mode: 0o700 });
    const engine = after.settings.engine;
    const args = [
      engine === "xelatex" ? "-xelatex" : engine === "lualatex" ? "-lualatex" : "-pdf",
      "-norc", "-interaction=nonstopmode", "-file-line-error", "-halt-on-error", `-outdir=${output}`
    ];
    const rc = after.settings.latexmkrc;
    if (config.allowProjectLatexmkrc && rc) {
      const relative = safeRelativePath(rc);
      if (!Object.hasOwn(after.files, relative)) throw httpError(422, "HISTORY_DIFF_RC_MISSING", { path: relative });
      args.push("-r", relative);
    }
    args.push(...config.extraArgs, "-no-shell-escape", `./${newMain}`);
    const compiled = await runCommand(config.latexmk, args, newerDir, env, jobSignal);
    const pdf = path.join(output, `${texFileStem(newMain)}.pdf`);
    const stat = compiled.status === 0 ? await fs.stat(pdf).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    }) : null;
    if (!stat?.isFile() || !stat.size) throw httpError(422, "HISTORY_DIFF_COMPILE_FAILED", { log: compiled.log });
    if (stat.size > MAX_PDF) throw httpError(422, "HISTORY_DIFF_TOO_LARGE");
    return await fs.readFile(pdf, { signal: jobSignal });
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (timeout.aborted) throw httpError(422, "HISTORY_DIFF_TIMEOUT");
    if (error instanceof HttpError && typeof error.details.log === "string") {
      // Diagnostics may refer to absolute scratch paths. Display old/new
      // paths without disclosing the server's temporary directory.
      const log = error.details.log.replaceAll(root, "").replaceAll(root.replaceAll("\\", "/"), "");
      throw httpError(error.statusCode, error.code, { ...error.details, log });
    }
    throw error;
  }
}

function runCommand(
  command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, stdoutLimit?: number
): Promise<{ status: number | null; stdout: Buffer; log: string; missingIncludes: boolean }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnOwnedCommand(command, args, { cwd, env });
    const buffers: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    let missingIncludes = false;
    let log = "";
    const append = (chunk: Buffer) => {
      log += chunk.toString("utf8");
      if (stdoutLimit !== undefined && !missingIncludes && /Could not find (?:included file|subfile)/i.test(log)) missingIncludes = true;
      log = log.slice(-MAX_LOG_CHARS);
    };
    const stop = () => { void stopProcessTree(child).catch(reject); };
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutLimit === undefined) return append(chunk);
      bytes += chunk.length;
      if (bytes <= stdoutLimit) buffers.push(chunk);
      else if (!tooLarge) { tooLarge = true; stop(); }
    });
    child.stderr.on("data", append);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.once("error", (error) => { signal.removeEventListener("abort", stop); reject(error); });
    child.once("close", (status) => {
      signal.removeEventListener("abort", stop);
      afterProcessStop(child, () => {
        if (signal.aborted) reject(signal.reason);
        else if (tooLarge) reject(httpError(422, "HISTORY_DIFF_TOO_LARGE"));
        else resolve({ status, stdout: Buffer.concat(buffers), log, missingIncludes });
      }, reject);
    });
  });
}
