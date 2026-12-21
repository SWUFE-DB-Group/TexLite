import { createHash, randomUUID } from "node:crypto";
import type { DatabaseConnection } from "./db.js";
import { CONFIG_DEFAULTS } from "./config.js";
import { escapeGlobPattern, safeRelativePath } from "./files.js";
import type { AgentChange } from "../shared/agentProtocol.js";
import { collectAgentChanges, type AgentChangeStep } from "./agentChanges.js";
import { diskText, editorText } from "./sourceLines.js";
import type { SelectionHistoryAuthor, SelectionHistoryEntry, SelectionHistoryResult } from "../shared/historyProtocol.js";
export type { SelectionHistoryAuthor, SelectionHistoryEntry, SelectionHistoryResult } from "../shared/historyProtocol.js";

/**
 * An edit step is deliberately smaller than a recovery snapshot. It describes
 * only positional replacements in one source revision, which is enough to
 * map a current selection backwards through the saved collaboration stream.
 */
export type EditHistoryKind = "edit" | "format";

export interface EditHistorySpan {
  beforeStart: number;
  beforeEnd: number;
  afterStart: number;
  afterEnd: number;
  deletedLength: number;
  insertedLength: number;
  /** Historical field names: new records store complete replacement text. */
  deletedPreview: string;
  insertedPreview: string;
  /** Only older, lossy records may be truncated. */
  truncated: boolean;
}

/** Store reversible replacements; only selection-history presentation is shortened. */
export function createEditHistorySpan(beforeStart: number, afterStart: number, deleted: string, inserted: string): EditHistorySpan {
  return {
    beforeStart, beforeEnd: beforeStart + deleted.length,
    afterStart, afterEnd: afterStart + inserted.length,
    deletedLength: deleted.length, insertedLength: inserted.length,
    deletedPreview: deleted, insertedPreview: inserted, truncated: false
  };
}

export interface EditHistoryStep {
  beforeHash: string;
  afterHash: string;
  createdAt: string;
  spans: EditHistorySpan[];
}

/** Input supplied by the live Yjs room after its corresponding source write succeeds. */
export interface EditHistorySegmentInput {
  filePath: string;
  authorId: string;
  kind: EditHistoryKind;
  /**
   * The edit was written by a coding agent on behalf of `authorId`. A segment
   * is never shared by agent and direct edits, so this is exact per segment.
   */
  hasAgent?: boolean;
  /** This source was removed while the edit was in the retry queue. */
  agentReviewRetired?: boolean;
  beforeHash: string;
  afterHash: string;
  createdAt: string;
  updatedAt: string;
  steps: EditHistoryStep[];
}

interface EditHistoryRow {
  id: string;
  project_id: string;
  file_path: string;
  author_id: string | null;
  kind: EditHistoryKind;
  has_agent: number;
  before_hash: string;
  after_hash: string;
  steps_json: string;
  created_at: string;
  updated_at: string;
  author_username: string | null;
  author_name: string | null;
  author_avatar_style: string | null;
}

/** Agent-change mapping walks at most this many of a file's newest segments. */
const MAX_AGENT_CHANGE_CHAIN_SEGMENTS = 2_000;
/** Files whose mapped agent changes stay in memory between requests. */
const MAX_CACHED_AGENT_CHANGE_FILES = 64;
const DEFAULT_RESULT_LIMIT = 60;
/** Entries a "load older" request may skip; the walk itself is bounded by retention. */
export const MAX_SELECTION_HISTORY_OFFSET = 10_000;
/** Edits separated by at most this pause belong to one displayed entry. */
const EDIT_SESSION_GAP_MS = 5 * 60 * 1_000;
/** A long continuous session is still split, so earlier states stay visible. */
const MAX_EDIT_ENTRY_SPAN_MS = 30 * 60 * 1_000;
const MAX_PASSAGE_PREVIEW_CHARS = 6_000;
export const DEFAULT_EDIT_HISTORY_MAX_STORAGE_BYTES = CONFIG_DEFAULTS.editHistoryMaxStorageMB * 1024 * 1024;

interface StoredSegment {
  segment: EditHistorySegmentInput;
  stepsJson: string;
  stepsBytes: number;
}

interface SegmentStorageRow {
  id: string;
  file_path: string;
  after_hash: string;
  updated_at: string;
  steps_bytes: number;
}

interface PassageState {
  range: TextRange;
  text: string;
  exact: boolean;
}

