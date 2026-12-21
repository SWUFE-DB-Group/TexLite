import type { Text } from "@codemirror/state";
import {
  findLatexReferences,
  findLatexReferencesForCommand,
  scanLatexReferencesChunk,
  type LatexReference,
  type LatexReferenceScanState
} from "../shared/latexReferences";

export interface ReferenceScanWindow {
  from: number;
  to: number;
}

export type LatexReferenceScanner = (source: string) => LatexReference[];

const scanChunkSize = 16_384;
const synchronousContextLimit = 32_768;
const commandLookaheadLimit = 65_536;
const viewportCommandBudget = 65_536;
interface ReferenceCheckpoint {
  through: number;
  offset: number;
  count: number;
  state: LatexReferenceScanState;
}

/**
 * Cache a complete reference scan for one immutable CodeMirror document.
 *
 * The cache deliberately has one owner (the view plugin) and replaces its
 * entry whenever the document identity changes. This keeps memory bounded and
 * lets a full scan preserve literal-environment context across every viewport.
 */
export class LatexReferenceViewportCache {
  private document: Text | null = null;
  private references: readonly LatexReference[] = [];
  private committedReferences: LatexReference[] = [];
  private safeOffset = 0;
  private scanState: LatexReferenceScanState = { openLiteralEnvironment: null };
  private scannedTo = -1;
  private checkpoints: ReferenceCheckpoint[] = [];

  constructor(private readonly scan: LatexReferenceScanner = findLatexReferences) {}

  referencesFor(document: Text): readonly LatexReference[] {
    return this.referencesThrough(document, document.length);
  }

  /** Scan only the prefix needed for a viewport, extending coverage incrementally. */
  referencesThrough(document: Text, to: number, allowFullScan = true, completeViewport = false): readonly LatexReference[] {
    to = Math.max(0, Math.min(to, document.length));
    if (document !== this.document) {
      this.clear();
      this.document = document;
    }
    while (to > this.scannedTo) {
      if (this.scan === findLatexReferences) {
        const chunkOffset = this.safeOffset;
        let end = allowFullScan ? Math.min(to, Math.max(chunkOffset + scanChunkSize, this.scannedTo + scanChunkSize)) : to;
        let result = scanLatexReferencesChunk(document.sliceString(chunkOffset, end), chunkOffset, this.scanState, end === document.length);
        if (result.exceededRollbackLimit && !allowFullScan) return [...this.committedReferences, ...result.references];
        // Keep viewport work bounded even for incomplete environment headers.
        // A non-viewport index may finish a long reference once to avoid
        // repeatedly parsing the same argument on successive extensions.
        while (result.exceededRollbackLimit && end < document.length) {
          if (end >= to && (completeViewport || !result.pendingReferenceCommands?.length)) break;
          end = end >= to ? document.length : Math.min(to, chunkOffset + 2 * (end - chunkOffset));
          result = scanLatexReferencesChunk(document.sliceString(chunkOffset, end), chunkOffset, this.scanState, end === document.length);
        }
        const tail: LatexReference[] = [];
        for (const reference of result.references) {
          if (reference.from < result.nextSafeOffset) this.committedReferences.push(reference);
          else tail.push(reference);
        }
        this.safeOffset = result.nextSafeOffset;
        this.scanState = result.state;
        this.scannedTo = end;
        this.checkpoints.push({ through: end, offset: this.safeOffset, count: this.committedReferences.length, state: this.scanState });
        if (completeViewport && to <= end && result.pendingReferenceCommands?.length) {
          // These ranges are provisional: only publish visible keys, without
          // advancing the safe checkpoint past the command's opening token.
          const seen = new Set(tail.map((reference) =>
            `${reference.kind}:${reference.from}:${reference.to}:${reference.command}:${reference.key}`));
          let budget = viewportCommandBudget;
          const starts = result.pendingReferenceCommands;
          for (let index = starts.length - 1, count = 0; index >= 0 && budget > 0 && count < 4; index--, count++) {
            const from = starts[index];
            const length = Math.min(document.length - from, commandLookaheadLimit, budget);
            if (from + length <= end) continue;
            budget -= length;
            for (const reference of findLatexReferencesForCommand(document.sliceString(from, from + length), from)) {
              if (reference.from < this.safeOffset || reference.to > end) continue;
              const signature = `${reference.kind}:${reference.from}:${reference.to}:${reference.command}:${reference.key}`;
              if (seen.has(signature)) continue;
              seen.add(signature);
              tail.push(reference);
            }
          }
          tail.sort((a, b) => a.from - b.from || a.to - b.to);
        }
        this.references = tail.length && to <= end ? [...this.committedReferences, ...tail] : this.committedReferences;
      } else {
        const references = this.scan(document.sliceString(0, to));
        this.references = references;
        this.scannedTo = to;
      }
    }
    return this.references;
  }

