/**
 * Source-level LaTeX reference scanning. Lexical mechanics, dependency
 * extraction, command classification, and BibTeX key scanning live in their
 * own focused modules; this file only assembles them into editor-facing
 * references and definition targets.
 */

import { findBibtexEntryKeys } from "./bibtexReferences.js";
import { maskLatexComments } from "./latexLiterals.js";
import {
  createLatexArgumentCache,
  forEachLatexCommand,
  isLatexCommentStart,
  isLatexEscaped,
  readLatexBalancedArgument,
  readLatexCommandAt,
  readLatexMandatoryArguments,
  readLatexOptionalArguments,
  skipLatexComment,
  skipLatexTrivia,
  type LatexArgumentCache,
  type LatexArgumentSpan
} from "./latexScanner.js";
import {
  literalEnvironmentBegin,
  literalEnvironmentEnd,
  literalEndRequiresOwnLine
} from "./latexLiterals.js";
import {
  classifyLatexReferenceCommand,
  type LatexReferenceCommandSpec,
  type LatexReferenceKind
} from "./latexReferenceCommands.js";

export type { LatexReferenceKind } from "./latexReferenceCommands.js";
export { findLatexBibliographyFiles, findLatexSourceIncludes } from "./latexDependencies.js";
export type { LatexPathReference } from "./latexDependencies.js";
export { maskLatexComments } from "./latexLiterals.js";

export interface LatexReference {
  kind: LatexReferenceKind;
  command: string;
  key: string;
  from: number;
  to: number;
}

export interface LatexReferenceDefinition {
  key: string;
  command: string;
  targetFrom: number;
  targetTo: number;
  source: "label" | "hypertarget" | "bibitem" | "bibtex";
}

function keyRanges(source: string, argument: LatexArgumentSpan, keyList = false): Array<{ key: string; from: number; to: number }> {
  const ranges: Array<{ key: string; from: number; to: number }> = [];
  // Preserve source offsets while treating comments as whitespace. In
  // particular, a comment after a comma must not become part of the next key.
  const masked = maskLatexComments(source.slice(argument.contentFrom, argument.contentTo));
  let segmentStart = 0;
  for (let index = 0; index <= masked.length; index += 1) {
    if (index !== masked.length && (!keyList || masked[index] !== ",")) continue;
    let from = segmentStart;
    let to = index;
    while (from < to && /\s/.test(masked[from])) from += 1;
    while (to > from && /\s/.test(masked[to - 1])) to -= 1;
    if (to > from) {
      const absoluteFrom = argument.contentFrom + from;
      const absoluteTo = argument.contentFrom + to;
      ranges.push({ key: source.slice(absoluteFrom, absoluteTo), from: absoluteFrom, to: absoluteTo });
    }
    segmentStart = index + 1;
  }
  return ranges;
}

/**
 * Return the unclosed key argument for a known command shape. Mandatory
 * arguments may be preceded by completed optional arguments; `\\hyperref`
 * is the notable optional-key form.
 */
function unfinishedReferenceArgument(
  source: string,
  start: number,
  spec: LatexReferenceCommandSpec,
  cache?: LatexArgumentCache
): number | null {
  let index = start;
  for (let count = 0; count < spec.maximumArguments; count += 1) {
    index = skipLatexTrivia(source, index);
    if (spec.argumentKind === "optional") {
      if (source[index] !== "[") return null;
      const optional = readLatexBalancedArgument(source, index, "[", "]", cache);
      if (!optional) return index + 1;
      index = optional.to;
      continue;
    }

    while (source[index] === "[") {
      const optional = readLatexBalancedArgument(source, index, "[", "]", cache);
      if (!optional) return null;
      index = skipLatexTrivia(source, optional.to);
    }
    if (source[index] !== "{") return null;
    const mandatory = readLatexBalancedArgument(source, index, "{", "}", cache);
    if (!mandatory) return index + 1;
    index = mandatory.to;
  }
  return null;
}

function currentReferenceKey(source: string, start: number, keyList: boolean): { from: number; query: string } {
  let itemStart = start;
  for (let index = start; keyList && index < source.length; index += 1) {
    if (isLatexCommentStart(source, index)) {
      index = skipLatexComment(source, index) - 1;
      continue;
    }
    if (source[index] === ",") itemStart = index + 1;
  }
  const from = skipLatexTrivia(source, itemStart);
  return { from, query: source.slice(from) };
}

