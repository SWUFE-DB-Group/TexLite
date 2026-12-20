import { makeDiff } from "@sanity/diff-match-patch";
import { editorText } from "./sourceLines.js";
import type { DatabaseConnection } from "./db.js";
import { cleanupTextDiff } from "../shared/textDiff.js";
import {
  ANCHOR_CONTEXT_SIZE,
  anchorSource,
  mapSourceAnchor,
  sourceAnchorAt,
  type AnchorChange,
  type SourceAnchor
} from "../shared/sourceCommentAnchors.js";
import { SourceRope } from "./sourceRope.js";
export type { SourceAnchor } from "../shared/sourceCommentAnchors.js";

export interface AnchorRow {
  anchor_normalized: number;
  id: string;
  selected_text: string;
  start_offset: number;
  end_offset: number;
  context_before: string;
  context_after: string;
  orphaned: number;
}

/** Actual edits, rather than a guessed diff; each batch uses its prior text's coordinates. */
export interface SourceCommentEdit extends AnchorChange { insert: string }

export function createSourceAnchor(source: string, startInput: number, endInput: number): SourceAnchor {
  return sourceAnchorAt(anchorSource(source), startInput, endInput);
}

/** Before the first read or edit, distinguish legacy disk offsets from the
 * already normalized offsets written by newer servers. A repeated quote alone
 * cannot identify a range. Ambiguous or stale anchors keep their discussion. */
export function upgradeCommentAnchors(db: DatabaseConnection, raw: string, source: string, rows: AnchorRow[]): void {
  const pending = rows.filter(row => !row.anchor_normalized);
  if (!pending.length) return;
  const update = db.prepare(`UPDATE comments SET anchor_normalized = 1, selected_text = ?, context_before = ?,
    context_after = ?, start_offset = ?, end_offset = ?, orphaned = ? WHERE id = ?`);
  // Visit raw offsets in order to count CRLF pairs just once per file.
  let cursor = 0, removed = 0;
  db.transaction(() => {
    for (const row of pending.sort((a, b) => a.start_offset - b.start_offset)) {
      const { start_offset: start, end_offset: end } = row;
      const matches = (text: string) => {
        if (start < 0 || end < start || end > text.length) return false;
        const anchor = createSourceAnchor(text, start, end);
        return anchor.selectedText === row.selected_text && anchor.contextBefore === row.context_before
          && anchor.contextAfter === row.context_after;
      };
      const splitPair = (i: number) => raw[i - 1] === "\r" && raw[i] === "\n";
      const disk = !splitPair(start) && !splitPair(end) && matches(raw);
      const editor = matches(source);
      for (; cursor < start && cursor < raw.length; cursor++) {
        if (raw[cursor] === "\r" && raw[cursor + 1] === "\n") removed++;
      }
      const quote = editorText(row.selected_text);
      if (row.orphaned || (!editor && !disk) || (editor && disk && removed > 0)) {
        row.orphaned = 1;
        row.context_before = editorText(row.context_before);
        row.context_after = editorText(row.context_after);
      } else if (disk) {
        row.start_offset = start - removed;
        row.end_offset = row.start_offset + quote.length;
        const anchor = createSourceAnchor(source, row.start_offset, row.end_offset);
        row.context_before = anchor.contextBefore;
        row.context_after = anchor.contextAfter;
      }
      row.selected_text = quote;
      row.anchor_normalized = 1;
      update.run(quote, row.context_before, row.context_after, row.start_offset, row.end_offset, row.orphaned, row.id);
    }
  })();
}

