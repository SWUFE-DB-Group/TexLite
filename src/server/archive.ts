import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { ZipWriter } from "@zip.js/zip.js/lib/zip-core-custom.js";
import type { Config } from "./config.js";
import { assertNoSourceSymlinks, sourceRoot, symbolicLinkError } from "./files.js";

/** Finish the ZIP in a private file before the caller releases its project lock. */
export async function writeProjectArchive(config: Config, projectId: string, destination: string): Promise<void> {
  const root = sourceRoot(config, projectId);
  assertNoSourceSymlinks(config, projectId);
  await writeArchive(destination, async (archive) => {
    const addDirectory = async (directory: string, prefix: string): Promise<void> => {
      const entries = await fs.promises.readdir(directory, { withFileTypes: true });
      if (entries.length === 0 && prefix) await archive.add(`${prefix}/`, undefined, { directory: true });
      for (const entry of entries) {
        const absolute = path.join(directory, entry.name);
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) throw symbolicLinkError(relative);
        if (entry.name === ".git") continue;
        if (entry.isDirectory()) await addDirectory(absolute, relative);
        else if (entry.isFile()) await addArchiveFile(archive, relative, absolute, await fs.promises.stat(absolute));
      }
    };
    await addDirectory(root, "");
  });
}

export async function writeSelectedArchive(destination: string, entries: readonly { name: string; file: string; stat: fs.Stats }[], signal: AbortSignal): Promise<void> {
  await writeArchive(destination, async (archive) => {
    for (const { name, file, stat } of entries) {
      signal.throwIfAborted();
      await addArchiveFile(archive, name, file, stat, signal);
    }
  });
}

async function addArchiveFile(archive: ZipWriter<unknown>, name: string, file: string, stat: fs.Stats, signal?: AbortSignal): Promise<void> {
  const input = fs.createReadStream(file, { signal });
  try {
    // Node and DOM declarations differ, but the adapter returns a native Web Stream.
    await archive.add(name, Readable.toWeb(input) as ReadableStream<Uint8Array>, {
      lastModDate: stat.mtime, unixMode: stat.mode, uncompressedSize: stat.size, signal
    });
  } finally { input.destroy(); }
}

async function writeArchive(destination: string, addContents: (archive: ZipWriter<unknown>) => Promise<void>): Promise<void> {
  const output = fs.createWriteStream(destination, { mode: 0o600 });
  const archive = new ZipWriter(Writable.toWeb(output), {
    // Native Node >= 24 compression; sequential adds keep buffering bounded.
    useWebWorkers: false, useCompressionStream: true, bufferedWrite: false
  });

  try {
    await addContents(archive);
    await archive.close();
    await finished(output, { cleanup: true });
  } catch (error) {
    output.destroy();
    await finished(output, { cleanup: true }).catch(() => undefined);
    throw error;
  }
}