interface OpenSelectionHistoryEntry extends SelectionHistoryEntry {
  authorKeys: Set<string>;
}

function verifiedSteps(row: Pick<EditHistoryRow, "steps_json" | "before_hash" | "after_hash">): EditHistoryStep[] | undefined {
  const steps = parseSteps(row.steps_json);
  if (steps[0]?.beforeHash !== row.before_hash || steps.at(-1)?.afterHash !== row.after_hash ||
    steps.some((step, i) => i > 0 && steps[i - 1].afterHash !== step.beforeHash)) return;
  return steps;
}

/** Reconstruct whole revisions lazily, only across a verified legacy boundary. */
class LegacyLineHistory {
  private readonly newer: EditHistoryStep[] = [];
  private raw: string | undefined;
  private budget = 32 * 1024 * 1024;
  private newerCost = 0;

  constructor(private readonly diskSource?: string) {}

  private undo(source: string, step: EditHistoryStep): string | undefined {
    this.budget -= source.length + 1;
    if (this.budget < 0) return;
    const parts: string[] = [];
    let from = 0;
    let shift = 0;
    for (const span of step.spans) {
      if (span.truncated || span.afterStart < from || span.afterEnd > source.length ||
        span.beforeStart !== span.afterStart + shift ||
        span.deletedPreview.length !== span.deletedLength || source.slice(span.afterStart, span.afterEnd) !== span.insertedPreview) return;
      parts.push(source.slice(from, span.afterStart), span.deletedPreview);
      from = span.afterEnd;
      shift += span.deletedLength - span.insertedLength;
    }
    parts.push(source.slice(from));
    const before = parts.join("");
    return hashText(before) === step.beforeHash ? before : undefined;
  }

  map(steps: EditHistoryStep[], expected: string): EditHistoryStep[] | undefined {
    if (this.raw === undefined && steps.at(-1)!.afterHash === expected &&
      (this.diskSource === undefined || !steps.some(hasLegacySeparators))) {
      if (this.diskSource !== undefined && this.newerCost <= this.budget) {
        for (let i = steps.length - 1; i >= 0 && this.newerCost <= this.budget; i--) {
          const step = steps[i];
          this.newerCost += this.diskSource.length + 1 + step.spans.reduce((total, span) =>
            total + span.deletedLength + span.insertedLength, 0);
          if (this.newerCost <= this.budget) this.newer.push(step);
        }
      }
      return steps;
    }
    if (this.diskSource === undefined || this.newerCost > this.budget) return;
    let raw = this.raw ?? this.diskSource;
    if (this.raw === undefined) {
      for (const step of this.newer) {
        const before = this.undo(editorText(raw), step);
        if (before === undefined) return;
        raw = diskText(before, raw);
      }
      this.newer.length = 0;
      this.newerCost = 0;
    }
    const mapped: EditHistoryStep[] = [];
    for (const step of steps.slice().reverse()) {
      const normalized = editorText(raw);
      if (step.afterHash === hashText(normalized) && !hasLegacySeparators(step)) {
        const before = this.undo(normalized, step);
        if (before === undefined) return;
        raw = diskText(before, raw);
        mapped.push(step);
        continue;
      }
      const after = [raw, normalized, normalized.replaceAll("\n", "\r\n"), normalized.replaceAll("\n", "\r")]
        .find(candidate => hashText(candidate) === step.afterHash);
      if (after === undefined) return;
      const before = this.undo(after, step);
      if (before === undefined) return;
      const beforeOffset = normalizedOffsetReader(before);
      const afterOffset = normalizedOffsetReader(after);
      const spans: EditHistorySpan[] = [];
      for (const span of step.spans) {
        const start = beforeOffset(span.beforeStart), end = beforeOffset(span.beforeEnd);
        const nextStart = afterOffset(span.afterStart), nextEnd = afterOffset(span.afterEnd);
        if (start === undefined || end === undefined || nextStart === undefined || nextEnd === undefined) return;
        const deleted = editorText(span.deletedPreview), inserted = editorText(span.insertedPreview);
        if (end - start !== deleted.length || nextEnd - nextStart !== inserted.length) return;
        if (deleted !== inserted) spans.push(createEditHistorySpan(start, nextStart, deleted, inserted));
      }
      mapped.push({ ...step, beforeHash: hashText(editorText(before)), afterHash: hashText(normalized), spans });
      raw = before;
    }
    this.raw = raw;
    return mapped.reverse();
  }

