import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { isTextContent, resourceFileKind } from "../shared/fileTypes.js";
import { isDrawioFile } from "../shared/drawio.js";
import { PROJECT_SEARCH_MAX_MATCHES, type ProjectSearchOptions, type ProjectSearchRange, type ProjectSearchResult } from "../shared/projectSearch.js";
import { foldSearchQuery, foldSearchWhitespace } from "../shared/searchWhitespace.js";
import type { Config } from "./config.js";
import { maxCollaborativeFileBytes } from "./collaboration.js";
import { listProjectFilesAsync, resolveSourcePath } from "./files.js";

const maxFiles = 500;
const maxTotalBytes = 32 * 1024 * 1024;

/** Search and replacement validation must agree on exact source ranges. */
export function projectTextMatcher(options: ProjectSearchOptions) {
  const query = options.flexibleWhitespace ? foldSearchQuery(options.query) : null;
  // Keep the regex literal and bounded, even for a phrase with flexible whitespace.
  const literal = (query ?? options.query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = options.wholeWord ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
  const regex = new RegExp(pattern, options.caseSensitive ? "gu" : "giu");
  return function* (source: string): Iterable<ProjectSearchRange> {
    const folded = query === null ? null : foldSearchWhitespace(source);
    for (const match of (folded?.text ?? source).matchAll(regex)) {
      const end = match.index + match[0].length;
      yield folded ? { from: folded.sourceOffset(match.index), to: folded.sourceOffset(end) } : { from: match.index, to: end };
    }
  };
}

/** The caller holds a consistent-read barrier so collaborative buffers are flushed first. */
export async function searchProject(config: Config, projectId: string, options: ProjectSearchOptions): Promise<ProjectSearchResult> {
  const candidates = (await listProjectFilesAsync(config, projectId))
    .filter((entry) => entry.type === "file" && resourceFileKind(entry.path) === "text" && !isDrawioFile(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path));
  const result: ProjectSearchResult = { matches: [], limited: candidates.length > maxFiles };
  const findMatches = projectTextMatcher(options);
  const fileLimit = Math.min(maxCollaborativeFileBytes(config), maxTotalBytes);
  let totalBytes = 0;
  for (const entry of candidates.slice(0, maxFiles)) {
    if ((entry.size ?? 0) > fileLimit || totalBytes + (entry.size ?? 0) > maxTotalBytes) { result.limited = true; continue; }
    let bytes: Buffer;
    try { bytes = await fs.readFile(resolveSourcePath(config, projectId, entry.path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      result.limited = true;
      continue;
    }
    totalBytes += bytes.length;
    if (bytes.length > fileLimit || totalBytes > maxTotalBytes) { result.limited = true; continue; }
    if (!isTextContent(bytes)) continue;
    const content = bytes.toString("utf8");
    const sourceHash = createHash("sha256").update(content, "utf8").digest("hex");
    const lineBreaks = /\r\n?|\n/g;
    let line = 1, lineStart = 0, nextBreak = lineBreaks.exec(content);
    for (const { from, to } of findMatches(content)) {
      if (result.matches.length >= PROJECT_SEARCH_MAX_MATCHES) { result.limited = true; return result; }
      while (nextBreak && nextBreak.index + nextBreak[0].length <= from) {
        line++; lineStart = lineBreaks.lastIndex; nextBreak = lineBreaks.exec(content);
      }
      const before = (from - lineStart > 80 ? "…" : "") + content.slice(Math.max(lineStart, from - 80), from);
      const after = content.slice(to, to + 101);
      const afterBreak = after.search(/[\r\n]/);
      const suffix = afterBreak >= 0 ? after.slice(0, afterBreak) : after.slice(0, 100) + (after.length > 100 ? "…" : "");
      const original = content.slice(from, to);
      const previewTruncated = original.length > 320 || original.split(/\r\n?|\n/, 5).length > 4;
      const excerpt = previewTruncated ? original.replace(/\s+/g, (run) => run.length > 1 || /[\r\n]/.test(run) ? " … " : " ") : original;
      const marked = excerpt.length > 320 ? excerpt.slice(0, 150) + "…" + excerpt.slice(-150) : excerpt;
      result.matches.push({ path: entry.path, line, column: from - lineStart + 1, sourceHash, from, to,
        preview: before + marked + suffix, matchStart: before.length, matchEnd: before.length + marked.length,
        ...(previewTruncated && { previewTruncated }) });
    }
  }
  return result;
}
