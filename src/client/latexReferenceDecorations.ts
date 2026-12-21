import type { Text } from "@codemirror/state";
import {
  extractLatexReferenceKeys,
  findLatexReferences,
  findLatexReferencesForCommand,
  pendingReferenceCommandStarts,
  probeLatexReferenceCommand,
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
  resolvedCount: number;
  state: LatexReferenceScanState;
}

function compareReferences(left: LatexReference, right: LatexReference): number {
  return left.from - right.from || left.to - right.to;
}

function mergeSortedReferences(base: readonly LatexReference[], extra: readonly LatexReference[]): LatexReference[] {
  if (extra.length === 0) return [...base];
  if (base.length === 0) return [...extra].sort(compareReferences);
  const sortedExtra = [...extra].sort(compareReferences);
  const merged: LatexReference[] = [];
  let i = 0;
  let j = 0;
  while (i < base.length && j < sortedExtra.length) {
    if (compareReferences(base[i], sortedExtra[j]) <= 0) merged.push(base[i++]);
    else merged.push(sortedExtra[j++]);
  }
  while (i < base.length) merged.push(base[i++]);
  while (j < sortedExtra.length) merged.push(sortedExtra[j++]);
  return merged;
}

function referenceSignature(reference: LatexReference): string {
  return `${reference.kind}:${reference.from}:${reference.to}:${reference.command}:${reference.key}`;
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
  private resolvedPendingReferences: LatexReference[] = [];
  private mergedCommitted: LatexReference[] = this.committedReferences;
  private provisionalByCommand = new Map<number, readonly LatexReference[]>();
  private safeOffset = 0;
  private scanState: LatexReferenceScanState = { openLiteralEnvironment: null };
  private scannedTo = -1;
  private retryProbes = false;
  private checkpoints: ReferenceCheckpoint[] = [];

  constructor(private readonly scan: LatexReferenceScanner = findLatexReferences) {}

  get needsProbeRetry(): boolean { return this.retryProbes; }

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
    if (this.retryProbes && completeViewport && to <= this.scannedTo) {
      to = this.scannedTo;
      this.scannedTo = -1;
    }
    // A retained checkpoint can still have arguments spanning the edit.
    // Replay just its pending state even when the requested prefix is shorter.
    if (this.scannedTo < 0 && this.scanState.pending) {
      to = Math.max(to, this.safeOffset);
      completeViewport = true;
    }
    while (to > this.scannedTo) {
      if (this.scan === findLatexReferences) {
        const chunkOffset = this.safeOffset;
        let end = allowFullScan ? Math.min(to, Math.max(chunkOffset + scanChunkSize, this.scannedTo + scanChunkSize)) : to;
        let result = scanLatexReferencesChunk(document.sliceString(chunkOffset, end), chunkOffset, this.scanState, end === document.length);
        if (result.exceededRollbackLimit && !allowFullScan) {
          return mergeSortedReferences(this.mergedCommitted, result.references);
        }
        // Keep viewport work bounded even for incomplete environment headers.
        // A non-viewport index may finish a long lexical rollback once to avoid
        // repeatedly parsing the same prefix on successive extensions.
        while (result.exceededRollbackLimit && end < document.length) {
          if (end >= to && (completeViewport || !result.pendingReferenceCommands?.length)) break;
          end = end >= to ? document.length : Math.min(to, chunkOffset + 2 * (end - chunkOffset));
          result = scanLatexReferencesChunk(document.sliceString(chunkOffset, end), chunkOffset, this.scanState, end === document.length);
        }
        const tail: LatexReference[] = [];
        let committedAppended = false;
        for (const reference of result.references) {
          if (reference.from < result.nextSafeOffset) {
            this.committedReferences.push(reference);
            if (this.mergedCommitted !== this.committedReferences) {
              if (this.mergedCommitted.length === 0 || compareReferences(this.mergedCommitted.at(-1)!, reference) <= 0) {
                this.mergedCommitted.push(reference);
              } else {
                committedAppended = true;
              }
            }
          } else {
            tail.push(reference);
          }
        }
        const newlyResolved: LatexReference[] = [];
        if (result.completedPendingArguments?.length) {
          for (const argument of result.completedPendingArguments) {
            const content = document.sliceString(argument.contentFrom, argument.contentTo);
            const extracted = extractLatexReferenceKeys(content, argument.contentFrom, argument.kind, argument.command, argument.keyList);
            for (const reference of extracted) newlyResolved.push(reference);
            this.provisionalByCommand.delete(argument.commandFrom);
          }
        }
        if (newlyResolved.length > 0) {
          for (const reference of newlyResolved) this.resolvedPendingReferences.push(reference);
          this.mergedCommitted = mergeSortedReferences(this.committedReferences, this.resolvedPendingReferences);
        } else if (committedAppended) {
          this.mergedCommitted = mergeSortedReferences(this.committedReferences, this.resolvedPendingReferences);
        }
        this.safeOffset = result.nextSafeOffset;
        this.scanState = result.state;
        this.scannedTo = end;
        if (end > chunkOffset) this.checkpoints.push({
          through: end,
          offset: this.safeOffset,
          count: this.committedReferences.length,
          resolvedCount: this.resolvedPendingReferences.length,
          state: this.scanState
        });
        this.retryProbes = false;
        const pendingStarts = result.pendingReferenceCommands ?? [];
        if (this.provisionalByCommand.size > 0) {
          const active = new Set(pendingStarts);
          for (const from of this.provisionalByCommand.keys()) {
            if (!active.has(from)) this.provisionalByCommand.delete(from);
          }
        }
        if (completeViewport && to <= end && pendingStarts.length > 0) {
          // Probe each newly pending command at most once within the lookahead
          // window so an unclosed \cite{ never forces repeated reslicing while scrolling.
          let budget = viewportCommandBudget;
          for (let index = pendingStarts.length - 1, count = 0; index >= 0 && count < 4; index--) {
            const from = pendingStarts[index];
            if (this.provisionalByCommand.has(from)) continue;
            const maxLength = Math.min(document.length - from, commandLookaheadLimit);
            if (from + maxLength <= end) {
              this.provisionalByCommand.set(from, []);
              continue;
            }
            // Never cache a partial result caused by another command using
            // this viewport's budget. Give it a fresh turn on the next scan.
            if (budget < Math.min(maxLength, end - from + 256)) { this.retryProbes = true; break; }
            count += 1;
            // Probe a small tail past `end` first so ordinary short citations
            // straddling a chunk boundary do not slice 64 KB each.
            const smallLength = Math.min(maxLength, end - from + 256);
            budget -= smallLength;
            const probe = probeLatexReferenceCommand(document.sliceString(from, from + smallLength), from, from + smallLength < document.length);
            let probed = probe.references;
            if (probe.incomplete && smallLength < maxLength) {
              if (smallLength + budget < maxLength) { this.retryProbes = true; break; }
              budget -= maxLength - smallLength;
              probed = findLatexReferencesForCommand(document.sliceString(from, from + maxLength), from, from + maxLength < document.length);
            }
            this.provisionalByCommand.set(from, probed);
          }
          const provisional: LatexReference[] = [];
          for (const cached of this.provisionalByCommand.values()) {
            for (const reference of cached) {
              if (reference.to <= end) provisional.push(reference);
            }
          }
          if (provisional.length > 0) {
            const seen = new Set<string>(tail.map(referenceSignature));
            for (const reference of provisional) {
              const signature = referenceSignature(reference);
              if (seen.has(signature)) continue;
              const existing = matchingReference(this.mergedCommitted, reference.from, (candidate) =>
                candidate.kind === reference.kind && candidate.from === reference.from
                && candidate.to === reference.to && candidate.command === reference.command && candidate.key === reference.key);
              if (existing) continue;
              seen.add(signature);
              tail.push(reference);
            }
          }
        }
        this.references = tail.length && to <= end
          ? mergeSortedReferences(this.mergedCommitted, tail)
          : this.mergedCommitted;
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
    this.resolvedPendingReferences.length = checkpoint?.resolvedCount ?? 0;
    this.mergedCommitted = this.resolvedPendingReferences.length > 0
      ? mergeSortedReferences(this.committedReferences, this.resolvedPendingReferences)
      : this.committedReferences;
    this.retryProbes = false;
    this.provisionalByCommand.clear();
    this.references = this.mergedCommitted;
    this.safeOffset = checkpoint?.offset ?? 0;
    // The checkpoint's lookahead was safe to retain, but its provisional
    // references were discarded. Rebuild them if a lookup enters that tail.
    this.scannedTo = checkpoint?.state.pending ? -1 : checkpoint?.offset ?? -1;
    this.scanState = checkpoint?.state ?? { openLiteralEnvironment: null };
  }

  /** Revalidate one position without traversing a cold or invalidated document prefix. */
  referenceAt(document: Text, position: number, matches: (reference: LatexReference) => boolean): LatexReference | null {
    if (position < 0 || position > document.length) return null;
    const cached = this.cachedThrough(document, Math.min(document.length, position + 1_024));
    if (cached) return matchingReference(cached, position, matches);
    if (this.document === document && position < this.safeOffset) {
      const committed = matchingReference(this.mergedCommitted, position, matches);
      if (committed) return committed;
      const pending = pendingReferenceCommandStarts(this.scanState.pending);
      for (let index = pending.length - 1, attempts = 0; index >= 0 && attempts < 2; index--) {
        const from = pending[index];
        if (from > position || position - from >= commandLookaheadLimit) continue;
        attempts++;
        const to = Math.min(document.length, from + commandLookaheadLimit);
        const candidate = matchingReference(findLatexReferencesForCommand(document.sliceString(from, to), from, to < document.length), position, matches);
        if (candidate) return candidate;
      }
      return null;
    }
    const offset = this.document === document ? this.safeOffset : 0;
    if (position - offset > synchronousContextLimit) return null;
    if (this.scan !== findLatexReferences) return matchingReference(this.referencesThrough(document, position + 4_096, false), position, matches);
    const end = Math.min(document.length, position + 4_096);
    const state = this.document === document ? this.scanState : { openLiteralEnvironment: null };
    const result = scanLatexReferencesChunk(document.sliceString(offset, end), offset, state, end === document.length);
    const match = matchingReference(result.references, position, matches);
    if (match) return match;
    if (result.completedPendingArguments?.length) {
      for (const argument of result.completedPendingArguments) {
        if (position < argument.contentFrom || position > argument.contentTo) continue;
        const extracted = extractLatexReferenceKeys(
          document.sliceString(argument.contentFrom, argument.contentTo),
          argument.contentFrom, argument.kind, argument.command, argument.keyList
        );
        const resolved = matchingReference(extracted, position, matches);
        if (resolved) return resolved;
      }
    }
    // A visible key can precede its closing brace by thousands of characters.
    // A lexer-confirmed command may get bounded lookahead; don't rescan the suffix.
    const pending = result.pendingReferenceCommands ?? [];
    for (let index = pending.length - 1, attempts = 0; index >= 0 && attempts < 2; index--) {
      const from = pending[index];
      if (from > position || position - from >= commandLookaheadLimit) continue;
      attempts++;
      const to = Math.min(document.length, from + commandLookaheadLimit);
      if (to <= end) continue;
      const candidate = matchingReference(findLatexReferencesForCommand(document.sliceString(from, to), from, to < document.length), position, matches);
      if (candidate) return candidate;
    }
    return null;
  }

  cachedThrough(document: Text, to: number): readonly LatexReference[] | null {
    return !this.retryProbes && document === this.document && to <= this.scannedTo ? this.references : null;
  }

  referencesIn(document: Text, windows: readonly ReferenceScanWindow[]): LatexReference[] {
    return visibleLatexReferences(this.referencesFor(document), windows);
  }

  clear(): void {
    this.document = null;
    this.references = [];
    this.committedReferences = [];
    this.resolvedPendingReferences = [];
    this.mergedCommitted = this.committedReferences;
    this.retryProbes = false;
    this.provisionalByCommand.clear();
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