  rawHash(): string | undefined {
    return this.raw === undefined ? undefined : hashText(this.raw);
  }
}

function hasLegacySeparators(step: EditHistoryStep): boolean {
  return step.spans.some(span => span.deletedPreview.includes("\r") || span.insertedPreview.includes("\r"));
}

function normalizedOffsetReader(source: string) {
  const breaks = source.matchAll(/\r\n/g);
  let next = breaks.next().value;
  let removed = 0;
  return (offset: number) => {
    while (next && next.index + 2 <= offset) {
      removed++;
      next = breaks.next().value;
    }
    return next && next.index + 1 === offset ? undefined : offset - removed;
  };
}

/**
 * Stores author-isolated collaboration edits independently from retained
 * project snapshots. A segment is a short, contiguous run from one user and
 * one file; its steps remain ordered so selection mapping remains exact.
 */
export class ProjectEditHistoryService {
  private readonly maxStorageBytes: number;
  private readonly agentChangeCache = new Map<string, { signature: string; changes: AgentChange[] }>();

  constructor(
    private readonly db: DatabaseConnection,
    maxStorageBytes = DEFAULT_EDIT_HISTORY_MAX_STORAGE_BYTES,
    private readonly maxSegments: number = CONFIG_DEFAULTS.editHistoryMaxSegments
  ) {
    this.maxStorageBytes = normalizeStorageLimit(maxStorageBytes);
  }