/** Return the active key range for one already-identified command in `source`. */
export function findLatexReferenceCompletionForCommand(
  source: string,
  commandEnd: number,
  commandName: string
): { from: number; query: string } | null {
  const spec = classifyLatexReferenceCommand(commandName);
  if (!spec) return null;
  const active = unfinishedReferenceArgument(source, commandEnd, spec, createLatexArgumentCache(source));
  return active === null ? null : currentReferenceKey(source, active, spec.keyList);
}

/** Return the active key range using the same classification as navigation. */
export function findLatexReferenceCompletion(
  source: string,
  kind: LatexReferenceKind
): { from: number; query: string } | null {
  const cache = createLatexArgumentCache(source);
  let activeStart = -1;
  let activeKeyList = false;
  forEachLatexCommand(source, (command) => {
    const spec = classifyLatexReferenceCommand(command.name);
    if (!spec || spec.kind !== kind) return;
    const active = unfinishedReferenceArgument(source, command.to, spec, cache);
    if (active !== null) {
      activeStart = active;
      activeKeyList = spec.keyList;
    }
  }, cache);
  return activeStart >= 0 ? currentReferenceKey(source, activeStart, activeKeyList) : null;
}

export function extractLatexReferenceKeys(
  content: string,
  contentFrom: number,
  kind: LatexReferenceKind,
  command: string,
  keyList: boolean
): LatexReference[] {
  return keyRanges(content, { from: 0, to: content.length, contentFrom: 0, contentTo: content.length }, keyList)
    .map((range) => ({
      kind,
      command,
      key: range.key,
      from: contentFrom + range.from,
      to: contentFrom + range.to
    }));
}

interface PendingReferenceCommand {
  readonly commandFrom: number;
  readonly command: string;
  readonly kind: LatexReferenceKind;
  readonly argumentKind: "mandatory" | "optional";
  readonly maximumArguments: number;
  readonly keyList: boolean;
  readonly argumentsRead: number;
  readonly contentFrom?: number;
  readonly isKeyArgument?: boolean;
}

// Immutable stack nodes let every checkpoint share the unchanged prefix.
// A bracket bucket holds openers that will close at the same ']'.
interface PendingBraceGroup {
  readonly depth: number;
  readonly commands: readonly PendingReferenceCommand[];
  readonly previous?: PendingBraceGroup;
}

// Immutable concatenation tree: repeated brace exits can join thousands of
// waiters. Keep a bounded suffix for viewport probes and flatten only on ']'.
interface CommandGroup {
  readonly recent: readonly PendingReferenceCommand[];
  readonly children?: readonly [CommandGroup, CommandGroup];
  readonly values?: readonly PendingReferenceCommand[];
}

function joinCommands(left: CommandGroup, right: CommandGroup): CommandGroup {
  if (!left.recent.length) return right;
  if (!right.recent.length) return left;
  return { recent: [...left.recent, ...right.recent].slice(-4), children: [left, right] };
}

function* commandsIn(group: CommandGroup): Generator<PendingReferenceCommand> {
  const stack = [group];
  while (stack.length) {
    const next = stack.pop()!;
    if (next.children) stack.push(next.children[1], next.children[0]);
    else yield* next.values!;
  }
}

interface BracketBucket {
  readonly commands: CommandGroup;
  readonly previous?: BracketBucket;
  readonly previousWaiting?: BracketBucket;
}

function bracketBucket(commands: CommandGroup, previous?: BracketBucket): BracketBucket {
  return { commands, previous, previousWaiting: previous?.commands.recent.length ? previous : previous?.previousWaiting };
}

// An unmatched '[' inside braces aligns with the outer stack from the top.
// Rebuild only the overlap and reuse the longer stack's remaining tail.
function mergeBuckets(left: BracketBucket, right: BracketBucket): BracketBucket {
  const overlap: CommandGroup[] = [];
  let a: BracketBucket | undefined = left;
  let b: BracketBucket | undefined = right;
  while (a && b) {
    overlap.push(joinCommands(a.commands, b.commands));
    a = a.previous;
    b = b.previous;
  }
  let tail = a ?? b;
  while (overlap.length) tail = bracketBucket(overlap.pop()!, tail);
  return tail!;
}

interface PendingBracketFrame {
  readonly buckets: BracketBucket;
  readonly emptyBraces: number;
  readonly previous?: PendingBracketFrame;
}