  /** Retain checkpoints whose entire lookahead preceded the first changed line. */
  retainPrefix(previous: Text, document: Text, invalidFrom: number): void {
    if (this.document !== previous || this.scan !== findLatexReferences) { this.clear(); return; }
    this.document = document;
    while (this.checkpoints.length && this.checkpoints.at(-1)!.through >= invalidFrom) this.checkpoints.pop();
    const checkpoint = this.checkpoints.at(-1);
    this.committedReferences.length = checkpoint?.count ?? 0;
    this.references = this.committedReferences;
    this.safeOffset = checkpoint?.offset ?? 0;
    // The checkpoint's lookahead was safe to retain, but its provisional
    // references were discarded. Rebuild them if a lookup enters that tail.
    this.scannedTo = checkpoint?.offset ?? -1;
    this.scanState = checkpoint?.state ?? { openLiteralEnvironment: null };
  }

  /** Revalidate one position without traversing a cold or invalidated document prefix. */
  referenceAt(document: Text, position: number, matches: (reference: LatexReference) => boolean): LatexReference | null {
    if (position < 0 || position > document.length) return null;
    if (this.document === document && position < this.safeOffset) return matchingReference(this.committedReferences, position, matches);
    const cached = this.cachedThrough(document, Math.min(document.length, position + 1_024));
    if (cached) return matchingReference(cached, position, matches);
    const offset = this.document === document ? this.safeOffset : 0;
    if (position - offset > synchronousContextLimit) return null;
    if (this.scan !== findLatexReferences) return matchingReference(this.referencesThrough(document, position + 4_096, false), position, matches);
    const end = Math.min(document.length, position + 4_096);
    const state = this.document === document ? this.scanState : { openLiteralEnvironment: null };
    const result = scanLatexReferencesChunk(document.sliceString(offset, end), offset, state, end === document.length);
    const match = matchingReference(result.references, position, matches);
    if (match) return match;
    // A visible key can precede its closing brace by thousands of characters.
    // A lexer-confirmed command may get bounded lookahead; don't rescan the suffix.
    const pending = result.pendingReferenceCommands ?? [];
    for (let index = pending.length - 1, attempts = 0; index >= 0 && attempts < 2; index--) {
      const from = pending[index];
      if (from > position || position - from >= commandLookaheadLimit) continue;
      attempts++;
      const to = Math.min(document.length, from + commandLookaheadLimit);
      if (to <= end) continue;
      const candidate = matchingReference(findLatexReferencesForCommand(document.sliceString(from, to), from), position, matches);
      if (candidate) return candidate;
    }
    return null;
  }

  cachedThrough(document: Text, to: number): readonly LatexReference[] | null {
    return document === this.document && to <= this.scannedTo ? this.references : null;
  }

  referencesIn(document: Text, windows: readonly ReferenceScanWindow[]): LatexReference[] {
    return visibleLatexReferences(this.referencesFor(document), windows);
  }

  clear(): void {
    this.document = null;
    this.references = [];
    this.committedReferences = [];
    this.safeOffset = 0;
    this.scanState = { openLiteralEnvironment: null };
    this.scannedTo = -1;
    this.checkpoints = [];
  }
}

function matchingReference(references: readonly LatexReference[], position: number, matches: (reference: LatexReference) => boolean): LatexReference | null {
  for (let index = firstReferenceAtOrAfter(references, position + 1) - 1; index >= 0; index--) {
    const reference = references[index];
    if (reference.to < position) break;
    if (matches(reference)) return reference;
  }
  return null;
}

/**
 * Expand visible viewport ranges to complete lines with a small context
 * margin. This avoids flicker while CodeMirror lays out wrapped lines.
 */
export function referenceScanWindows(
  document: Text,
  visibleRanges: readonly ReferenceScanWindow[],
  context = 1_024
): ReferenceScanWindow[] {
  if (document.length === 0) return [];
  const raw = (visibleRanges.length ? visibleRanges : [{ from: 0, to: document.length }])
    .map((range) => {
      const fromOffset = Math.max(0, range.from - context);
      const toOffset = Math.min(document.length, range.to + context);
      const from = document.lineAt(fromOffset).from;
      const lastOffset = Math.max(fromOffset, Math.max(0, toOffset - 1));
      const to = document.lineAt(lastOffset).to;
      return { from, to };
    })
    .sort((left, right) => left.from - right.from);
  const merged: ReferenceScanWindow[] = [];
  for (const range of raw) {
    const previous = merged.at(-1);
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to);
    else merged.push(range);
  }
  return merged;
}

/**
 * Return only references wholly contained in a viewport window. References
 * are source-ordered, so each window starts from a binary-search boundary
 * rather than testing every document reference for every scroll event.
 */
export function visibleLatexReferences(
  references: readonly LatexReference[],
  windows: readonly ReferenceScanWindow[]
): LatexReference[] {
  if (references.length === 0 || windows.length === 0) return [];
  const visible: LatexReference[] = [];

  for (const window of windows) {
    for (let index = firstReferenceAtOrAfter(references, window.from); index < references.length; index += 1) {
      const reference = references[index];
      if (reference.from >= window.to) break;
      if (reference.to <= window.to) visible.push(reference);
    }
  }
  return visible;
}

function firstReferenceAtOrAfter(references: readonly LatexReference[], from: number): number {
  let low = 0;
  let high = references.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (references[middle].from < from) low = middle + 1;
    else high = middle;
  }
  return low;
}