  record(projectId: string, inputs: readonly EditHistorySegmentInput[]): void {
    // These records are produced by our Yjs rooms, not supplied by an API.
    // Reject a broken batch before writing anything so the caller can report
    // the history failure instead of silently accepting a partial edit chain.
    const validated = inputs.map(validateSegment);
    if (!validated.length) return;
    const segments: StoredSegment[] = [];
    const skipped: EditHistorySegmentInput[] = [];
    for (const segment of validated) {
      const stepsJson = JSON.stringify(segment.steps);
      const stepsBytes = Buffer.byteLength(stepsJson, "utf8");
      // A single oversized burst would make the quota ineffective. Dropping it
      // creates an explicit, safe history boundary rather than retaining a
      // partial delta that could misattribute an older selection.
      if (stepsBytes > this.maxStorageBytes) skipped.push(segment);
      else segments.push({ segment, stepsJson, stepsBytes });
    }
    // Resolve each author at insertion, including retries after account deletion.
    // This matches ON DELETE SET NULL for segments that were already recorded.
    const insert = this.db.prepare(`INSERT INTO project_edit_segments
      (id, project_id, file_path, author_id, kind, has_agent, before_hash, after_hash, steps_json, created_at, updated_at, steps_bytes, agent_review_retired)
      VALUES (?, ?, ?, (SELECT id FROM users WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.transaction(() => {
      for (const { segment, stepsJson, stepsBytes } of segments) {
        insert.run(
          randomUUID(), projectId, segment.filePath, segment.authorId, segment.kind, segment.hasAgent ? 1 : 0,
          segment.beforeHash, segment.afterHash, stepsJson, segment.createdAt, segment.updatedAt, stepsBytes, segment.agentReviewRetired ? 1 : 0
        );
      }
      for (const segment of skipped) this.recordRetentionBoundary(projectId, segment.filePath, segment.afterHash, segment.updatedAt);
      this.prune(projectId);
    })();
  }

  /** Logical edit payload; shared SQLite pages and indexes are not included. */
  stats(projectId: string): { segmentCount: number; payloadBytes: number; maxStorageBytes: number } {
    const row = this.db.prepare(`SELECT COUNT(*) AS segmentCount,
      COALESCE(SUM(steps_bytes), 0) AS payloadBytes
      FROM project_edit_segments WHERE project_id = ?`).get(projectId) as { segmentCount: number; payloadBytes: number };
    return { ...row, maxStorageBytes: this.maxStorageBytes };
  }

  clear(projectId: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM project_edit_segments WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM project_edit_history_boundaries WHERE project_id = ?").run(projectId);
    })();
  }

  /** Keep historical attribution but never apply these review marks to a new file at the same path. */
  retireAgentReviewPaths(projectId: string, filePath: string): Set<string> {
    const withinPath = "project_id = ? AND agent_review_retired = 0 AND (file_path = ? OR file_path GLOB ?)";
    const pathArgs = [projectId, filePath, `${escapeGlobPattern(filePath)}/*`];
    return this.db.transaction(() => {
      const authors = this.db.prepare(`SELECT DISTINCT author_id FROM project_edit_segments
        WHERE ${withinPath} AND has_agent = 1 AND author_id IS NOT NULL`).all(...pathArgs) as Array<{ author_id: string }>;
      this.db.prepare(`UPDATE project_edit_segments SET agent_review_retired = 1 WHERE ${withinPath}`).run(...pathArgs);
      return new Set(authors.map((row) => row.author_id));
    })();
  }

  /** Apply a changed storage setting to retained records during startup. */
  enforceRetention(projectId: string): void {
    this.db.transaction(() => this.prune(projectId))();
  }

  /** Keep the newest contiguous suffix within both record and payload limits. */
  private prune(projectId: string): void {
    // This runs on every saved edit batch. Removing the oldest records until
    // both limits hold keeps exactly that suffix, and reads only the records
    // being removed instead of sorting the project's whole history.
    const totals = this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(MAX(steps_bytes, 0)), 0) AS bytes
      FROM project_edit_segments WHERE project_id = ?`).get(projectId) as { count: number; bytes: number };
    let excessCount = totals.count - this.maxSegments;
    let excessBytes = totals.bytes - this.maxStorageBytes;
    if (excessCount <= 0 && excessBytes <= 0) return;
    const discarded: SegmentStorageRow[] = [];
    for (const row of this.db.prepare(`SELECT id, file_path, after_hash, updated_at, steps_bytes
      FROM project_edit_segments WHERE project_id = ?
      ORDER BY updated_at ASC, rowid ASC`).iterate(projectId) as IterableIterator<SegmentStorageRow>) {
      if (excessCount <= 0 && excessBytes <= 0) break;
      discarded.push(row);
      excessCount -= 1;
      excessBytes -= Math.max(0, Number(row.steps_bytes) || 0);
    }
    const remove = this.db.prepare("DELETE FROM project_edit_segments WHERE id = ?");
    const boundaryFiles = new Set<string>();
    // The newest removed record of a source file is precisely where a
    // backward selection map must stop.
    for (const row of [...discarded].reverse()) {
      if (!boundaryFiles.has(row.file_path)) {
        boundaryFiles.add(row.file_path);
        this.recordRetentionBoundary(projectId, row.file_path, row.after_hash, row.updated_at);
      }
      remove.run(row.id);
    }
  }

  private recordRetentionBoundary(projectId: string, filePath: string, afterHash: string, updatedAt: string): void {
    this.db.prepare(`INSERT INTO project_edit_history_boundaries (project_id, file_path, after_hash, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, file_path) DO UPDATE SET after_hash = excluded.after_hash, updated_at = excluded.updated_at`)
      .run(projectId, filePath, afterHash, updatedAt);
  }

  selectionHistory(
    projectId: string,
    filePathInput: string,
    currentSource: string,
    startInput: number,
    endInput: number,
    resultLimit = DEFAULT_RESULT_LIMIT,
    /**
     * Entries the caller already shows. The passage can only be reconstructed
     * by walking back from the current source, so a later page walks again
     * and returns the entries after these.
     */
    offsetInput = 0,
    diskSource?: string
  ): SelectionHistoryResult {
    const filePath = safeRelativePath(filePathInput);
    const start = clamp(Math.min(startInput, endInput), 0, currentSource.length);
    const end = clamp(Math.max(startInput, endInput), start, currentSource.length);
    // Stream retained rows instead of loading every replacement payload into
    // an array. Stop as soon as the requested display windows are complete;
    // retention count and query memory usage must not be coupled.
    const rows = this.db.prepare(`SELECT segment.*, user.username AS author_username, user.display_name AS author_name, user.avatar_style AS author_avatar_style
      FROM project_edit_segments segment LEFT JOIN users user ON user.id = segment.author_id
      WHERE segment.project_id = ? AND segment.file_path = ?
      ORDER BY segment.updated_at DESC, segment.rowid DESC`)
      .iterate(projectId, filePath) as IterableIterator<EditHistoryRow>;

    const entries: SelectionHistoryEntry[] = [];
    let passage: PassageState = {
      range: { start, end },
      text: currentSource.slice(start, end),
      exact: true
    };
    let openEntry: OpenSelectionHistoryEntry | null = null;
    let expectedHash = hashText(currentSource);
    const legacy = new LegacyLineHistory(diskSource);
    let chainComplete = true;
    let exhaustedRows = true;
    let baseline: SelectionHistoryResult["baseline"] = null;
    const offset = clamp(offsetInput, 0, MAX_SELECTION_HISTORY_OFFSET);
    const limit = offset + clamp(resultLimit, 1, DEFAULT_RESULT_LIMIT);

    for (const row of rows) {
      // A direct file replacement, restoration, import, or retained-history
      // pruning can intentionally create a gap. Never guess across it: doing
      // so would attribute someone else's text to the wrong user.
      const stored = verifiedSteps(row);
      const steps = stored && legacy.map(stored, expectedHash);
      if (!steps) {
        chainComplete = false;
        break;
      }
      let relevant = false;
      let valid = true;
      const afterPassage = passage;
      const afterHash = expectedHash;
      for (let index = steps.length - 1; index >= 0; index -= 1) {
        const step = steps[index];
        if (step.afterHash !== expectedHash) {
          valid = false;
          break;
        }
        const beforeRange = mapRangeBackward(passage.range, step.spans);
        const relevantSpans = step.spans.filter((span) => spanIntersectsRange(span, passage.range, beforeRange));
        if (relevantSpans.length) relevant = true;
        passage = undoPassage(passage, beforeRange, relevantSpans);
        expectedHash = step.beforeHash;
      }
      if (!valid) {
        passage = afterPassage;
        expectedHash = afterHash;
        chainComplete = false;
        break;
      }
      if (relevant) {
        if (openEntry && canMergeIntoEntry(openEntry, row)) {
          mergeSelectionHistoryEntry(openEntry, row, "session");
        } else if (openEntry && hasSameSelectionContent(openEntry, afterPassage)) {
          mergeSelectionHistoryEntry(openEntry, row, "same-text");
        } else {
          if (openEntry) {
            entries.push(stripEntryMetadata(openEntry));
            if (entries.length >= limit) {
              const preview = previewPassage(afterPassage.exact ? afterPassage.text : null);
              baseline = { content: preview.text, contentTruncated: preview.truncated };
              exhaustedRows = false;
              break;
            }
          }
          openEntry = createSelectionHistoryEntry(row, afterPassage);
        }
      }
    }
    if (openEntry && entries.length < limit) entries.push(stripEntryMetadata(openEntry));
    const legacyBoundary = legacy.rawHash();
    if (chainComplete && exhaustedRows && (this.reachedRetentionBoundary(projectId, filePath, expectedHash)
      || (legacyBoundary !== undefined && this.reachedRetentionBoundary(projectId, filePath, legacyBoundary)))) {
      chainComplete = false;
    }
    if (exhaustedRows && entries.length) {
      const preview = previewPassage(passage.exact ? passage.text : null);
      baseline = { content: preview.text, contentTruncated: preview.truncated };
    }
    return { entries: entries.slice(offset), baseline, hasMore: !exhaustedRows, chainComplete };
  }

  /**
   * Coding-agent changes made for `userId` in one file, mapped to `currentSource`.
   * Only the newest part of the chain is walked; a gap in it (an unrecorded
   * replacement, a restore, retention) drops everything before the gap, and a
   * chain that does not end at the current source yields nothing rather than
   * misplaced ranges.
   */
  agentChanges(projectId: string, filePathInput: string, currentSource: string, userId: string, diskSource?: string): AgentChange[] {
    const filePath = safeRelativePath(filePathInput);
    // Browsers poll this while a task runs. The chain's shape and the source
    // decide the result, and reading them avoids parsing every stored edit.
    const shape = this.db.prepare(`SELECT COUNT(*) AS total, MAX(rowid) AS newest
      FROM project_edit_segments WHERE project_id = ? AND file_path = ? AND agent_review_retired = 0`)
      .get(projectId, filePath) as { total: number; newest: number | null };
    const cacheKey = JSON.stringify([projectId, filePath, userId]);
    const signature = `${shape.total}:${shape.newest}:${hashText(diskSource ?? currentSource)}`;
    const cached = this.agentChangeCache.get(cacheKey);
    if (cached?.signature === signature) return cached.changes;
    const changes = this.mapAgentChanges(projectId, filePath, currentSource, userId, diskSource);
    this.agentChangeCache.delete(cacheKey);
    this.agentChangeCache.set(cacheKey, { signature, changes });
    for (const key of this.agentChangeCache.keys()) {
      if (this.agentChangeCache.size <= MAX_CACHED_AGENT_CHANGE_FILES) break;
      this.agentChangeCache.delete(key);
    }
    return changes;
  }

  private mapAgentChanges(projectId: string, filePath: string, currentSource: string, userId: string, diskSource?: string): AgentChange[] {
    const rows = (this.db.prepare(`SELECT id, author_id, has_agent, before_hash, after_hash, steps_json
      FROM project_edit_segments WHERE project_id = ? AND file_path = ? AND agent_review_retired = 0
      ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(projectId, filePath, MAX_AGENT_CHANGE_CHAIN_SEGMENTS) as Array<Pick<EditHistoryRow,
        "id" | "author_id" | "has_agent" | "before_hash" | "after_hash" | "steps_json">>);
    const newestFirst: AgentChangeStep[][] = [];
    let expectedHash = hashText(currentSource);
    const legacy = new LegacyLineHistory(diskSource);
    for (const row of rows) {
      const stored = verifiedSteps(row);
      const parsed = stored && legacy.map(stored, expectedHash);
      if (!parsed || parsed.at(-1)!.afterHash !== expectedHash ||
        parsed.some((step, i) => i > 0 && parsed[i - 1].afterHash !== step.beforeHash)) break;
      expectedHash = parsed[0].beforeHash;
      const agent = Boolean(row.has_agent) && row.author_id === userId;
      newestFirst.push(parsed.map((step, index) => ({ id: `${row.id}:${index}`, agent, createdAt: step.createdAt, spans: step.spans })));
    }
    const steps = newestFirst.reverse().flat();
    const first = steps.findIndex((step) => step.agent);
    return first < 0 ? [] : collectAgentChanges(steps.slice(first), currentSource);
  }