export interface PendingLatexReferenceState {
  readonly trivia: readonly PendingReferenceCommand[];
  readonly braceDepth: number;
  readonly braceWaiters?: PendingBraceGroup;
  readonly bracketFrames?: PendingBracketFrame;
}

export interface CompletedPendingReferenceArgument {
  readonly kind: LatexReferenceKind;
  readonly command: string;
  readonly keyList: boolean;
  readonly commandFrom: number;
  readonly contentFrom: number;
  readonly contentTo: number;
}

export interface LatexReferenceScanState {
  openLiteralEnvironment: string | null;
  atLineStart?: boolean;
  pending?: PendingLatexReferenceState;
}

export interface LatexReferenceChunkResult {
  references: LatexReference[];
  /** Next document offset where the following chunk can safely resume. */
  nextSafeOffset: number;
  /** True when an incomplete construct exceeded the chunk rollback window. */
  exceededRollbackLimit: boolean;
  /** Commands with arguments that could continue beyond this chunk. */
  pendingReferenceCommands?: number[];
  /** Arguments opened in an earlier chunk that closed before nextSafeOffset. */
  completedPendingArguments?: CompletedPendingReferenceArgument[];
  state: LatexReferenceScanState;
}

/** Only the most recent commands can use the viewport's four lookahead
 * probes. Older waiters remain on the stacks for exact resolution. */
export function pendingReferenceCommandStarts(pending?: PendingLatexReferenceState): number[] {
  if (!pending) return [];
  const starts = new Set<number>();
  const add = (commands: readonly PendingReferenceCommand[]) => {
    for (let i = commands.length - 1; i >= 0 && i >= commands.length - 4; i--) starts.add(commands[i].commandFrom);
  };
  add(pending.trivia);
  let group = pending.braceWaiters;
  for (let i = 0; group && i < 4; i++, group = group.previous) add(group.commands);
  let remaining = 4;
  for (let frame = pending.bracketFrames; frame && remaining; frame = frame.previous) {
    let bucket: BracketBucket | undefined = frame.buckets;
    while (bucket && remaining) {
      if (bucket.commands.recent.length) { add(bucket.commands.recent); remaining--; }
      bucket = bucket.previousWaiting;
    }
  }
  return [...starts].sort((left, right) => left - right).slice(-4);
}

class PendingReferenceTracker {
  private trivia: PendingReferenceCommand[];
  private braceDepth: number;
  private braceWaiters?: PendingBraceGroup;
  private bracketFrames?: PendingBracketFrame;
  private activations: Array<{ at: number; command: PendingReferenceCommand }> = [];

  constructor(initial?: PendingLatexReferenceState) {
    this.trivia = initial ? [...initial.trivia] : [];
    this.braceDepth = initial?.braceDepth ?? 0;
    this.braceWaiters = initial?.braceWaiters;
    this.bracketFrames = initial?.bracketFrames;
  }

  hasActive(): boolean {
    return this.trivia.length > 0 || !!this.braceWaiters || !!this.bracketFrames || this.activations.length > 0;
  }

  schedule(at: number, command: PendingReferenceCommand): void {
    this.activations.push({ at, command });
  }

  activateUpTo(offset: number): void {
    if (this.activations.length === 0) return;
    let remaining: Array<{ at: number; command: PendingReferenceCommand }> | null = null;
    for (const entry of this.activations) {
      if (entry.at <= offset) this.trivia.push(entry.command);
      else (remaining ??= []).push(entry);
    }
    this.activations = remaining ?? [];
  }

  clearTrivia(): void {
    if (this.trivia.length > 0) this.trivia = [];
  }

  snapshot(): PendingLatexReferenceState | undefined {
    if (!this.trivia.length && !this.braceWaiters && !this.bracketFrames) return undefined;
    return {
      trivia: this.trivia,
      braceDepth: this.braceDepth,
      braceWaiters: this.braceWaiters,
      bracketFrames: this.bracketFrames
    };
  }

  private pushBracketBucket(values: PendingReferenceCommand[]): void {
    const commands = { values, recent: values.slice(-4) };
    const top = this.bracketFrames;
    if (!top || top.emptyBraces > 0) {
      // Ordinary brackets within braces cannot affect an outer option.
      if (!values.length) return;
      const previous = top && { ...top, emptyBraces: top.emptyBraces - 1 };
      this.bracketFrames = { buckets: bracketBucket(commands), emptyBraces: 0, previous };
    } else {
      this.bracketFrames = { ...top, buckets: bracketBucket(commands, top.buckets) };
    }
  }

