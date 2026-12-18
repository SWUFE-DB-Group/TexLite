/**
 * Offset-preserving lexical helpers shared by LaTeX reference, dependency,
 * outline-adjacent, and completion logic. This is intentionally a scanner,
 * not a TeX expansion engine: it understands comments, literal forms, command
 * boundaries, and balanced arguments without assigning package semantics.
 */

import {
  inlineLatexLiteralEnd,
  literalEnvironmentEnd,
  literalEnvironmentNames
} from "./latexLiterals.js";

export interface LatexCommand {
  name: string;
  from: number;
  to: number;
}

export interface LatexArgumentSpan {
  from: number;
  to: number;
  contentFrom: number;
  contentTo: number;
}

export interface LatexArgumentCache {
  readonly source: string;
  braceMatches: Map<number, number> | null;
  bracketMatches: Map<number, number> | null;
}

const DIRECT_ARGUMENT_SCAN_LIMIT = 512;

export function createLatexArgumentCache(source: string): LatexArgumentCache {
  return { source, braceMatches: null, bracketMatches: null };
}

function maybeInlineLiteralEnd(source: string, index: number): number | null {
  const next = source.charCodeAt(index + 1);
  if (next !== 118 /* v */ && next !== 86 /* V */ && next !== 108 /* l */ && next !== 109 /* m */) {
    return null;
  }
  return inlineLatexLiteralEnd(source, index);
}

interface OpaqueScanSkip {
  end: number;
  headerBraceFrom?: number;
  headerBraceTo?: number;
}

function skipOpaqueInScan(source: string, index: number): OpaqueScanSkip | null {
  const literalEnd = maybeInlineLiteralEnd(source, index);
  if (literalEnd !== null) return { end: literalEnd };
  if (source.charCodeAt(index + 1) !== 98 /* b */) return null;
  const command = readLatexCommandAt(source, index);
  if (!command || command.name !== "begin") return null;
  const start = skipLatexTrivia(source, command.to);
  if (source[start] !== "{") return null;
  const limit = Math.min(source.length, start + 128);
  let close = -1;
  for (let cursor = start + 1; cursor < limit; cursor += 1) {
    const ch = source.charCodeAt(cursor);
    if (ch === 37 /* % */ && !isLatexEscaped(source, cursor)) {
      cursor = skipLatexComment(source, cursor) - 1;
      continue;
    }
    if (ch === 123 /* { */) return null;
    if (ch === 125 /* } */) {
      close = cursor;
      break;
    }
  }
  if (close < 0) return null;
  const name = source.slice(start + 1, close).replace(/%[^\n]*/g, "").trim();
  if (!literalEnvironments.has(name)) return null;
  return {
    end: literalEnvironmentEnd(source, close + 1, name)?.to ?? source.length,
    headerBraceFrom: start,
    headerBraceTo: close
  };
}

function buildBraceMatches(source: string): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const ch = source.charCodeAt(index);
    if (ch === 92 /* \ */ && index + 1 < source.length) {
      const opaque = skipOpaqueInScan(source, index);
      if (opaque !== null) {
        // Preserve the \begin{verbatim} header brace pair so subsequent
        // skipLiteralEnvironment lookups still find the environment name.
        if (opaque.headerBraceFrom !== undefined && opaque.headerBraceTo !== undefined) {
          matches.set(opaque.headerBraceFrom, opaque.headerBraceTo);
        }
        index = opaque.end - 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === 37 /* % */) {
      index = skipLatexComment(source, index) - 1;
      continue;
    }
    if (ch === 123 /* { */) {
      stack.push(index);
    } else if (ch === 125 /* } */ && stack.length > 0) {
      matches.set(stack.pop()!, index);
    }
  }
  return matches;
}

interface BracketNode {
  pos: number;
  next: BracketNode | null;
}

interface BracketBucket {
  head: BracketNode;
  tail: BracketNode;
}