  private reachedRetentionBoundary(projectId: string, filePath: string, expectedHash: string): boolean {
    const row = this.db.prepare(`SELECT after_hash FROM project_edit_history_boundaries
      WHERE project_id = ? AND file_path = ?`).get(projectId, filePath) as { after_hash?: string } | undefined;
    return row?.after_hash === expectedHash;
  }
}

interface TextRange { start: number; end: number }

function createSelectionHistoryEntry(
  row: EditHistoryRow,
  afterPassage: PassageState
): OpenSelectionHistoryEntry {
  const content = previewPassage(afterPassage.exact ? afterPassage.text : null);
  return {
    id: row.id,
    filePath: row.file_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    authorKeys: new Set([authorKey(row)]),
    authors: [authorFromRow(row)],
    hasAgent: Boolean(row.has_agent),
    content: content.text,
    contentTruncated: content.truncated
  };
}

/**
 * Rows are visited newest first. A row joins the open entry when it is part of
 * the same editing session (no pause longer than the gap before the entry's
 * oldest edit, and the entry stays within its maximum span) and when it is the
 * same kind of change: agent and direct edits are shown separately.
 */
function canMergeIntoEntry(entry: OpenSelectionHistoryEntry, row: EditHistoryRow): boolean {
  const newest = Date.parse(entry.updatedAt);
  const oldest = Date.parse(entry.createdAt);
  const rowEnd = Date.parse(row.updated_at);
  const rowStart = Date.parse(row.created_at);
  return [newest, oldest, rowEnd, rowStart].every(Number.isFinite)
    && Boolean(row.has_agent) === entry.hasAgent
    && oldest >= rowEnd && oldest - rowEnd <= EDIT_SESSION_GAP_MS
    && newest - rowStart <= MAX_EDIT_ENTRY_SPAN_MS;
}

