import fs from "node:fs";
import path from "node:path";

/** The catalog format this TexLite can read; see the add-on's README. */
const SUPPORTED_CATALOG_VERSION = 1;
const MAX_FIGURE_FILE_BYTES = 16 * 1024 * 1024;

interface CatalogItem { tex: string; preview: string }
interface Catalog { version: number; items: CatalogItem[] }

export type TikzGalleryCatalogResult =
  | { status: "ok"; catalog: Catalog }
  | { status: "unavailable" }
  | { status: "incompatible" };

/** Check every component and read only the verified descriptor. A checkout
 * may replace a file or directory between any two filesystem operations. */
function readListed<T>(root: string, relative: string, read: (stat: fs.Stats, bytes: () => Buffer) => T): T | null {
  const segments = relative.split("/");
  if (segments.some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part) || /[\\:\0]|[. ]$/.test(part))) return null;
  try {
    let file = fs.realpathSync(root);
    for (const part of segments) {
      file = path.join(file, part);
      if (fs.lstatSync(file).isSymbolicLink()) return null;
    }
    const expected = fs.lstatSync(file);
    if (!expected.isFile() || expected.size > MAX_FIGURE_FILE_BYTES) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_FIGURE_FILE_BYTES || stat.dev !== expected.dev || stat.ino !== expected.ino
        || fs.realpathSync(file) !== file) return null;
      return read(stat, () => {
        const buffer = Buffer.allocUnsafe(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const bytes = fs.readSync(fd, buffer, length, buffer.length - length, null);
          if (!bytes) break;
          length += bytes;
        }
        if (length !== stat.size) throw new Error("Gallery file changed");
        return buffer.subarray(0, length);
      });
    } finally { fs.closeSync(fd); }
  } catch {
    return null;
  }
}

function isCatalog(value: unknown): value is Catalog {
  const catalog = value as Partial<Catalog> | null;
  return typeof catalog === "object" && catalog !== null && catalog.version === SUPPORTED_CATALOG_VERSION && Array.isArray(catalog.items)
    && catalog.items.every((item) => typeof item?.tex === "string" && typeof item.preview === "string");
}

/**
 * Reads the add-on an administrator placed on this host. The directory is a
 * whole repository, so only the files its catalog lists are ever exposed. It
 * is read per request (the parse is cached) so `git pull` needs no restart.
 */
export class TikzGalleryLibrary {
  private cached: { stamp: string; result: TikzGalleryCatalogResult; listed: Set<string> } | null = null;

  constructor(private readonly directory: string) {}

  private load() {
    return readListed(this.directory, "catalog.json", (stat, bytes) => {
      const stamp = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(":");
      if (this.cached?.stamp === stamp) return this.cached;
      const content = bytes();
      let parsed: unknown;
      try { parsed = JSON.parse(content.toString("utf8")); } catch { parsed = null; }
      const result: TikzGalleryCatalogResult = isCatalog(parsed) ? { status: "ok", catalog: parsed } : { status: "incompatible" };
      const listed = new Set(result.status === "ok" ? result.catalog.items.flatMap(({ tex, preview }) => [tex, preview]) : []);
      this.cached = { stamp, result, listed };
      return this.cached;
    }) ?? { result: { status: "unavailable" } as const, listed: new Set<string>() };
  }

  catalog(): TikzGalleryCatalogResult {
    return this.load().result;
  }

  /** The bytes of a figure source or preview the catalog lists, or null. */
  listedFile(relative: string): Buffer | null {
    if (!this.load().listed.has(relative) || !/\.(?:tex|svg)$/i.test(relative)) return null;
    return readListed(this.directory, relative, (_, bytes) => bytes());
  }
}