export function reanchorFileComments(
  db: DatabaseConnection,
  projectId: string,
  filePath: string,
  oldSource: string,
  newSource: string,
  editBatches?: readonly (readonly SourceCommentEdit[])[]
): void {
  if (oldSource === newSource) return;
  const raw = oldSource;
  oldSource = editorText(oldSource);
  newSource = editorText(newSource);
  const comments = db.prepare(`SELECT id, anchor_normalized, selected_text, start_offset, end_offset, context_before, context_after, orphaned
    FROM comments WHERE project_id = ? AND file_path = ?`).all(projectId, filePath) as unknown as AnchorRow[];
  if (!comments.length) return;
  upgradeCommentAnchors(db, raw, oldSource, comments);
  if (oldSource === newSource) return;
  // Validate the chain before using it. Disk/HTTP replacements have no Yjs
  // chain, and must fall back to comparing their before/after snapshots.
  const originalAnchors: SourceAnchor[] = comments.map((comment) => ({
    startOffset: comment.start_offset, endOffset: comment.end_offset,
    selectedText: comment.selected_text, contextBefore: comment.context_before,
    contextAfter: comment.context_after, orphaned: Boolean(comment.orphaned)
  }));
  let anchors = originalAnchors;
  let chainMatched = false;
  if (editBatches?.length) {
    let replayed = SourceRope.from(oldSource);
    const currentAnchors = originalAnchors.slice();
    // An attached anchor whose selection and +/-48 context already match the
    // current rope shifts in O(1) when a batch makes no edits inside its window.
    const contextVerified = new Uint8Array(currentAnchors.length);
    let validChain = true;
    for (const batch of editBatches) {
      const nextRope = replayed.applyEdits(batch);
      if (!nextRope) {
        validChain = false;
        break;
      }
      const batchLen = batch.length;
      const batchMinFrom = batchLen ? batch[0].from : 0;
      const batchMaxTo = batchLen ? batch[batchLen - 1].to : -1;
      const batchTotalDelta = nextRope.length - replayed.length;
      for (let i = 0; i < currentAnchors.length; i += 1) {
        const anchor = currentAnchors[i];
        if (!anchor.orphaned && contextVerified[i] === 1) {
          const leftBound = anchor.startOffset - ANCHOR_CONTEXT_SIZE;
          const rightBound = anchor.endOffset + ANCHOR_CONTEXT_SIZE;
          if (!batchLen || batchMinFrom >= rightBound) continue;
          if (batchMaxTo <= leftBound) {
            if (batchTotalDelta !== 0) {
              currentAnchors[i] = {
                ...anchor,
                startOffset: anchor.startOffset + batchTotalDelta,
                endOffset: anchor.endOffset + batchTotalDelta
              };
            }
            continue;
          }
          if (batchLen > 1) {
            const shiftBefore = untouchedShiftBefore(batch, leftBound, rightBound);
            if (shiftBefore !== null) {
              if (shiftBefore !== 0) {
                currentAnchors[i] = {
                  ...anchor,
                  startOffset: anchor.startOffset + shiftBefore,
                  endOffset: anchor.endOffset + shiftBefore
                };
              }
              continue;
            }
          }
        }
        const mapped = mapSourceAnchor(anchor, replayed, nextRope, batch);
        currentAnchors[i] = mapped;
        contextVerified[i] = mapped.orphaned ? 0 : 1;
      }
      replayed = nextRope;
    }
    if (validChain && replayed.equals(newSource)) {
      anchors = currentAnchors;
      chainMatched = true;
    }
  }
  if (!chainMatched) {
    const diffs = cleanupTextDiff(makeDiff(oldSource, newSource, { checkLines: true, timeout: 1 }), "semantic");
    const changes: AnchorChange[] = [];
    let offset = 0;
    let pending: AnchorChange | null = null;
    for (const [kind, text] of diffs) {
      if (kind === 0) {
        if (pending) changes.push(pending);
        pending = null;
        offset += text.length;
      } else {
        pending ??= { from: offset, to: offset, insertLength: 0, inferred: true };
        if (kind === -1) { offset += text.length; pending.to = offset; }
        else pending.insertLength += text.length;
      }
    }
    if (pending) changes.push(pending);
    const oldView = anchorSource(oldSource);
    const newView = anchorSource(newSource);
    anchors = originalAnchors.map((anchor) => mapSourceAnchor(anchor, oldView, newView, changes));
  }
  const update = db.prepare(`UPDATE comments SET selected_text = ?, start_offset = ?, end_offset = ?,
    context_before = ?, context_after = ?, orphaned = ?, updated_at = ? WHERE id = ?`);
  const updatedAt = new Date().toISOString();

  db.transaction(() => {
    for (const [index, comment] of comments.entries()) {
      const anchor = anchors[index]!;
      update.run(
        anchor.selectedText, anchor.startOffset, anchor.endOffset,
        anchor.contextBefore, anchor.contextAfter, Number(anchor.orphaned), updatedAt, comment.id
      );
    }
  })();
}

function untouchedShiftBefore(
  batch: readonly AnchorChange[],
  leftBound: number,
  rightBound: number
): number | null {
  let delta = 0;
  for (const change of batch) {
    if (change.to <= leftBound) {
      delta += change.insertLength - (change.to - change.from);
      continue;
    }
    if (change.from >= rightBound) break;
    return null;
  }
  return delta;
}

export function offsetToLine(source: string, offsetInput: number): number {
  const offset = Math.max(0, Math.min(source.length, Number.isFinite(offsetInput) ? Math.floor(offsetInput) : 0));
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (source.charCodeAt(index) === 10) line += 1;
  return line;
}