  private enterBrace(): void {
    const top = this.bracketFrames;
    if (top) this.bracketFrames = { ...top, emptyBraces: top.emptyBraces + 1 };
  }

  private leaveBrace(): void {
    const top = this.bracketFrames;
    if (!top) return;
    const parent = top.previous;
    if (top.emptyBraces > 0) {
      this.bracketFrames = { ...top, emptyBraces: top.emptyBraces - 1 };
    } else if (parent && parent.emptyBraces > 0) {
      this.bracketFrames = { ...top, previous: { ...parent, emptyBraces: parent.emptyBraces - 1 } };
    } else if (parent) {
      this.bracketFrames = { ...parent, buckets: mergeBuckets(parent.buckets, top.buckets) };
    }
  }

  onChar(
    chunk: string,
    index: number,
    chunkOffset: number,
    onCompleted: (argument: CompletedPendingReferenceArgument) => void
  ): void {
    if (this.activations.length > 0) this.activateUpTo(index);
    const code = chunk.charCodeAt(index);
    if (code <= 32 || (code >= 127 && /\s/.test(chunk[index]))) return;

    if (this.trivia.length > 0) {
      const waiting = this.trivia;
      this.trivia = [];
      if (code === 91 /* [ */) {
        const contentFrom = chunkOffset + index + 1;
        const bucket = waiting.map((command) => ({
          ...command,
          contentFrom,
          isKeyArgument: command.argumentKind === "optional"
        }));
        this.pushBracketBucket(bucket);
        return;
      }
      if (code === 123 /* { */) {
        const contentFrom = chunkOffset + index + 1;
        const mandatory = waiting
          .filter((command) => command.argumentKind === "mandatory")
          .map((command) => ({ ...command, contentFrom, isKeyArgument: true }));
        if (mandatory.length > 0) {
          this.braceDepth += 1;
          this.braceWaiters = { depth: this.braceDepth, commands: mandatory, previous: this.braceWaiters };
        } else if (this.braceWaiters) {
          this.braceDepth += 1;
        }
        this.enterBrace();
        return;
      }
    }

    if (code === 123 /* { */) {
      if (this.braceWaiters) this.braceDepth += 1;
      this.enterBrace();
      return;
    }

    if (code === 125 /* } */) {
      if (this.braceWaiters) {
        const top = this.braceWaiters;
        if (top.depth === this.braceDepth) {
          this.braceWaiters = top.previous;
          for (const command of top.commands) {
            onCompleted({
              kind: command.kind,
              command: command.command,
              keyList: command.keyList,
              commandFrom: command.commandFrom,
              contentFrom: command.contentFrom!,
              contentTo: chunkOffset + index
            });
            const nextRead = command.argumentsRead + 1;
            if (nextRead < command.maximumArguments) {
              this.trivia.push({ ...command, argumentsRead: nextRead, contentFrom: undefined, isKeyArgument: undefined });
            }
          }
        }
        this.braceDepth = Math.max(0, this.braceDepth - 1);
        if (!this.braceWaiters) this.braceDepth = 0;
      }
      this.leaveBrace();
      return;
    }

    if (code === 91 /* [ */) {
      if (this.bracketFrames) this.pushBracketBucket([]);
      return;
    }

    const top = this.bracketFrames;
    if (code === 93 /* ] */ && top && top.emptyBraces === 0) {
      const parent = top.previous;
      this.bracketFrames = top.buckets.previous
        ? { ...top, buckets: top.buckets.previous }
        : parent && { ...parent, emptyBraces: parent.emptyBraces + 1 };
      for (const command of commandsIn(top.buckets.commands)) {
        if (command.isKeyArgument) {
          onCompleted({
            kind: command.kind,
            command: command.command,
            keyList: command.keyList,
            commandFrom: command.commandFrom,
            contentFrom: command.contentFrom!,
            contentTo: chunkOffset + index
          });
          const nextRead = command.argumentsRead + 1;
          if (nextRead < command.maximumArguments) {
            this.trivia.push({ ...command, argumentsRead: nextRead, contentFrom: undefined, isKeyArgument: undefined });
          }
        } else {
          this.trivia.push({ ...command, contentFrom: undefined, isKeyArgument: undefined });
        }
      }
    }
  }
}