function buildBracketMatches(source: string): Map<number, number> {
  const matches = new Map<number, number>();
  // Track open '[' positions by (braceDepth, bracketDepth) using per-brace
  // frames. When '}' closes a brace group, any '[' left open inside it now
  // shares the enclosing frame's brace depth and aligns from the top of the
  // stack with outer openers. Merging shorter-into-longer with O(1) linked
  // buckets keeps total work strictly O(N) while matching uncached
  // readLatexBalancedArgument on every '[' (including \cite[{[}]{key}).
  const frames: BracketBucket[][] = [[]];
  for (let index = 0; index < source.length; index += 1) {
    const ch = source.charCodeAt(index);
    if (ch === 92 /* \ */ && index + 1 < source.length) {
      const opaque = skipOpaqueInScan(source, index);
      if (opaque !== null) {
        index = opaque.end - 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === 37 /* % */) {
      index = skipLatexComment(source, index) - 1;
      continue;
    }
    if (ch === 91 /* [ */) {
      const node: BracketNode = { pos: index, next: null };
      frames[frames.length - 1].push({ head: node, tail: node });
    } else if (ch === 123 /* { */) {
      if (frames.length > 1 || frames[0].length > 0) frames.push([]);
    } else if (ch === 125 /* } */) {
      if (frames.length > 1) {
        const closed = frames.pop()!;
        if (closed.length > 0) {
          let target = frames[frames.length - 1];
          let merged = closed;
          if (merged.length > target.length) {
            frames[frames.length - 1] = merged;
            merged = target;
            target = frames[frames.length - 1];
          }
          const offset = target.length - merged.length;
          for (let i = 0; i < merged.length; i += 1) {
            target[offset + i].tail.next = merged[i].head;
            target[offset + i].tail = merged[i].tail;
          }
        }
      }
    } else if (ch === 93 /* ] */) {
      const bucket = frames[frames.length - 1].pop();
      if (bucket) {
        for (let node: BracketNode | null = bucket.head; node; node = node.next) {
          matches.set(node.pos, index);
        }
      }
    }
  }
  return matches;
}

const literalEnvironments = new Set<string>(literalEnvironmentNames);

function isCommandNameCharacter(character: string): boolean {
  return /[A-Za-z@0-9:_-]/.test(character);
}

export function isLatexEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

export function isLatexCommentStart(source: string, index: number): boolean {
  return source[index] === "%" && !isLatexEscaped(source, index);
}

export function skipLatexComment(source: string, index: number): number {
  const newline = source.indexOf("\n", index);
  return newline === -1 ? source.length : newline;
}

export function skipLatexTrivia(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (/\s/.test(source[index])) {
      index += 1;
      continue;
    }
    if (isLatexCommentStart(source, index)) {
      index = skipLatexComment(source, index);
      continue;
    }
    break;
  }
  return index;
}

/** Read one balanced braced or bracketed argument without changing offsets. */
export function readLatexBalancedArgument(
  source: string,
  start: number,
  opening: string,
  closing: string,
  cache?: LatexArgumentCache
): LatexArgumentSpan | null {
  if (source[start] !== opening) return null;
  const activeCache = cache?.source === source ? cache : undefined;
  const isBrace = opening === "{" && closing === "}";
  const isBracket = opening === "[" && closing === "]";
  if (activeCache) {
    if (isBrace && activeCache.braceMatches) {
      const closeIndex = activeCache.braceMatches.get(start);
      return closeIndex === undefined ? null : { from: start, to: closeIndex + 1, contentFrom: start + 1, contentTo: closeIndex };
    }
    if (isBracket && activeCache.bracketMatches) {
      const closeIndex = activeCache.bracketMatches.get(start);
      return closeIndex === undefined ? null : { from: start, to: closeIndex + 1, contentFrom: start + 1, contentTo: closeIndex };
    }
  }
  const scanLimit = activeCache && (isBrace || isBracket)
    ? Math.min(source.length, start + DIRECT_ARGUMENT_SCAN_LIMIT)
    : source.length;
  let depth = 0;
  let braceDepth = 0;
  for (let index = start; index < scanLimit; index += 1) {
    const character = source[index];
    if (character === "\\" && index + 1 < source.length) {
      index += 1;
      continue;
    }
    if (isLatexCommentStart(source, index)) {
      index = skipLatexComment(source, index) - 1;
      continue;
    }
    // Braced content inside an optional argument can contain literal square
    // brackets, which must not close its outer option.
    if (opening === "[") {
      if (character === "{") {
        braceDepth += 1;
        continue;
      }
      if (character === "}" && braceDepth > 0) {
        braceDepth -= 1;
        continue;
      }
      if (braceDepth > 0) continue;
    }
    if (character === opening) {
      depth += 1;
      continue;
    }
    if (character !== closing) continue;
    depth -= 1;
    if (depth === 0) {
      return {
        from: start,
        to: index + 1,
        contentFrom: start + 1,
        contentTo: index
      };
    }
  }
  if (!activeCache) return null;
  if (isBrace) {
    activeCache.braceMatches = buildBraceMatches(source);
    const closeIndex = activeCache.braceMatches.get(start);
    return closeIndex === undefined ? null : { from: start, to: closeIndex + 1, contentFrom: start + 1, contentTo: closeIndex };
  }
  if (isBracket) {
    activeCache.bracketMatches = buildBracketMatches(source);
    const closeIndex = activeCache.bracketMatches.get(start);
    return closeIndex === undefined ? null : { from: start, to: closeIndex + 1, contentFrom: start + 1, contentTo: closeIndex };
  }
  return null;
}

