import fs from "node:fs";
import path from "node:path";
import { safeRelativePath, texFileStem } from "./files.js";
import { httpError } from "./http.js";

const maxRecordBytes = 16 * 1024 * 1024;
const manifestName = "submission-inputs.json";
const bblExt = /\.bbl$/i;
const pathKey = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;

type SubmissionManifest = { sources: string[]; bbl: { path: string; from: "source" | "output" }[] };

function relativeTo(root: string, absolute: string): string | null {
  const relative = path.relative(root, absolute);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return null;
  const name = relative.split(path.sep).join("/");
  if (/^[a-z]:/i.test(name) || /[\x00-\x1f\\]/.test(name)) return null;
  try { return safeRelativePath(name) === name ? name : null; } catch { return null; }
}

async function readRecord(file: string): Promise<string | null> {
  try {
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    const handle = await fs.promises.open(file, "r");
    try {
      const { size } = await handle.stat();
      if (size === 0 || size > maxRecordBytes) return null;
      const data = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read({ buffer: data });
      return bytesRead === size ? data.toString("utf8") : null;
    } finally { await handle.close(); }
  } catch { return null; }
}

/** Match the compiler's input records to files that exist in this run's
 * immutable source. Never collect anything merely because it has a TeX extension. */
export async function recordSubmissionInputs({ sourceDir, outputDir, runRoot, mainFile, sourcePaths, latexmkrc }: {
  sourceDir: string; outputDir: string; runRoot: string; mainFile: string;
  sourcePaths: readonly string[]; latexmkrc: string | null;
}): Promise<void> {
  const stem = path.join(outputDir, texFileStem(mainFile));
  const [fls, fdb] = await Promise.all([readRecord(`${stem}.fls`), readRecord(`${stem}.fdb_latexmk`)]);
  const manifest = fls && fdb ? await collectSubmissionInputs(fls, fdb, sourceDir, outputDir, mainFile, sourcePaths, latexmkrc) : null;
  // A null marker distinguishes a compiler with no usable recorder files
  // from a run produced before submission packages were supported.
  await fs.promises.writeFile(path.join(runRoot, manifestName), JSON.stringify(manifest), { mode: 0o600 });
}

