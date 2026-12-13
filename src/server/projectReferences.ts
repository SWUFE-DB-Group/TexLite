import fs from "node:fs";
import type { Config } from "./config.js";
import { BoundedExpiringCache } from "./boundedExpiringCache.js";
import { listProjectFilesAsync, resolveSourcePath, sourceRoot } from "./files.js";
import { isCollaborativeTextFile, maxCollaborativeFileBytes } from "./collaboration.js";
import { isTextContent } from "../shared/fileTypes.js";
import {
  findLatexReferenceDefinitions, type LatexReferenceDefinition,
  lineAndColumnAt,
  type LatexReferenceKind
} from "../shared/latexReferences.js";
import {
  documentSourceOrder,
  documentSourceTraversal,
  latexDocumentDirectives,
  latexPathLookup,
  resolveProjectReferencePath,
  uniqueProjectPaths,
  type LatexDocumentDirectives
} from "./latexDocumentGraph.js";

export interface ProjectReferenceTarget {
  path: string;
  line: number;
  column: number;
  kind: LatexReferenceKind;
  source: LatexReferenceDefinition["source"];
  /**
   * Opaque version of the file that contains the definition. It changes
   * whenever that file's size or modification time does, so a client may reuse
   * data derived from the file for exactly as long as the value is unchanged.
   * Absent when the file's metadata is unknown: derived data must not be reused.
   */
  revision?: string;
}

export interface ProjectReferenceLookupOptions {
  /**
   * The file in which the user clicked. It has priority for local labels and
   * in-file bibliography entries.
   */
  preferredPath?: string;
  /**
   * The LaTeX root currently selected by this user. Its input graph and
   * declared bibliography resources define citation lookup precedence.
   */
  mainFile?: string;
}

const definitionExtensions = /\.(?:tex|sty|cls)$/i;
const texExtension = /\.tex$/i;
const bibExtension = /\.bib$/i;
const MAX_REFERENCE_KEY_LENGTH = 512;
const MAX_PROJECT_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;

interface CachedSource {
  revision: string;
  source: string;
  directives: LatexDocumentDirectives;
  bytes: number;
}

// Hover and navigation can resolve many keys from one project in quick
// succession. Cache individual sources within the project's byte budget.
// The caller's roots only decide which cached files to traverse.
const sourceCache = new BoundedExpiringCache<ReadonlyMap<string, CachedSource>>({
  ttlMs: 15_000,
  maxEntries: 16,
  maxEntryBytes: MAX_PROJECT_SOURCE_CACHE_BYTES,
  maxBytes: 32 * 1024 * 1024
});

interface BibliographyIndex {
  revision: string;
  /** First definition of each key, as navigation resolves duplicates. */
  locations: Map<string, { line: number; column: number }>;
}

// A .bib file can be several megabytes and every hover re-resolves its key.
// Keep only a key -> location index per file revision, not the content, so an
// unchanged bibliography is neither re-read nor re-scanned. Validity comes
// from the revision; the sliding lifetime only frees indexes nobody uses.
const bibliographyIndexCache = new BoundedExpiringCache<BibliographyIndex>({
  ttlMs: 5 * 60_000,
  refreshOnHit: true,
  maxEntries: 64,
  maxEntryBytes: 4 * 1024 * 1024,
  maxBytes: 16 * 1024 * 1024
});

/** Resident size of the source-snapshot cache, for diagnostics and tests. */
export function projectReferenceCacheStats(): { projects: number; bytes: number } {
  const { entries, bytes } = sourceCache.stats();
  return { projects: entries, bytes };
}

/** Resident size of the per-file bibliography index cache, for diagnostics and tests. */
export function bibliographyIndexCacheStats(): { files: number; bytes: number } {
  const { entries, bytes } = bibliographyIndexCache.stats();
  return { files: entries, bytes };
}

