import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.js";
import { acquireDataDirectoryLock } from "./instanceLock.js";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const projectId = new RegExp(`^${uuid}$`, "i");
const temporaryFile = new RegExp(`^(?:submission-${uuid}\\.zip|project-${uuid}-${uuid}\\.zip|(?:artifact|file)-${uuid}-${uuid}|upload-${uuid}\\.tmp)$`, "i");
const templateFile = new RegExp(`^[0-9a-f]{64}(?:\\.(?:zip|json)|-${uuid}\\.tmp)$`, "i");
const cacheTarget = /^[0-9a-f]{24}$/;

interface Counts { files: number; directories: number; bytes: number }
interface CleanupIssue { path: string; message: string }
export interface CleanupReport {
  dryRun: boolean;
  candidates: Counts;
  removed: Counts;
  issues: CleanupIssue[];
}
export interface CleanupProgress { completed: number; total: number; removed: Counts }
type Entry = { absolute: string; stat: Stats; directory: boolean };
const emptyCounts = (): Counts => ({ files: 0, directories: 0, bytes: 0 });
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const comparePath = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

async function statIfPresent(absolute: string): Promise<Stats | null> {
  try { return await fs.lstat(absolute); }
  catch (error) { if (absent(error)) return null; throw error; }
}

function count(counts: Counts, entry: Entry) {
  if (entry.directory) counts.directories++;
  else { counts.files++; counts.bytes += entry.stat.size; }
}

/** Only disposable, application-owned paths within this one installation.
 * Do not open SQLite (which could migrate it), inspect project source or
 * traverse the host's shared temporary directory. */