/**
 * A history row can be relevant because it moved a selection boundary even
 * when the reconstructed selected text did not change. Do not make users
 * page through duplicate states: retain one block, but aggregate its time and
 * contributors. Truncated or inexact text is deliberately never treated as
 * equal.
 */
function hasSameSelectionContent(entry: OpenSelectionHistoryEntry, passage: PassageState): boolean {
  const candidate = previewPassage(passage.exact ? passage.text : null);
  return entry.content !== null && !entry.contentTruncated
    && candidate.text !== null && !candidate.truncated
    && entry.content === candidate.text;
}

function mergeSelectionHistoryEntry(
  entry: OpenSelectionHistoryEntry,
  row: EditHistoryRow,
  reason: "session" | "same-text"
): void {
  entry.createdAt = row.created_at;
  // Session merges only join rows of the same kind, so the flag is unchanged.
  // An older row folded in because the entry's newer rows left the selected
  // text as it produced it is the row that wrote that text: its flag decides.
  if (reason === "same-text") entry.hasAgent = Boolean(row.has_agent);
  if (!entry.authorKeys.has(authorKey(row))) {
    entry.authorKeys.add(authorKey(row));
    entry.authors.push(authorFromRow(row));
  }
}

function stripEntryMetadata(entry: OpenSelectionHistoryEntry): SelectionHistoryEntry {
  const { authorKeys: _authorKeys, ...result } = entry;
  return result;
}