export function validReferenceKey(value: unknown): value is string {
  return typeof value === "string"
    && value.trim().length > 0
    && value.trim().length <= MAX_REFERENCE_KEY_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function fileRevision({ size, mtimeMs }: { size?: number; mtimeMs?: number }): string {
  return size === undefined || mtimeMs === undefined ? "" : `${size}:${mtimeMs}`;
}

/**
 * Resolve a source-level citation, label, or named hyperlink target.
 *
 * A document's own input graph and declared bibliography files are checked
 * before unrelated files in the project. This keeps a stale \bibitem in an
 * archive or template from shadowing the bibliography used by the selected
 * main document.
 */
export async function resolveProjectReference(
  config: Config,
  projectId: string,
  kind: LatexReferenceKind,
  keyInput: string,
  lookup: ProjectReferenceLookupOptions = {}
): Promise<ProjectReferenceTarget | null> {
  const key = keyInput.trim();
  const files = (await listProjectFilesAsync(config, projectId)).filter((entry) => entry.type === "file");
  const sourceEntries = files.filter((entry) => !bibExtension.test(entry.path) && isCollaborativeTextFile(entry.path)
    && (entry.size ?? 0) <= maxCollaborativeFileBytes(config));
  const bibEntries = files.filter((entry) => bibExtension.test(entry.path));
  const requestedMain = lookup.mainFile && texExtension.test(lookup.mainFile) ? lookup.mainFile : "";
  const requestedPreferred = lookup.preferredPath ?? "";
  const { contents: sourceContents, directives: sourceDirectives } =
    await projectSourceSnapshot(config, projectId, sourceEntries, [requestedMain, requestedPreferred]);
  const sourcePaths = [...sourceContents.keys()].filter((entryPath) => definitionExtensions.test(entryPath))
    .sort((left, right) => left.localeCompare(right));
  const bibPaths = bibEntries.map((entry) => entry.path).sort((left, right) => left.localeCompare(right));
  // Without both size and mtime there is no trustworthy version; an empty
  // revision is omitted from the target and disables server-side caching.
  const revisions = new Map(files.map((entry) => [entry.path, fileRevision(entry)]));

  const preferredPath = sourceContents.has(requestedPreferred) ? requestedPreferred : "";
  const documentSources = documentSourceOrder(sourceDirectives, requestedMain);
  const prioritizedSources = uniqueProjectPaths([
    preferredPath,
    ...documentSources,
    ...(!documentSources.includes(preferredPath) ? documentSourceOrder(sourceDirectives, preferredPath) : [])
  ]);

  const orderedPaths = kind === "citation"
    ? citationLookupOrder(sourceDirectives, prioritizedSources, bibPaths, sourcePaths)
    : uniqueProjectPaths([...prioritizedSources, ...sourcePaths]);

  for (const entryPath of orderedPaths) {
    const revision = revisions.get(entryPath) ?? "";
    if (bibExtension.test(entryPath) && !sourceContents.has(entryPath)) {
      if (kind !== "citation") continue;
      const location = (await bibliographyIndex(config, projectId, entryPath, revision))?.get(key);
      if (!location) continue;
      return { path: entryPath, ...location, kind, source: "bibtex", ...(revision ? { revision } : {}) };
    }
    const source = sourceContents.get(entryPath);
    if (source === undefined) continue;
    const definition = findLatexReferenceDefinitions(source, kind)
      .find((candidate) => candidate.key === key);
    if (!definition) continue;
    const location = lineAndColumnAt(source, definition.targetFrom);
    return { path: entryPath, ...location, kind, source: definition.source, ...(revision ? { revision } : {}) };
  }
  return null;
}

async function projectSourceSnapshot(
  config: Config,
  projectId: string,
  entries: ReadonlyArray<{ path: string; size?: number; mtimeMs?: number }>,
  roots: readonly string[]
): Promise<{ contents: Map<string, string>; directives: Map<string, LatexDocumentDirectives> }> {
  const cacheKey = sourceRoot(config, projectId);
  const previous = sourceCache.get(cacheKey);
  const revisions = new Map(entries.map(entry => [entry.path, fileRevision(entry)]));
  const paths = [...revisions.keys()];
  const primaryPaths = paths.filter((entryPath) => definitionExtensions.test(entryPath));
  const contents = new Map<string, string>();
  const directives = new Map<string, LatexDocumentDirectives>();
  const loaded = new Map<string, CachedSource>();
  const traversed = new Set<string>();
  const attempted = new Set<string>();
  const load = async (entryPath: string) => {
    if (attempted.has(entryPath)) return;
    attempted.add(entryPath);
    const revision = revisions.get(entryPath) ?? "";
    let file = previous?.get(entryPath);
    if (!revision || file?.revision !== revision) {
      const source = await readProjectFile(config, projectId, entryPath, true);
      if (source === null) return;
      file = { revision, source, directives: latexDocumentDirectives(source), bytes: Buffer.byteLength(source, "utf8") };
    }
    contents.set(entryPath, file.source);
    directives.set(entryPath, file.directives);
    if (revision) loaded.set(entryPath, file);
  };
  await Promise.all(primaryPaths.map(load));
  // Only explicitly included or opened auxiliary text belongs in a lookup,
  // even if another user's lookup has loaded it into the shared cache.
  for (const root of uniqueProjectPaths(roots)) {
    const traversal = documentSourceTraversal(revisions, root);
    for (let next = traversal.next(); !next.done;) {
      const entryPath = next.value;
      await load(entryPath);
      traversed.add(entryPath);
      next = traversal.next(directives.get(entryPath));
    }
  }
  // Rebase on the current cache so concurrent lookups of different roots
  // retain one another's files, provided their revisions are still usable.
  const latest = sourceCache.get(cacheKey);
  const retained = new Map<string, CachedSource>();
  let bytes = 0;
  const retain = (entryPath: string, file: CachedSource) => {
    if (retained.has(entryPath) || revisions.get(entryPath) !== file.revision
      || bytes + file.bytes > MAX_PROJECT_SOURCE_CACHE_BYTES) return;
    retained.set(entryPath, file);
    bytes += file.bytes;
  };
  // Prioritize this lookup's document graph, then its fallback sources.
  // Only carry over other users' sources when there is room for them.
  for (const entryPath of traversed) {
    const file = loaded.get(entryPath);
    if (file) retain(entryPath, file);
  }
  for (const [entryPath, file] of loaded) retain(entryPath, file);
  for (const [entryPath, file] of latest ?? []) retain(entryPath, file);
  if (!retained.size && latest) sourceCache.delete(cacheKey);
  else if (retained.size && (latest?.size !== retained.size
    || [...retained].some(([entryPath, file]) => latest.get(entryPath) !== file))) {
    sourceCache.set(cacheKey, retained, bytes);
  }
  return { contents, directives };
}

/**
 * Key -> location index of one .bib file, reused while its revision is
 * unchanged. Returns null when the file has disappeared.
 */
async function bibliographyIndex(
  config: Config,
  projectId: string,
  entryPath: string,
  revision: string
): Promise<BibliographyIndex["locations"] | null> {
  const cacheKey = `${projectId}\0${entryPath}`;
  if (revision) {
    const cached = bibliographyIndexCache.get(cacheKey);
    if (cached?.revision === revision) return cached.locations;
  }
  const source = await readProjectFile(config, projectId, entryPath);
  if (source === null) {
    bibliographyIndexCache.delete(cacheKey);
    return null;
  }
  const locations: BibliographyIndex["locations"] = new Map();
  let bytes = 0;
  // Definitions arrive in source order, so one forward pass yields every line
  // and column instead of rescanning from the start for each entry.
  let line = 1;
  let lineStart = 0;
  let scanned = 0;
  for (const definition of findLatexReferenceDefinitions(source, "citation", true)) {
    if (locations.has(definition.key)) continue;
    let location: { line: number; column: number };
    if (definition.targetFrom < scanned) {
      location = lineAndColumnAt(source, definition.targetFrom);
    } else {
      const target = Math.min(definition.targetFrom, source.length);
      for (; scanned < target; scanned += 1) {
        if (source.charCodeAt(scanned) !== 10) continue;
        line += 1;
        lineStart = scanned + 1;
      }
      location = { line, column: target - lineStart + 1 };
    }
    locations.set(definition.key, location);
    bytes += definition.key.length * 2 + 64;
  }
  if (revision) bibliographyIndexCache.set(cacheKey, { revision, locations }, bytes);
  return locations;
}

async function readProjectFile(config: Config, projectId: string, entryPath: string, validateText = false): Promise<string | null> {
  try {
    const filename = resolveSourcePath(config, projectId, entryPath);
    if (!validateText) return await fs.promises.readFile(filename, "utf8");
    const bytes = await fs.promises.readFile(filename);
    return bytes.length <= maxCollaborativeFileBytes(config) && isTextContent(bytes) ? bytes.toString("utf8") : null;
  } catch (error) {
    // A concurrent file deletion is harmless for navigation. The project
    // mutation barrier prevents partial writes; simply continue to the next
    // possible definition when a file has disappeared.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function citationLookupOrder(
  sourceDirectives: ReadonlyMap<string, LatexDocumentDirectives>,
  documentSources: readonly string[],
  bibPaths: readonly string[],
  sourcePaths: readonly string[]
): string[] {
  // Callers without a selected root retain the conservative legacy behavior:
  // prefer in-source thebibliography entries before standalone .bib files.
  if (documentSources.length === 0) return uniqueProjectPaths([...sourcePaths, ...bibPaths]);
  const lookup = latexPathLookup(new Set(bibPaths));
  const declaredBibliographies: string[] = [];
  for (const sourcePath of documentSources) {
    const directives = sourceDirectives.get(sourcePath);
    if (!directives) continue;
    for (const bibliography of directives.bibliographies) {
      const resolved = resolveProjectReferencePath(
        bibliography,
        sourcePath,
        ".bib",
        lookup,
        "project-root-then-source-file"
      );
      if (resolved) declaredBibliographies.push(resolved);
    }
  }
  return uniqueProjectPaths([
    ...documentSources,
    ...declaredBibliographies,
    ...bibPaths,
    ...sourcePaths
  ]);
}