const MAX_INCOMPLETE_ROLLBACK = 4_096;

function hasIncompleteReferenceArguments(
  chunk: string,
  lastEnd: number,
  spec: LatexReferenceCommandSpec,
  cache: LatexArgumentCache
): boolean {
  let cursor = skipLatexTrivia(chunk, lastEnd);
  if (spec.argumentKind === "optional") {
    return cursor >= chunk.length || chunk[cursor] === "[";
  }
  while (chunk[cursor] === "[") {
    const optional = readLatexBalancedArgument(chunk, cursor, "[", "]", cache);
    if (!optional) return true;
    cursor = skipLatexTrivia(chunk, optional.to);
  }
  return cursor >= chunk.length || chunk[cursor] === "{";
}

/**
 * Scan one chunk of a LaTeX document while preserving literal-environment and
 * boundary state so progressive viewport scans avoid O(N^2) prefix rescans.
 */
export function scanLatexReferencesChunk(
  chunk: string,
  chunkOffset: number,
  state: LatexReferenceScanState,
  isEndOfDocument: boolean
): LatexReferenceChunkResult {
  let index = 0;
  let openLiteralEnvironment = state.openLiteralEnvironment;
  const references: LatexReference[] = [];
  const completedPendingArguments: CompletedPendingReferenceArgument[] = [];
  let safeEnd = chunk.length;
  const closeLiteral = (start: number, name: string) => {
    const close = literalEnvironmentEnd(chunk, start, name, state.atLineStart ?? false);
    // A viewport boundary isn't evidence of the end of a minted line.
    if (close && !isEndOfDocument && literalEndRequiresOwnLine(name) && chunk.indexOf("\n", close.to) < 0) {
      // Trailing spaces may be longer than the usual marker overlap.
      safeEnd = Math.min(safeEnd, close.from);
      return null;
    }
    return close;
  };
  const atLineStart = (offset: number): boolean => {
    let last = offset - 1;
    while (last >= 0 && " \t\r".includes(chunk[last])) last--;
    return last < 0 ? state.atLineStart ?? false : chunk[last] === "\n";
  };

  if (openLiteralEnvironment !== null) {
    const close = closeLiteral(0, openLiteralEnvironment);
    if (!close) {
      if (!isEndOfDocument) safeEnd = Math.min(safeEnd, Math.max(0, chunk.length - (openLiteralEnvironment.length + 64)));
      return {
        references,
        nextSafeOffset: chunkOffset + safeEnd,
        exceededRollbackLimit: false,
        pendingReferenceCommands: pendingReferenceCommandStarts(state.pending),
        completedPendingArguments,
        state: { openLiteralEnvironment, atLineStart: atLineStart(safeEnd), pending: state.pending }
      };
    }
    index = close.to;
    openLiteralEnvironment = null;
  }

  const cache = createLatexArgumentCache(chunk, !isEndOfDocument);
  const tracker = new PendingReferenceTracker(state.pending);
  let pendingAtSafeEnd: PendingLatexReferenceState | undefined;
  let capturedSafeEndPending = false;
  let exceededRollbackLimit = false;
  const rollbackIfNearEnd = (position: number) => {
    if (isEndOfDocument) return;
    if (!capturedSafeEndPending && position < safeEnd) {
      tracker.activateUpTo(position);
      pendingAtSafeEnd = tracker.snapshot();
      capturedSafeEndPending = true;
    }
    safeEnd = Math.min(safeEnd, position);
    if (chunk.length - position > MAX_INCOMPLETE_ROLLBACK) exceededRollbackLimit = true;
  };
  const recordCompletedPending = (argument: CompletedPendingReferenceArgument) => {
    if (argument.contentFrom >= chunkOffset) {
      const content = chunk.slice(argument.contentFrom - chunkOffset, argument.contentTo - chunkOffset);
      for (const key of extractLatexReferenceKeys(content, argument.contentFrom, argument.kind, argument.command, argument.keyList)) references.push(key);
    } else {
      completedPendingArguments.push(argument);
    }
  };

  while (index < chunk.length) {
    const code = chunk.charCodeAt(index);
    if (code === 37 /* % */ && !isLatexEscaped(chunk, index)) {
      if (!capturedSafeEndPending) tracker.activateUpTo(index);
      const commentEnd = skipLatexComment(chunk, index);
      if (!isEndOfDocument && commentEnd >= chunk.length) rollbackIfNearEnd(index);
      index = commentEnd;
      continue;
    }
    if (code !== 92 /* \ */) {
      if (!capturedSafeEndPending && tracker.hasActive()) {
        tracker.onChar(chunk, index, chunkOffset, recordCompletedPending);
      }
      index += 1;
      continue;
    }
    if (!isEndOfDocument && index === chunk.length - 1) {
      rollbackIfNearEnd(index);
      break;
    }
    const nextCode = chunk.charCodeAt(index + 1);
    if (nextCode === 118 /* v */ || nextCode === 86 /* V */ || nextCode === 108 /* l */ || nextCode === 109 /* m */) {
      const literalEnd = cache.readLiteral(index);
      if (literalEnd !== null) {
        if (!isEndOfDocument && literalEnd >= chunk.length) rollbackIfNearEnd(index);
        if (!capturedSafeEndPending) {
          tracker.activateUpTo(index);
          tracker.clearTrivia();
        }
        index = literalEnd;
        continue;
      }
    }
    const command = readLatexCommandAt(chunk, index);
    if (!command) {
      if (!capturedSafeEndPending) {
        tracker.activateUpTo(index);
        tracker.clearTrivia();
      }
      index += 1;
      continue;
    }
    if (!isEndOfDocument && command.to >= chunk.length) {
      rollbackIfNearEnd(command.from);
      break;
    }
    if (!capturedSafeEndPending) {
      tracker.activateUpTo(index);
      tracker.clearTrivia();
    }
    if (command.name === "begin") {
      // An invalid header cannot become opaque later. Only reconsider a
      // prefix that could still turn into a literal environment.
      const literal = literalEnvironmentBegin(chunk, command.from);
      if (literal === undefined) rollbackIfNearEnd(command.from);
      if (literal) {
        const close = closeLiteral(literal.to, literal.name);
        if (close) {
          index = close.to;
          continue;
        }
        if (safeEnd >= literal.to) {
          openLiteralEnvironment = literal.name;
          if (!isEndOfDocument) {
            if (!capturedSafeEndPending) {
              pendingAtSafeEnd = tracker.snapshot();
              capturedSafeEndPending = true;
            }
            safeEnd = Math.min(safeEnd, Math.max(literal.to, chunk.length - (literal.name.length + 64)));
          }
        }
        break;
      }
    }
    const spec = classifyLatexReferenceCommand(command.name);
    if (spec) {
      const argumentsFound = spec.argumentKind === "optional"
        ? readLatexOptionalArguments(chunk, command.to, spec.maximumArguments, cache)
        : readLatexMandatoryArguments(chunk, command.to, spec.maximumArguments, cache);
      for (const argument of argumentsFound) {
        for (const range of keyRanges(chunk, argument, spec.keyList)) {
          references.push({
            kind: spec.kind,
            command: command.name,
            key: range.key,
            from: chunkOffset + range.from,
            to: chunkOffset + range.to
          });
        }
      }
      if (!isEndOfDocument && !capturedSafeEndPending) {
        const lastEnd = argumentsFound.at(-1)?.to ?? command.to;
        if (argumentsFound.length < spec.maximumArguments && hasIncompleteReferenceArguments(chunk, lastEnd, spec, cache)) {
          // Track incomplete reference arguments across chunks without pinning
          // the lexical checkpoint back to this command's opening token.
          tracker.schedule(lastEnd, {
            commandFrom: chunkOffset + command.from,
            command: command.name,
            kind: spec.kind,
            argumentKind: spec.argumentKind,
            maximumArguments: spec.maximumArguments,
            keyList: spec.keyList,
            argumentsRead: argumentsFound.length
          });
        }
      }
    }
    index = command.to;
  }

  if (!capturedSafeEndPending) tracker.activateUpTo(safeEnd);
  const nextPending = capturedSafeEndPending ? pendingAtSafeEnd : tracker.snapshot();
  references.sort((left, right) => left.from - right.from || left.to - right.to);
  return {
    references,
    nextSafeOffset: chunkOffset + safeEnd,
    exceededRollbackLimit,
    pendingReferenceCommands: pendingReferenceCommandStarts(nextPending),
    completedPendingArguments,
    state: { openLiteralEnvironment, atLineStart: atLineStart(safeEnd), pending: nextPending }
  };
}