async function collectSubmissionInputs(fls: string, fdb: string, sourceDir: string, outputDir: string, mainFile: string,
  sourcePaths: readonly string[], latexmkrc: string | null): Promise<SubmissionManifest | null> {
  const recorderCwd = /^PWD (.+)\r?$/m.exec(fls)?.[1];
  if (!recorderCwd || !path.isAbsolute(recorderCwd) || !/^# Fdb version [1-4]\r?\n/.test(fdb)) return null;
  const [realSource, realOutput] = await Promise.all([fs.promises.realpath(sourceDir), fs.promises.realpath(outputDir)]);
  if (![sourceDir, realSource].some((root) => !path.relative(root, recorderCwd) || relativeTo(root, recorderCwd))) return null;
  const actualNames = new Map(sourcePaths.map((name) => [pathKey(name), name]));
  const inputs = new Set<string>();
  const generated = new Set<string>();
  const bblInputs = new Set<string>();
  const recordedPath = (input: string) => {
    if (!input || input.includes("\0")) return null;
    const absolute = path.resolve(recorderCwd, input);
    // A host (notably macOS /var) can report the real cwd even if TexLite
    // passed an outdir with a symlinked ancestor. Normalize both spellings.
    const source = relativeTo(sourceDir, absolute) ?? relativeTo(realSource, absolute);
    if (source) return path.join(realSource, source);
    const output = relativeTo(outputDir, absolute) ?? relativeTo(realOutput, absolute);
    return output ? path.join(realOutput, output) : null;
  };
  for (const line of fls.split(/\r?\n/)) {
    const record = /^(INPUT|OUTPUT) (.+)$/.exec(line);
    if (!record) continue;
    const absolute = recordedPath(record[2]);
    if (!absolute) continue;
    if (record[1] === "INPUT") {
      inputs.add(absolute);
      if (bblExt.test(absolute)) bblInputs.add(pathKey(absolute));
    } else generated.add(pathKey(absolute));
  }
  if (![...inputs].some((absolute) => pathKey(absolute) === pathKey(path.join(realSource, mainFile)))) return null;

  // BibTeX, Biber, makeindex and latexmk's custom rules do not appear in
  // the TeX engine's INPUT lines. latexmk writes its active rules to the fdb.
  let section: "none" | "input" | "generated" = "none";
  for (const line of fdb.split(/\r?\n/)) {
    const row = line.trim();
    if (row.startsWith('["')) { section = "input"; continue; }
    if (row === "(generated)" || row === "(rewritten before read)") { section = "generated"; continue; }
    const record = section === "input" ? /^"([^"]+)"\s+\S+\s+\d+\s+\S+(?:\s+"[^"]*")?$/.exec(row)
      : section === "generated" ? /^"([^"]+)"$/.exec(row) : null;
    if (!record) continue;
    const absolute = recordedPath(record[1]);
    if (absolute) (section === "input" ? inputs : generated).add(section === "input" ? absolute : pathKey(absolute));
  }

  const sources = new Set([mainFile]);
  if (latexmkrc && actualNames.has(pathKey(latexmkrc))) sources.add(actualNames.get(pathKey(latexmkrc))!);
  const bbl = new Map<string, SubmissionManifest["bbl"][number]>();
  for (const absolute of inputs) {
    const relative = relativeTo(realSource, absolute);
    const source = relative && actualNames.get(pathKey(relative));
    const output = relativeTo(realOutput, absolute);
    const usedBbl = bblInputs.has(pathKey(absolute));
    if (output && usedBbl && fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
      bbl.set(pathKey(output), { path: output, from: "output" });
    }
    if (!source || generated.has(pathKey(absolute))) continue;
    if (!bblExt.test(source)) sources.add(source);
    else if (usedBbl && !bbl.has(pathKey(source))) bbl.set(pathKey(source), { path: source, from: "source" });
  }
  return { sources: [...sources].sort(), bbl: [...bbl.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

export function hasSubmissionInputRecord(source: string): boolean {
  return Boolean(fs.lstatSync(path.join(source, "..", manifestName), { throwIfNoEntry: false })?.isFile());
}

export async function readSubmissionManifest(source: string, mainFile: string): Promise<SubmissionManifest | null> {
  const record = await readRecord(path.join(source, "..", manifestName));
  if (!record) return null;
  try {
    const value = JSON.parse(record) as SubmissionManifest | null;
    const valid = (name: unknown): name is string => typeof name === "string" && relativeTo(source, path.resolve(source, name)) === name;
    if (!value || !Array.isArray(value.sources) || !value.sources.includes(mainFile)
      || !value.sources.every((name) => valid(name) && !bblExt.test(name)) || !Array.isArray(value.bbl)
      || !value.bbl.every((file) => file && valid(file.path) && bblExt.test(file.path) && (file.from === "source" || file.from === "output"))) return null;
    return value;
  } catch { return null; }
}

export async function submissionArchiveEntries(source: string, output: string, manifest: SubmissionManifest,
  includeBbl: boolean, signal: AbortSignal): Promise<{ name: string; file: string; stat: fs.Stats }[]> {
  const roots = { source, output };
  const realRoots = await Promise.all([source, output].map(async (root) => {
    if (!(await fs.promises.lstat(root)).isDirectory()) throw httpError(409, "SUBMISSION_PACKAGE_UNAVAILABLE");
    return fs.promises.realpath(root);
  }));
  const candidates = manifest.sources.map((name) => ({ path: name, from: "source" as const }));
  const seen = new Set<string>();
  const entries = [];
  for (const candidate of includeBbl ? [...candidates, ...manifest.bbl] : candidates) {
    signal.throwIfAborted();
    const name = candidate.path;
    if (seen.has(pathKey(name))) throw httpError(409, "SUBMISSION_PACKAGE_UNAVAILABLE");
    seen.add(pathKey(name));
    const file = path.join(roots[candidate.from], name);
    const expected = path.join(realRoots[candidate.from === "source" ? 0 : 1], name);
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || pathKey(await fs.promises.realpath(file)) !== pathKey(expected)) throw httpError(409, "SUBMISSION_PACKAGE_UNAVAILABLE");
    entries.push({ name, file, stat });
  }
  return entries;
}