export async function cleanDataDirectory(config: Config, { dryRun = false, onProgress }: {
  dryRun?: boolean;
  onProgress?: (progress: CleanupProgress) => void;
} = {}): Promise<CleanupReport> {
  const report: CleanupReport = { dryRun, candidates: emptyCounts(), removed: emptyCounts(), issues: [] };
  let root: string;
  try { root = await fs.realpath(config.dataDir); }
  catch (error) { if (absent(error)) return report; throw error; }
  if (root === path.parse(root).root) throw new Error("Refusing to clean a filesystem root.");
  const lock = !dryRun ? acquireDataDirectoryLock({ ...config, dataDir: root }) : null;
  const issue = (absolute: string, message: string) => report.issues.push({ path: path.relative(root, absolute) || ".", message });
  const plan: Entry[] = [];

  const directoryEntries = async (absolute: string): Promise<Dirent[] | null> => {
    const stat = await statIfPresent(absolute);
    if (!stat) return [];
    if (!stat.isDirectory() || comparePath(await fs.realpath(absolute)) !== comparePath(absolute)) {
      issue(absolute, "Not an ordinary directory; left untouched.");
      return null;
    }
    return fs.readdir(absolute, { withFileTypes: true });
  };

  // Add files before their containing directories. Using unlink and rmdir
  // keeps the removal count exact even if one file cannot be removed.
  const add = async (absolute: string, directory: boolean): Promise<boolean> => {
    try {
      const stat = await statIfPresent(absolute);
      if (!stat) return true;
      if (directory ? !stat.isDirectory() : !stat.isFile()) {
        issue(absolute, "Unexpected entry type; left untouched.");
        return false;
      }
      if (directory) {
        const children = await directoryEntries(absolute);
        if (!children) return false;
        let complete = true;
        for (const child of children) {
          if (!await add(path.join(absolute, child.name), child.isDirectory())) complete = false;
        }
        if (!complete) return false;
      }
      const entry = { absolute, stat, directory };
      plan.push(entry);
      count(report.candidates, entry);
      return true;
    } catch (error) {
      if (absent(error)) return true;
      issue(absolute, errorMessage(error));
      return false;
    }
  };

  const list = async (absolute: string) => {
    try { return await directoryEntries(absolute); }
    catch (error) { if (!absent(error)) issue(absolute, errorMessage(error)); return null; }
  };

  const referencedRuns = async (targets: string): Promise<Set<string> | null> => {
    const entries = await list(targets);
    if (!entries) return null;
    const protectedRuns = new Set<string>();
    for (const entry of entries) {
      // Preserve all published pointers, even if a future or older layout
      // does not use the current compiler target directory name.
      if (!entry.isDirectory() && !cacheTarget.test(entry.name)) continue;
      const target = path.join(targets, entry.name);
      const manifest = path.join(target, "latest.json");
      try {
        if (!entry.isDirectory() || comparePath(await fs.realpath(target)) !== comparePath(target)) throw new Error();
        const stat = await statIfPresent(manifest);
        if (!stat) continue;
        if (!stat.isFile() || stat.size > 64 * 1024) throw new Error();
        const { runId } = JSON.parse(await fs.readFile(manifest, "utf8")) as { runId?: unknown };
        if (typeof runId !== "string" || !projectId.test(runId)) throw new Error();
        // Protect even incomplete published bundles. An invalid PDF or SyncTeX
        // file is not proof that the rest of the bundle is safe to throw away.
        protectedRuns.add(runId.toLowerCase());
      } catch {
        issue(target, "Could not verify the current compilation; all runs for this project were kept.");
        return null;
      }
    }
    return protectedRuns;
  };

  try {
    const tmp = path.join(root, "tmp");
    for (const entry of await list(tmp) ?? []) {
      const absolute = path.join(tmp, entry.name);
      if (temporaryFile.test(entry.name)) await add(absolute, false);
      else if (/^pdf-fonts-[a-z0-9]{6}$/i.test(entry.name)) await add(absolute, true);
      else if (entry.name === "template-cache") {
        for (const cached of await list(absolute) ?? []) {
          if (templateFile.test(cached.name)) await add(path.join(absolute, cached.name), false);
        }
      }
    }
    const projects = path.join(root, "projects");
    for (const entry of await list(projects) ?? []) {
      if (!projectId.test(entry.name)) continue;
      const project = path.join(projects, entry.name);
      if (!await list(project)) continue;
      const output = path.join(project, "output");
      if (!await list(output)) continue;
      const internal = path.join(output, ".texlite");
      if (!await list(internal)) continue;
      const cache = path.join(internal, "cache");
      for (const cached of await list(cache) ?? []) {
        if (cacheTarget.test(cached.name)) await add(path.join(cache, cached.name), true);
      }
      const runs = path.join(internal, "runs");
      const runEntries = await list(runs);
      if (!runEntries?.length) continue;
      const protectedRuns = await referencedRuns(path.join(internal, "targets"));
      if (!protectedRuns) continue;
      for (const run of runEntries) {
        if (projectId.test(run.name) && !protectedRuns.has(run.name.toLowerCase())) await add(path.join(runs, run.name), true);
      }
    }

    // Never delete in an uninitialized or misconfigured directory just because
    // it happens to contain a similarly named tmp file.
    if (plan.length && !(await statIfPresent(path.join(root, "texlite.db")))?.isFile()) {
      throw new Error(`Cannot confirm a TexLite data directory at ${root}: texlite.db is missing or not a regular file.`);
    }
    if (dryRun || !plan.length) return report;
    onProgress?.({ completed: 0, total: plan.length, removed: { ...report.removed } });
    for (let index = 0; index < plan.length; index++) {
      const entry = plan[index];
      try {
        const parent = path.dirname(entry.absolute);
        const current = await statIfPresent(entry.absolute);
        if (current) {
          if (current.dev !== entry.stat.dev || current.ino !== entry.stat.ino
            || (entry.directory ? !current.isDirectory() : !current.isFile() || current.mtimeMs !== entry.stat.mtimeMs || current.size !== entry.stat.size)
            || comparePath(await fs.realpath(parent)) !== comparePath(parent)) throw new Error("Path changed during cleanup; left untouched.");
          if (entry.directory) await fs.rmdir(entry.absolute);
          else await fs.unlink(entry.absolute);
          count(report.removed, entry);
        }
      } catch (error) { if (!absent(error)) issue(entry.absolute, errorMessage(error)); }
      onProgress?.({ completed: index + 1, total: plan.length, removed: { ...report.removed } });
    }
    return report;
  } finally { lock?.release(); }
}