/** Read only the command at offset zero. The caller has already verified its lexical context. */
export function findLatexReferencesForCommand(source: string, offset: number, partial = false): LatexReference[] {
  return probeLatexReferenceCommand(source, offset, partial).references;
}

export function probeLatexReferenceCommand(source: string, offset: number, partial = false): { references: LatexReference[]; incomplete: boolean } {
  const command = readLatexCommandAt(source, 0);
  const spec = command && classifyLatexReferenceCommand(command.name);
  if (!command || !spec) return { references: [], incomplete: false };
  const cache = createLatexArgumentCache(source, partial);
  const args = spec.argumentKind === "optional"
    ? readLatexOptionalArguments(source, command.to, spec.maximumArguments, cache)
    : readLatexMandatoryArguments(source, command.to, spec.maximumArguments, cache);
  const references = args.flatMap((argument) => keyRanges(source, argument, spec.keyList).map(({ key, from, to }) =>
    ({ kind: spec.kind, command: command.name, key, from: offset + from, to: offset + to })));
  const incomplete = args.length < spec.maximumArguments
    && hasIncompleteReferenceArguments(source, args.at(-1)?.to ?? command.to, spec, cache);
  return { references, incomplete };
}

/**
 * Return individual keys inside visible citation and cross-reference commands.
 * Nested commands remain visible, for example a citation in a caption option.
 */
