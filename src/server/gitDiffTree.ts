import fs from "node:fs/promises";
import { constants } from "node:fs";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { isTextContent } from "../shared/fileTypes.js";
import { historyTextCandidate } from "../shared/historyTracking.js";
import { hasLatexDocumentClass } from "../shared/latexRoot.js";
import type { Config } from "./config.js";
import type { ProjectRow } from "./db.js";
import { safeRelativePath } from "./files.js";
import { httpError } from "./http.js";
import { detachedProcessGroup, stopProcessTree } from "./processTree.js";
import { isDifferencePdfFigure, type DifferencePdfSource } from "./snapshotDiff.js";

const exec = promisify(execFile);
const MAX_TREE_BYTES = 256 * 1024 * 1024;
const MAX_TREE_FILES = 5_000;
const MAX_ROOT_SCAN = 1024 * 1024;
const gitEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1" };

/** Copy exact blobs without checkout, smudge filters, or archive export attributes. */
export async function materializeGitDiffTree(config: Config, cwd: string, commit: string, destination: string,
  project: ProjectRow, signal: AbortSignal): Promise<DifferencePdfSource> {
  const { stdout } = await exec(config.git, ["--no-replace-objects", "ls-tree", "-rlz", "--full-tree", commit], {
    cwd, encoding: "buffer", maxBuffer: 8 * 1024 * 1024, signal, windowsHide: true, env: gitEnv
  }).catch((error: NodeJS.ErrnoException) => {
    signal.throwIfAborted();
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw httpError(422, "HISTORY_DIFF_TOO_LARGE");
    throw httpError(422, "GIT_DIFF_TREE_INVALID");
  });
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout); }
  catch { throw httpError(422, "GIT_DIFF_TREE_INVALID"); }
  const records = source.split("\0").filter(Boolean);
  if (records.length > MAX_TREE_FILES) throw httpError(422, "HISTORY_DIFF_TOO_LARGE");
  const paths = new Map<string, { name: string; directory: boolean }>();
  let total = 0;
  const entries = records.map((record) => {
    const delimiter = record.indexOf("\t");
    const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\s+(\d+)$/.exec(record.slice(0, delimiter));
    const name = record.slice(delimiter + 1);
    if (!match || delimiter < 0) throw httpError(422, "GIT_DIFF_TREE_INVALID");
    try { if (safeRelativePath(name) !== name) throw new Error(); }
    catch { throw httpError(422, "GIT_DIFF_TREE_INVALID"); }
    // Ensure none of the tagged paths alias a different entry on common
    // case-insensitive filesystems. The new tree does not contain .git.
    const segments = name.split("/");
    segments.forEach((_segment, index) => {
      const prefix = segments.slice(0, index + 1).join("/");
      const directory = index < segments.length - 1;
      const key = process.platform === "linux" ? prefix : prefix.normalize("NFC").toLowerCase();
      const prior = paths.get(key);
      if (prior && (prior.name !== prefix || !directory || !prior.directory)) throw httpError(422, "GIT_DIFF_TREE_INVALID");
      paths.set(key, { name: prefix, directory });
    });
    const size = Number(match[3]);
    total += size;
    if (!Number.isSafeInteger(size) || total > MAX_TREE_BYTES) throw httpError(422, "HISTORY_DIFF_TOO_LARGE");
    return { name, sha: match[2], size };
  });

  const files: DifferencePdfSource["files"] = Object.create(null);
  const roots: string[] = [];
  const texFiles: string[] = [];
  await fs.mkdir(destination, { mode: 0o700 });
  if (entries.length) await readBlobs(config.git, cwd, entries, signal, async (entry, data) => {
    const target = path.join(destination, entry.name);
    const textContent = historyTextCandidate(entry.name) && isTextContent(data);
    files[entry.name] = { size: entry.size, textContent };
    if (textContent && /\.tex$/i.test(entry.name)) {
      texFiles.push(entry.name);
      if (hasLatexDocumentClass(data.subarray(0, MAX_ROOT_SCAN).toString("utf8"))) roots.push(entry.name);
    }
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, data, { flag: "wx", mode: 0o600, signal });
  });
  const mainFile = texFiles.includes(project.main_file) ? project.main_file
    : roots.length === 1 ? roots[0] : texFiles.length === 1 ? texFiles[0] : "";
  return { files, settings: {
    mainFile, engine: project.engine,
    latexmkrc: project.latexmkrc && Object.hasOwn(files, project.latexmkrc) ? project.latexmkrc : null
  } };
}

interface BlobEntry { name: string; sha: string; size: number }

/** One child per tree; enforce the listing's sizes before writing any blob. */
async function readBlobs(command: string, cwd: string, entries: BlobEntry[], signal: AbortSignal,
  write: (entry: BlobEntry, data: Buffer) => Promise<void>): Promise<void> {
  signal.throwIfAborted();
  const child = spawn(command, ["--no-replace-objects", "cat-file", "--batch"], {
    cwd, env: gitEnv, windowsHide: true, detached: detachedProcessGroup(), stdio: ["pipe", "pipe", "ignore"]
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  void done.catch(() => {});
  child.stdin.on("error", () => {}); // A premature exit is handled from stdout/close.
  child.stdin.end(entries.map(({ sha }) => `${sha}\n`).join(""));
  let stopping: Promise<void> | undefined;
  const stop = () => { stopping ??= stopProcessTree(child).catch(() => { child.kill(); }); };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const stream = child.stdout[Symbol.asyncIterator]();
  let chunk: Buffer = Buffer.alloc(0);
  const take = async (size: number) => {
    const chunks: Buffer[] = [];
    for (let left = size; left > 0;) {
      signal.throwIfAborted();
      if (!chunk.length) {
        const result = await stream.next();
        if (result.done) throw httpError(422, "GIT_DIFF_TREE_INVALID");
        chunk = result.value as Buffer;
      }
      const count = Math.min(left, chunk.length);
      chunks.push(chunk.subarray(0, count));
      chunk = chunk.subarray(count);
      left -= count;
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  };
  try {
    for (const entry of entries) {
      const header = `${entry.sha} blob ${entry.size}\n`;
      if ((await take(header.length)).toString("ascii") !== header) throw httpError(422, "GIT_DIFF_TREE_INVALID");
      const data = await take(entry.size);
      if ((await take(1))[0] !== 10) throw httpError(422, "GIT_DIFF_TREE_INVALID");
      await write(entry, data);
    }
    if (chunk.length || !(await stream.next()).done || await done !== 0) throw httpError(422, "GIT_DIFF_TREE_INVALID");
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await stopping;
    await done.catch(() => {});
  }
}

/** The newer tree wins; deleted figures may still be referenced by marked deletions. */
export async function supplyOlderGitFigures(before: DifferencePdfSource, olderDir: string, destination: string,
  signal: AbortSignal): Promise<void> {
  for (const name of Object.keys(before.files)) {
    signal.throwIfAborted();
    if (!isDifferencePdfFigure(name)) continue;
    const target = path.join(destination, name);
    try { await fs.lstat(target); continue; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") continue;
      if (code !== "ENOENT") throw error;
    }
    try {
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.copyFile(path.join(olderDir, name), target, constants.COPYFILE_EXCL);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTDIR" && code !== "EISDIR") throw error;
    }
  }
}
