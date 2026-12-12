import fs from "node:fs";
import path from "node:path";
import { compilerPathDecoder, windowsHostEncodings } from "./compilerPaths.js";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const unpack = promisify(gunzip);
const pack = promisify(gzip);
const win = path.win32;

export interface SyncQuery {
  directory: string;
  inputs: Map<string, string>;
}

// A successful decode alone is not evidence of the encoding. Require exactly
// one matching snapshot path across all candidates, including valid UTF-8.
export function windowsQueryData(raw: Buffer, cacheSource: string, files: string[], extraEncodings: string[] = []) {
  const known = new Map<string, string | null>();
  for (const file of files) {
    const key = win.resolve(cacheSource, file).toLowerCase();
    known.set(key, known.has(key) ? null : file);
  }
  const decode = compilerPathDecoder(extraEncodings);
  function match(bytes: Buffer) {
    const matches = new Set<string>();
    for (const name of decode(bytes)) {
      if (/[\0\uFFFD?]/.test(name) || /^[a-z]:(?![\\/])/i.test(name)) continue;
      const file = known.get(win.resolve(cacheSource, name).toLowerCase());
      if (file === null) return;
      if (file) matches.add(file);
    }
    return matches.size === 1 ? matches.values().next().value : undefined;
  }

  const inputs = new Map<string, string>();
  const tags = new Set<string>();
  // Latin-1 is a reversible byte carrier. Do not split on backslashes before
  // decoding (0x5c can be the trailing byte of a multibyte character).
  const data = raw.toString("latin1").replace(/^Input:(\d+):([^\r\n]*)/gm, (_, tag: string, name: string) => {
    if (tags.has(tag)) throw new Error("Duplicate SyncTeX input tag");
    tags.add(tag);
    const alias = "tl-" + tag + ".tex";
    const file = match(Buffer.from(name, "latin1"));
    if (file) inputs.set(alias, file);
    // External and unknown tags have no reverse mapping.
    return "Input:" + tag + ":" + alias;
  });
  // Each ! counts bytes from the previous ! (or the beginning), including
  // the previous record's digits, whose width may itself have changed.
  let previous = 0;
  let delta = 0;
  const indexed = data.replace(/^!\d+(?=\r?$)/gm, (record, offset: number) => {
    const current = offset + delta;
    const replacement = "!" + (current - previous);
    previous = current;
    delta += replacement.length - record.length;
    return replacement;
  });
  return { data: Buffer.from(indexed, "latin1"), inputs };
}

export async function prepareWindowsQuery(root: string, pdf: string, sync: string, cacheSource: string, files: string[]) {
  const directory = path.join(root, "sync");
  const raw = await unpack(await fs.promises.readFile(sync));
  const { data, inputs } = windowsQueryData(raw, cacheSource, files, await windowsHostEncodings());
  await fs.promises.mkdir(directory, { mode: 0o700 });
  const target = path.join(directory, "document.pdf");
  try { await fs.promises.link(pdf, target); }
  catch { await fs.promises.copyFile(pdf, target, fs.constants.COPYFILE_EXCL); }
  await fs.promises.writeFile(path.join(directory, "document.synctex.gz"), await pack(data), { mode: 0o600 });
  await fs.promises.writeFile(path.join(directory, "inputs.json"), JSON.stringify([...inputs]), { mode: 0o600 });
}

export function hasWindowsQuery(source: string) {
  return ["inputs.json", "document.pdf", "document.synctex.gz"].every(name =>
    fs.statSync(path.join(source, "..", "sync", name), { throwIfNoEntry: false })?.isFile());
}

export function readWindowsQuery(source: string): SyncQuery | null {
  const directory = path.join(source, "..", "sync");
  try {
    if (!hasWindowsQuery(source)) return null;
    const inputs = new Map<string, string>(JSON.parse(fs.readFileSync(path.join(directory, "inputs.json"), "utf8")));
    return { directory, inputs };
  } catch { return null; }
}
