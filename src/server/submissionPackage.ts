import fs from "node:fs";
import path from "node:path";
import { safeRelativePath, texFileStem } from "./files.js";
import { httpError } from "./http.js";
import { compilerPathDecoder, windowsHostEncodings } from "./compilerPaths.js";

const maxRecordBytes = 16 * 1024 * 1024;
// Older Windows manifests could silently omit non-UTF-8 dependencies. Do
// not serve them or let the unchanged-source shortcut skip regeneration.
const manifestName = process.platform === "win32" ? "submission-inputs-v2.json" : "submission-inputs.json";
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

async function readRecord(file: string, encoding: BufferEncoding = "utf8"): Promise<string | null> {
  try {
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    const handle = await fs.promises.open(file, "r");
    try {
      const { size } = await handle.stat();
      if (size === 0 || size > maxRecordBytes) return null;
      const data = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read({ buffer: data });
      return bytesRead === size ? data.toString(encoding) : null;
    } finally { await handle.close(); }
  } catch { return null; }
}

/** Match the compiler's input records to files that exist in this run's
 * immutable source. Never collect anything merely because it has a TeX extension. */
export async function recordSubmissionInputs({ sourceDir, outputDir, runRoot, mainFile, sourcePaths, latexmkrc }: {
  sourceDir: string; outputDir: string; runRoot: string; mainFile: string;
  sourcePaths: readonly string[]; latexmkrc: string | null;
}, windows = process.platform === "win32"): Promise<void> {
  const stem = path.join(outputDir, texFileStem(mainFile));
  // Parse ASCII delimiters without losing bytes. TeX and latexmk can use
  // different encodings even within the same build.
  const [fls, fdb] = await Promise.all([readRecord(`${stem}.fls`, "latin1"), readRecord(`${stem}.fdb_latexmk`, "latin1")]);
  const manifest = fls && fdb ? await collectSubmissionInputs(fls, fdb, sourceDir, outputDir, mainFile, sourcePaths, latexmkrc, windows) : null;
  // A null marker distinguishes a compiler with no usable recorder files
  // from a run produced before submission packages were supported.
  await fs.promises.writeFile(path.join(runRoot, manifestName), JSON.stringify(manifest), { mode: 0o600 });
}

async function collectSubmissionInputs(fls: string, fdb: string, sourceDir: string, outputDir: string, mainFile: string,
  sourcePaths: readonly string[], latexmkrc: string | null, windows: boolean): Promise<SubmissionManifest | null> {
  const pwd = /^PWD (.+)\r?$/m.exec(fls)?.[1];
  if (!pwd || !/^# Fdb version [1-4]\r?\n/.test(fdb)) return null;
  const decode = compilerPathDecoder(windows ? await windowsHostEncodings() : [], windows);
  const names = (value: string) => decode(Buffer.from(value, "latin1"));
  const [realSource, realOutput] = await Promise.all([fs.promises.realpath(sourceDir), fs.promises.realpath(outputDir)]);
  const directories = [...names(pwd)].filter(dir => {
    if (!path.isAbsolute(dir)) return false;
    if ([sourceDir, realSource].some(root => !path.relative(root, dir))) return true;
    if (!relativeTo(sourceDir, dir) && !relativeTo(realSource, dir)) return false;
    try { return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory(); }
    catch { return false; }
  });
  if (directories.length !== 1) return null;
  const recorderCwd = directories[0];
  const actualNames = new Map(sourcePaths.map((name) => [pathKey(name), name]));
  const inputs = new Set<string>();
  const generated = new Set<string>();
  const bblInputs = new Set<string>();
  let unreliable = false;
  const recordedPath = (input: string) => {
    const candidates = names(input);
    const matches = new Set<string>();
    let local = false;
    for (const candidate of candidates) {
      const absolute = path.resolve(recorderCwd, candidate);
      const source = relativeTo(sourceDir, absolute) ?? relativeTo(realSource, absolute);
      if (source) {
        local = true;
        const actual = actualNames.get(pathKey(source));
        if (actual) matches.add(path.join(realSource, actual));
      }
      const output = relativeTo(outputDir, absolute) ?? relativeTo(realOutput, absolute);
      if (output && bblExt.test(output)) {
        const target = path.join(realOutput, output);
        try {
          if (fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) matches.add(target);
        } catch { unreliable = true; }
      }
    }
    if (matches.size > 1 || !candidates.size || (local && !matches.size && /[^\x00-\x7f]/.test(input))) unreliable = true;
    return matches.values().next().value ?? null;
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
    const row = line.replace(/^[ \t]+|[ \t]+$/g, "");
    if (row.startsWith('["')) { section = "input"; continue; }
    if (row === "(generated)" || row === "(rewritten before read)") { section = "generated"; continue; }
    const record = section === "input" ? /^"([^"]+)"\s+\S+\s+\d+\s+\S+(?:\s+"[^"]*")?$/.exec(row)
      : section === "generated" ? /^"([^"]+)"$/.exec(row) : null;
    if (!record) continue;
    const absolute = recordedPath(record[1]);
    if (absolute) (section === "input" ? inputs : generated).add(section === "input" ? absolute : pathKey(absolute));
  }

  if (unreliable) return null;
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
