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
  isIncompleteInlineLatexLiteral,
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
  const active = unfinishedReferenceArgument(source, commandEnd, spec);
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

export interface LatexReferenceScanState {
  openLiteralEnvironment: string | null;
  atLineStart?: boolean;
}

export interface LatexReferenceChunkResult {
  references: LatexReference[];
  /** Next document offset where the following chunk can safely resume. */
  nextSafeOffset: number;
  /** True when an incomplete construct exceeded the chunk rollback window. */
  exceededRollbackLimit: boolean;
  /** Commands with arguments that could continue beyond this chunk. */
  pendingReferenceCommands?: number[];
  state: LatexReferenceScanState;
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
  const pendingReferenceCommands: number[] = [];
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
        state: { openLiteralEnvironment, atLineStart: atLineStart(safeEnd) }
      };
    }
    index = close.to;
    openLiteralEnvironment = null;
  }

  const cache = createLatexArgumentCache(chunk);
  // Only a header on the final line can be cut off by the chunk boundary.
  const lastLineStart = isEndOfDocument ? chunk.length : chunk.lastIndexOf("\n") + 1;
  let exceededRollbackLimit = false;
  const rollbackIfNearEnd = (position: number) => {
    if (isEndOfDocument) return;
    safeEnd = Math.min(safeEnd, position);
    if (chunk.length - position > MAX_INCOMPLETE_ROLLBACK) exceededRollbackLimit = true;
  };

  while (index < chunk.length) {
    const code = chunk.charCodeAt(index);
    if (code === 37 /* % */ && !isLatexEscaped(chunk, index)) {
      const commentEnd = skipLatexComment(chunk, index);
      if (!isEndOfDocument && commentEnd >= chunk.length) rollbackIfNearEnd(index);
      index = commentEnd;
      continue;
    }
    if (code !== 92 /* \ */) {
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
        index = literalEnd;
        continue;
      }
      if (index >= lastLineStart && index < safeEnd && isIncompleteInlineLatexLiteral(chunk, index)) {
        rollbackIfNearEnd(index);
      }
    }
    const command = readLatexCommandAt(chunk, index);
    if (!command) {
      index += 1;
      continue;
    }
    if (!isEndOfDocument && command.to >= chunk.length) {
      rollbackIfNearEnd(command.from);
      break;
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
      if (!isEndOfDocument) {
        const lastEnd = argumentsFound.at(-1)?.to ?? command.to;
        if (argumentsFound.length < spec.maximumArguments && hasIncompleteReferenceArguments(chunk, lastEnd, spec, cache)) {
          rollbackIfNearEnd(command.from);
          pendingReferenceCommands.push(chunkOffset + command.from);
        }
      }
    }
    index = command.to;
  }

  references.sort((left, right) => left.from - right.from || left.to - right.to);
  return {
    references,
    nextSafeOffset: chunkOffset + safeEnd,
    exceededRollbackLimit,
    pendingReferenceCommands,
    state: { openLiteralEnvironment, atLineStart: atLineStart(safeEnd) }
  };
}

/** Read only the command at offset zero. The caller has already verified its lexical context. */
export function findLatexReferencesForCommand(source: string, offset: number): LatexReference[] {
  const command = readLatexCommandAt(source, 0);
  const spec = command && classifyLatexReferenceCommand(command.name);
  if (!command || !spec) return [];
  const cache = createLatexArgumentCache(source);
  const args = spec.argumentKind === "optional"
    ? readLatexOptionalArguments(source, command.to, spec.maximumArguments, cache)
    : readLatexMandatoryArguments(source, command.to, spec.maximumArguments, cache);
  return args.flatMap((argument) => keyRanges(source, argument, spec.keyList).map(({ key, from, to }) =>
    ({ kind: spec.kind, command: command.name, key, from: offset + from, to: offset + to })));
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