function authorFromRow(row: EditHistoryRow): SelectionHistoryAuthor {
  return row.author_id && row.author_username && row.author_name
    ? { id: row.author_id, username: row.author_username, name: row.author_name, avatarStyle: row.author_avatar_style }
    : { id: null, username: null, name: null, avatarStyle: null };
}

function authorKey(row: EditHistoryRow): string {
  return row.author_id ?? "<deleted>";
}

/**
 * Reconstruct just the selected passage while walking a Yjs step backwards.
 * We avoid rebuilding the full source tree and abandon the exact passage only
 * when a legacy truncated replacement makes reconstruction unsafe.
 */
function undoPassage(current: PassageState, beforeRange: TextRange, spans: readonly EditHistorySpan[]): PassageState {
  if (!spans.length) return { ...current, range: beforeRange, exact: current.exact && current.text.length === beforeRange.end - beforeRange.start };
  let text = current.text;
  let exact = current.exact;
  for (const span of [...spans].sort((left, right) => right.afterStart - left.afterStart || right.afterEnd - left.afterEnd)) {
    if (span.truncated || span.deletedPreview.length !== span.deletedLength || span.insertedPreview.length !== span.insertedLength) {
      exact = false;
      continue;
    }
    if (span.insertedLength === 0) {
      const position = clamp(span.afterStart - current.range.start, 0, text.length);
      text = `${text.slice(0, position)}${span.deletedPreview}${text.slice(position)}`;
      continue;
    }
    const start = clamp(Math.max(span.afterStart, current.range.start) - current.range.start, 0, text.length);
    const end = clamp(Math.min(span.afterEnd, current.range.end) - current.range.start, start, text.length);
    text = `${text.slice(0, start)}${span.deletedPreview}${text.slice(end)}`;
  }
  if (exact && text.length !== beforeRange.end - beforeRange.start) exact = false;
  return { range: beforeRange, text, exact };
}

function previewPassage(value: string | null): { text: string | null; truncated: boolean } {
  if (value === null) return { text: null, truncated: false };
  if (value.length <= MAX_PASSAGE_PREVIEW_CHARS) return { text: value, truncated: false };
  const edge = Math.floor((MAX_PASSAGE_PREVIEW_CHARS - 1) / 2);
  return { text: `${value.slice(0, edge)}…${value.slice(value.length - edge)}`, truncated: true };
}

/**
 * Keep a file's edit chain with it through a rename or folder move. Run this in
 * the transaction that moves the file; `movedPath` returns unaffected paths as is.
 */
export function moveEditHistoryPaths(
  db: DatabaseConnection, projectId: string, movedPath: (filePath: string) => string, destination?: string
): void {
  // The destination is absent on disk but may still have a retired chain.
  // Clear both tables even if the incoming file has no segments or boundary.
  const tables = ["project_edit_segments", "project_edit_history_boundaries"];
  const moves = new Map<string, string>();
  for (const table of tables) {
    const rows = db.prepare("SELECT DISTINCT file_path FROM " + table + " WHERE project_id = ?").all(projectId) as { file_path: string }[];
    for (const { file_path: from } of rows) {
      const to = movedPath(from);
      if (from !== to) moves.set(from, to);
    }
  }
  for (const table of tables) {
    if (destination) {
      const prefix = destination + "/";
      db.prepare("DELETE FROM " + table + " WHERE project_id = ? AND (file_path = ? OR substr(file_path, 1, length(?)) = ?)")
        .run(projectId, destination, prefix, prefix);
    } else {
      const remove = db.prepare("DELETE FROM " + table + " WHERE project_id = ? AND file_path = ?");
      for (const to of moves.values()) remove.run(projectId, to);
    }
    const update = db.prepare("UPDATE " + table + " SET file_path = ? WHERE project_id = ? AND file_path = ?");
    for (const [from, to] of moves) update.run(to, projectId, from);
  }
}

