export interface LatexCommandArgument {
  optional: boolean;
}

interface BalancedBraceCache {
  readonly source: string;
  matches: Map<number, number> | null;
}

const DIRECT_BALANCED_SCAN_LIMIT = 512;

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 13 || code === 10;
}

function isUnicodeWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || (code >= 128 && /\s/.test(String.fromCharCode(code)));
}

function skipWhitespace(source: string, position: number): number {
  let cursor = position;
  while (cursor < source.length && isAsciiWhitespace(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function skipUnicodeWhitespace(source: string, position: number, end: number): number {
  let cursor = position;
  while (cursor < end && isUnicodeWhitespace(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function isCommandNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 64;
}

function isCommandNameChar(code: number): boolean {
  return isCommandNameStart(code) || (code >= 48 && code <= 57) || code === 58 || code === 95;
}

function buildBalancedBraceMatches(source: string): Map<number, number> {
  const matches = new Map<number, number>();
  const stack: number[] = [];
  for (let cursor = 0; cursor < source.length; cursor += 1) {
    const ch = source.charCodeAt(cursor);
    if (ch === 92 /* \ */) {
      cursor += 1;
      continue;
    }
    if (ch === 123 /* { */) {
      stack.push(cursor);
    } else if (ch === 125 /* } */ && stack.length > 0) {
      matches.set(stack.pop()!, cursor);
    }
  }
  return matches;
}

function readBalancedRange(
  source: string,
  start: number,
  open = "{",
  close = "}",
  cache?: BalancedBraceCache
): { from: number; to: number } | null {
  const from = skipWhitespace(source, start);
  if (source[from] !== open) return null;
  const activeCache = cache?.source === source && open === "{" && close === "}" ? cache : undefined;
  if (activeCache?.matches) {
    const closeIndex = activeCache.matches.get(from);
    return closeIndex === undefined ? null : { from, to: closeIndex + 1 };
  }
  const limit = activeCache ? Math.min(source.length, from + DIRECT_BALANCED_SCAN_LIMIT) : source.length;
  let depth = 1;
  for (let cursor = from + 1; cursor < limit; cursor += 1) {
    if (source[cursor] === "\\") {
      cursor += 1;
      continue;
    }
    if (source[cursor] === open) depth += 1;
    else if (source[cursor] === close && --depth === 0) {
      return { from, to: cursor + 1 };
    }
  }
  if (!activeCache) return null;
  activeCache.matches = buildBalancedBraceMatches(source);
  const closeIndex = activeCache.matches.get(from);
  return closeIndex === undefined ? null : { from, to: closeIndex + 1 };
}

export function readBalancedLatexArgument(source: string, start: number, open = "{", close = "}"): { from: number; to: number; content: string } | null {
  const range = readBalancedRange(source, start, open, close);
  return range ? { ...range, content: source.slice(range.from + 1, range.to - 1) } : null;
}

export function commandSnippet(name: string, arguments_: LatexCommandArgument[]): string | undefined {
  if (arguments_.length === 0) return undefined;
  return name + arguments_.map((argument, index) => {
    const placeholder = `\${${index + 1}}`;
    return argument.optional ? `[${placeholder}]` : `{${placeholder}}`;
  }).join("");
}

export function newCommandArguments(argumentCount: number, hasDefault: boolean): LatexCommandArgument[] {
  // TeX macro parameters are numbered #1 through #9.
  if (!Number.isInteger(argumentCount) || argumentCount <= 0 || argumentCount > 9) return [];
  if (!hasDefault) return Array.from({ length: argumentCount }, () => ({ optional: false }));
  return [{ optional: true }, ...Array.from({ length: Math.max(0, argumentCount - 1) }, () => ({ optional: false }))];
}

/**
 * Interpret only xparse forms that have a safe ordinary LaTeX insertion. For
 * delimiter, verbatim, star, and token arguments, omit a snippet rather than
 * generate invalid syntax.
 */
export function xparseCommandArguments(specification: string): LatexCommandArgument[] | null {
  return parseArguments({ source: specification, matches: null }, 0, specification.length);
}

function parseArguments(cache: BalancedBraceCache, from: number, to: number): LatexCommandArgument[] | null {
  const result: LatexCommandArgument[] = [];
  const specification = cache.source;
  for (let cursor = from; cursor < to;) {
    const character = specification[cursor];
    if (/[ \t\r\n+\-!]/.test(character)) {
      cursor += 1;
      continue;
    }
    if (character === "m") {
      result.push({ optional: false });
      cursor += 1;
      continue;
    }
    if (character === "o") {
      result.push({ optional: true });
      cursor += 1;
      continue;
    }
    if (character === "O") {
      const defaultValue = readBalancedRange(specification, cursor + 1, "{", "}", cache);
      if (!defaultValue || defaultValue.to > to) return null;
      result.push({ optional: true });
      cursor = defaultValue.to;
      continue;
    }
    return null;
  }
  return result;
}

export interface XparseCommandDefinition {
  name: string;
  specification: string;
}

const xparseDeclaration = /\\(?:NewDocumentCommand|RenewDocumentCommand|ProvideDocumentCommand|DeclareDocumentCommand|DeclareExpandableDocumentCommand|RenewExpandableDocumentCommand|ProvideExpandableDocumentCommand)\b/g;

function readCommandTargetName(source: string, from: number, to: number): string | null {
  const cursor = skipUnicodeWhitespace(source, from, to);
  if (cursor >= to || source.charCodeAt(cursor) !== 92 /* \ */) return null;
  const nameStart = cursor + 1;
  if (nameStart >= to || !isCommandNameStart(source.charCodeAt(nameStart))) return null;
  let nameEnd = nameStart + 1;
  while (nameEnd < to && isCommandNameChar(source.charCodeAt(nameEnd))) nameEnd += 1;
  if (skipUnicodeWhitespace(source, nameEnd, to) !== to) return null;
  return source.slice(nameStart, nameEnd);
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source.charCodeAt(cursor) === 92 /* \ */; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

export function xparseCommandDefinitions(source: string): XparseCommandDefinition[] {
  const definitions: XparseCommandDefinition[] = [];
  visitDefinitions(source, (name, from, to) => {
    definitions.push({ name, specification: source.slice(from, to) });
  });
  return definitions;
}

export function forEachXparseCommand(source: string, visit: (name: string, args: LatexCommandArgument[] | null) => void): void {
  // Nested defaults share the document's brace table, even for distinct names.
  visitDefinitions(source, (name, from, to, cache) => visit(name, parseArguments(cache, from, to)));
}

function visitDefinitions(
  source: string,
  visit: (name: string, from: number, to: number, cache: BalancedBraceCache) => void
): void {
  const cache: BalancedBraceCache = { source, matches: null };
  for (const match of source.matchAll(xparseDeclaration)) {
    if (isEscaped(source, match.index)) continue;
    const target = readBalancedRange(source, match.index + match[0].length, "{", "}", cache);
    if (!target) continue;
    const name = readCommandTargetName(source, target.from + 1, target.to - 1);
    if (!name) continue;
    const specification = readBalancedRange(source, target.to, "{", "}", cache);
    if (!specification) continue;
    visit(name, specification.from + 1, specification.to - 1, cache);
  }
}
