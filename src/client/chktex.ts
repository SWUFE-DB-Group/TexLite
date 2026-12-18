import { ApiError, api } from "./api";
import { clientUuid } from "./uuid";
import { supportsChktexChecks } from "../shared/writingChecks";
import type { SpellCheckIssue } from "./spellCheck";
import { mergeWritingIssues } from "./writingIssues";

export interface RawChktexLint {
  line: number;
  column: number;
  length: number;
  number: number | null;
  message: string;
}

export class ChktexLintSupersededError extends Error {
  constructor() {
    super("A newer ChkTeX check replaced this request.");
    this.name = "ChktexLintSupersededError";
  }
}

export function isChktexLintSupersededError(error: unknown): error is ChktexLintSupersededError {
  return error instanceof ChktexLintSupersededError;
}

const chktexClientId = clientUuid();
let chktexSequence = 0;
const chktexResultCache = new Map<string, {
  projectId: string;
  path: string;
  source: string;
  issues: SpellCheckIssue[];
  expiresAt: number;
}>();
const maxCachedChktexResults = 12;
const chktexCacheTtlMs = 60_000;

export function clearChktexCache(projectId?: string): void {
  if (projectId === undefined) {
    chktexResultCache.clear();
    return;
  }
  for (const [key, entry] of chktexResultCache) {
    if (entry.projectId === projectId) chktexResultCache.delete(key);
  }
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function sourceCacheKey(projectId: string, path: string, source: string): string {
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${projectId}\u0000${path}\u0000${source.length}:${hash >>> 0}`;
}

function cachedChktexResult(projectId: string, path: string, source: string): SpellCheckIssue[] | null {
  const key = sourceCacheKey(projectId, path, source);
  const cached = chktexResultCache.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    chktexResultCache.delete(key);
    return null;
  }
  if (cached.projectId !== projectId || cached.path !== path || cached.source !== source) return null;
  chktexResultCache.delete(key);
  chktexResultCache.set(key, cached);
  return cached.issues;
}

function cacheChktexResult(projectId: string, path: string, source: string, issues: SpellCheckIssue[]): void {
  const now = Date.now();
  for (const [entryKey, entry] of chktexResultCache) {
    if (entry.expiresAt <= now) chktexResultCache.delete(entryKey);
  }
  const key = sourceCacheKey(projectId, path, source);
  chktexResultCache.delete(key);
  chktexResultCache.set(key, { projectId, path, source, issues, expiresAt: now + chktexCacheTtlMs });
  while (chktexResultCache.size > maxCachedChktexResults) {
    const oldest = chktexResultCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    chktexResultCache.delete(oldest);
  }
}

async function requestChktexLints(
  projectId: string,
  path: string,
  source: string,
  sequence: number,
  signal?: AbortSignal
): Promise<{ issues: RawChktexLint[]; disabled: boolean }> {
  try {
    const result = await api<{ issues: RawChktexLint[]; disabled?: boolean }>(`/api/projects/${projectId}/chktex`, {
      method: "POST",
      body: JSON.stringify({ path, source, clientId: chktexClientId, sequence }),
      signal
    });
    return { issues: result.issues, disabled: Boolean(result.disabled) };
  } catch (error) {
    if (error instanceof ApiError && error.code === "CHK_TEX_SUPERSEDED") throw new ChktexLintSupersededError();
    throw error;
  }
}

function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function utf8ByteOffsets(value: string): number[] | null {
  if (isAscii(value)) return null;
  // ChkTeX reports columns in UTF-8 bytes, while CodeMirror uses UTF-16
  // offsets. Keep a boundary for every byte and map an interior multibyte
  // position to the end of that code point (ChkTeX never intentionally points
  // into one). Compute byte widths via code-unit ranges without TextEncoder
  // allocations; lone surrogates map to 3 bytes (U+FFFD) to match TextEncoder.
  const offsets = [0];
  for (let index = 0; index < value.length;) {
    const code = value.charCodeAt(index);
    let byteLength: number;
    if (code <= 0x7f) {
      byteLength = 1;
      index += 1;
    } else if (code <= 0x7ff) {
      byteLength = 2;
      index += 1;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        byteLength = 4;
        index += 2;
      } else {
        byteLength = 3;
        index += 1;
      }
    } else {
      byteLength = 3;
      index += 1;
    }
    for (let byte = 0; byte < byteLength; byte += 1) offsets.push(index);
  }
  return offsets;
}

function lineStarts(source: string, maxLines: number): number[] {
  const starts = [0];
  let cursor = 0;
  while (starts.length <= maxLines) {
    const newline = source.indexOf("\n", cursor);
    if (newline === -1) break;
    cursor = newline + 1;
    starts.push(cursor);
  }
  return starts;
}

/** Convert ChkTeX's one-based line/column coordinates to CodeMirror offsets. */
export function mapChktexLints(source: string, lints: RawChktexLint[]): SpellCheckIssue[] {
  if (!lints.length) return [];
  let maxLine = 0;
  for (const lint of lints) {
    if (Number.isSafeInteger(lint.line) && lint.line > maxLine) maxLine = lint.line;
  }
  if (maxLine < 1) return [];
  const starts = lineStarts(source, maxLine);
  const lineOffsets = new Map<number, { start: number; line: string; offsets: number[] | null }>();
  const issues: SpellCheckIssue[] = [];
  for (const lint of lints) {
    const lineIndex = lint.line - 1;
    if (!Number.isSafeInteger(lineIndex) || lineIndex < 0 || lineIndex >= starts.length) continue;
    let mappedLine = lineOffsets.get(lineIndex);
    if (!mappedLine) {
      const start = starts[lineIndex] ?? 0;
      const nextStart = starts[lineIndex + 1];
      const lineEnd = nextStart !== undefined ? nextStart - 1 : source.length;
      const line = source.slice(start, lineEnd);
      mappedLine = { start, line, offsets: utf8ByteOffsets(line) };
      lineOffsets.set(lineIndex, mappedLine);
    }
    const { start, line, offsets } = mappedLine;
    const byteColumn = lint.column - 1;
    const byteCount = offsets ? offsets.length - 1 : line.length;
    // Ignore out-of-range coordinates rather than clamping them onto an
    // unrelated character (often the last line after a parser mismatch).
    if (!Number.isSafeInteger(byteColumn) || byteColumn < 0 || byteColumn >= byteCount) continue;
    const from = start + (offsets ? offsets[byteColumn] : byteColumn);
    const byteEnd = Math.min(byteCount, byteColumn + Math.max(1, lint.length));
    const to = start + (offsets ? (offsets[byteEnd] ?? line.length) : byteEnd);
    if (from >= source.length || to <= from) continue;
    const word = source.slice(from, Math.min(to, source.length));
    issues.push({
      from,
      to: Math.min(to, source.length),
      word,
      kind: "latex",
      message: lint.number === null ? `ChkTeX: ${lint.message}` : `ChkTeX ${lint.number}: ${lint.message}`,
      suggestions: []
    });
  }
  return mergeWritingIssues(issues);
}

export async function lintChktex(
  projectId: string,
  path: string,
  source: string,
  signal?: AbortSignal
): Promise<SpellCheckIssue[]> {
  if (!supportsChktexChecks(path)) return [];
  if (signal?.aborted) throw abortError(signal);
  const cached = cachedChktexResult(projectId, path, source);
  if (cached) return cached;
  const response = await requestChktexLints(projectId, path, source, ++chktexSequence, signal);
  // Do not cache an empty response returned while ChkTeX was disabled on the
  // server; re-enabling the project setting must trigger a fresh check.
  if (response.disabled) return [];
  const issues = mapChktexLints(source, response.issues);
  cacheChktexResult(projectId, path, source, issues);
  return issues;
}