export function hashText(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function validateSegment(input: EditHistorySegmentInput): EditHistorySegmentInput {
  if (!input.authorId || !input.steps.length || (input.kind !== "edit" && input.kind !== "format")) {
    throw new Error(`Invalid edit history segment for ${input.filePath}`);
  }
  const filePath = safeRelativePath(input.filePath);
  validateTimestamp(input.createdAt);
  validateTimestamp(input.updatedAt);
  input.steps.forEach(validateStep);
  const first = input.steps[0];
  const last = input.steps.at(-1)!;
  if (input.beforeHash !== first.beforeHash || input.afterHash !== last.afterHash
    || input.steps.some((step, index) => index > 0 && input.steps[index - 1].afterHash !== step.beforeHash)) {
    throw new Error(`Broken edit history chain for ${filePath}`);
  }
  return { ...input, filePath };
}

function validateStep(step: EditHistoryStep): void {
  if (!isHash(step.beforeHash) || !isHash(step.afterHash) || !Array.isArray(step.spans) || !step.spans.length) {
    throw new Error("Invalid edit history step");
  }
  validateTimestamp(step.createdAt);
  step.spans.forEach(validateSpan);
}

function validateSpan(span: EditHistorySpan): void {
  const numeric = [span.beforeStart, span.beforeEnd, span.afterStart, span.afterEnd, span.deletedLength, span.insertedLength];
  if (numeric.some((value) => !Number.isSafeInteger(value) || value < 0)
    || span.beforeEnd < span.beforeStart || span.afterEnd < span.afterStart
    || span.deletedLength !== span.beforeEnd - span.beforeStart
    || span.insertedLength !== span.afterEnd - span.afterStart
    || typeof span.deletedPreview !== "string" || typeof span.insertedPreview !== "string"
    || typeof span.truncated !== "boolean") throw new Error("Invalid edit history span");
}

export function parseSteps(input: string): EditHistoryStep[] {
  try {
    const parsed = JSON.parse(input);
    if (!Array.isArray(parsed)) return [];
    parsed.forEach(validateStep);
    return parsed;
  } catch {
    // Legacy/damaged rows end the selection-history chain. Never keep only
    // their valid-looking steps and guess across the missing replacements.
    return [];
  }
}

function mapRangeBackward(range: TextRange, spans: readonly EditHistorySpan[]): TextRange {
  return {
    start: mapPositionBackward(range.start, spans, -1),
    end: mapPositionBackward(range.end, spans, 1)
  };
}

/** Map a position from a step's post-edit document back to its pre-edit document. */
function mapPositionBackward(position: number, spans: readonly EditHistorySpan[], association: -1 | 1): number {
  let delta = 0;
  for (const span of spans) {
    // Nonempty replacements have unambiguous endpoints. Association only
    // chooses a side inside a replacement or at a collapsed deletion.
    if (span.insertedLength > 0 && position === span.afterStart) return span.beforeStart;
    if (span.insertedLength > 0 && position === span.afterEnd) return span.beforeEnd;
    if (position < span.afterStart || (position === span.afterStart && association < 0)) return position + delta;
    if (position > span.afterEnd || (position === span.afterEnd && association > 0)) {
      delta += span.deletedLength - span.insertedLength;
      continue;
    }
    return span.beforeStart + (association < 0 ? 0 : span.deletedLength);
  }
  return position + delta;
}

function spanIntersectsRange(span: EditHistorySpan, after: TextRange, before: TextRange): boolean {
  if (rangesIntersect(after.start, after.end, span.afterStart, span.afterEnd)) return true;
  // A deletion has no surviving post-edit range, so the mapped pre-edit
  // selection is its only reliable signal. For replacements and insertions,
  // checking the pre-edit range as well would falsely include a change that
  // merely touches the selection's right boundary.
  return span.insertedLength === 0 && rangesIntersect(before.start, before.end, span.beforeStart, span.beforeEnd);
}

function rangesIntersect(leftStart: number, leftEnd: number, rightStart: number, rightEnd: number): boolean {
  if (leftStart === leftEnd) return leftStart >= rightStart && leftStart <= rightEnd;
  if (rightStart === rightEnd) return rightStart >= leftStart && rightStart <= leftEnd;
  return leftStart < rightEnd && rightStart < leftEnd;
}

function validateTimestamp(value: string): void {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) throw new Error("Invalid edit history timestamp");
}

function isHash(value: string): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function normalizeStorageLimit(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_EDIT_HISTORY_MAX_STORAGE_BYTES;
  return Math.floor(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Number.isFinite(value) ? Math.floor(value) : min));
}