export function findLatexReferences(source: string): LatexReference[] {
  const cache = createLatexArgumentCache(source);
  const references: LatexReference[] = [];
  forEachLatexCommand(source, (command) => {
    const spec = classifyLatexReferenceCommand(command.name);
    if (!spec) return;
    const argumentsFound = spec.argumentKind === "optional"
      ? readLatexOptionalArguments(source, command.to, spec.maximumArguments, cache)
      : readLatexMandatoryArguments(source, command.to, spec.maximumArguments, cache);
    for (const argument of argumentsFound) {
      for (const range of keyRanges(source, argument, spec.keyList)) {
        references.push({ kind: spec.kind, command: command.name, ...range });
      }
    }
  }, cache);
  return references.sort((left, right) => left.from - right.from || left.to - right.to);
}

function hasMacroParameter(key: string): boolean {
  // Parameterized definitions such as \label{fig:#1} are templates, not
  // concrete reference targets. Keep fixed keys in definitions discoverable.
  for (let index = 0; index < key.length - 1; index += 1) {
    if (key[index] === "#" && /[1-9]/.test(key[index + 1]) && !isLatexEscaped(key, index)) return true;
  }
  return false;
}

export function findLatexSourceReferenceDefinitions(source: string, kind?: LatexReferenceKind): LatexReferenceDefinition[] {
  const cache = createLatexArgumentCache(source);
  const definitions: LatexReferenceDefinition[] = [];
  const filter = kind === "citation" ? "bibitem" : kind;
  forEachLatexCommand(source, (command) => {
    const name = command.name;
    if (name !== "label" && name !== "hypertarget" && name !== "bibitem") return;
    if (filter && name !== filter) return;
    const argument = readLatexMandatoryArguments(source, command.to, 1, cache)[0];
    if (!argument) return;
    const range = keyRanges(source, argument)[0];
    if (!range || hasMacroParameter(range.key)) return;
    definitions.push({
      key: range.key, command: name, targetFrom: command.from, targetTo: argument.to, source: name
    });
  }, cache);
  return definitions;
}

function definitionsFromBibtex(source: string): LatexReferenceDefinition[] {
  return findBibtexEntryKeys(source).map((entry) => ({
    key: entry.key,
    command: "bibtex",
    targetFrom: entry.entryFrom,
    targetTo: entry.entryTo,
    source: "bibtex"
  }));
}

export function findLatexReferenceDefinitions(
  source: string,
  kind: LatexReferenceKind,
  bibtex = false
): LatexReferenceDefinition[] {
  if (bibtex) return kind === "citation" ? definitionsFromBibtex(source) : [];
  return findLatexSourceReferenceDefinitions(source, kind);
}

export function lineAndColumnAt(source: string, offset: number): { line: number; column: number } {
  const boundedOffset = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < boundedOffset; index += 1) {
    if (source[index] !== "\n") continue;
    line += 1;
    lineStart = index + 1;
  }
  return { line, column: boundedOffset - lineStart + 1 };
}