export function readLatexMandatoryArguments(
  source: string,
  start: number,
  maximum: number,
  cache?: LatexArgumentCache
): LatexArgumentSpan[] {
  const argumentsFound: LatexArgumentSpan[] = [];
  let index = start;
  while (argumentsFound.length < maximum) {
    index = skipLatexTrivia(source, index);
    while (source[index] === "[") {
      const optional = readLatexBalancedArgument(source, index, "[", "]", cache);
      if (!optional) return argumentsFound;
      index = skipLatexTrivia(source, optional.to);
    }
    if (source[index] !== "{") break;
    const mandatory = readLatexBalancedArgument(source, index, "{", "}", cache);
    if (!mandatory) break;
    argumentsFound.push(mandatory);
    index = mandatory.to;
  }
  return argumentsFound;
}

export function readLatexOptionalArguments(
  source: string,
  start: number,
  maximum: number,
  cache?: LatexArgumentCache
): LatexArgumentSpan[] {
  const argumentsFound: LatexArgumentSpan[] = [];
  let index = start;
  while (argumentsFound.length < maximum) {
    index = skipLatexTrivia(source, index);
    if (source[index] !== "[") break;
    const optional = readLatexBalancedArgument(source, index, "[", "]", cache);
    if (!optional) break;
    argumentsFound.push(optional);
    index = optional.to;
  }
  return argumentsFound;
}

export function readLatexCommandAt(source: string, start: number): LatexCommand | null {
  if (source[start] !== "\\" || start + 1 >= source.length) return null;
  let index = start + 1;
  if (!/[A-Za-z@]/.test(source[index])) {
    return { name: source[index], from: start, to: index + 1 };
  }
  while (index < source.length && isCommandNameCharacter(source[index])) index += 1;
  const name = source.slice(start + 1, index);
  if (source[index] === "*") index += 1;
  return { name, from: start, to: index };
}

function skipLiteralEnvironment(source: string, command: LatexCommand, cache: LatexArgumentCache): number {
  if (command.name !== "begin") return command.to;
  const environment = readLatexMandatoryArguments(source, command.to, 1, cache)[0];
  if (!environment) return command.to;
  const name = source.slice(environment.contentFrom, environment.contentTo).trim();
  if (!literalEnvironments.has(name)) return command.to;
  return literalEnvironmentEnd(source, environment.to, name)?.to ?? source.length;
}

/**
 * Visit visible TeX commands in source order. Commands nested in arguments are
 * intentionally still visited; commands in comments and literal source forms
 * are not.
 */
export function forEachLatexCommand(
  source: string,
  visitor: (command: LatexCommand) => void,
  cache?: LatexArgumentCache
): void {
  const activeCache = cache?.source === source ? cache : createLatexArgumentCache(source);
  let index = 0;
  while (index < source.length) {
    const code = source.charCodeAt(index);
    if (code === 37 /* % */ && !isLatexEscaped(source, index)) {
      index = skipLatexComment(source, index);
      continue;
    }
    if (code !== 92 /* \ */) {
      index += 1;
      continue;
    }
    const literalEnd = maybeInlineLiteralEnd(source, index);
    if (literalEnd !== null) {
      index = literalEnd;
      continue;
    }
    const command = readLatexCommandAt(source, index);
    if (!command) {
      index += 1;
      continue;
    }
    const environmentEnd = skipLiteralEnvironment(source, command, activeCache);
    if (environmentEnd > command.to) {
      index = environmentEnd;
      continue;
    }
    visitor(command);
    index = command.to;
  }
}
