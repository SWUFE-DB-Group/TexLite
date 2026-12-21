// Literal TeX syntax used as opaque editor regions. `alltt` does permit a
// subset of TeX commands, but treating its raw body as opaque prevents its
// delimiters from leaking into ordinary source highlighting and tooling.
export const literalEnvironmentNames = [
  "verbatim", "verbatim*", "Verbatim", "BVerbatim", "LVerbatim", "SaveVerbatim", "VerbatimOut",
  "bverbatim", "bverbatim*", "lverbatim", "lverbatim*", "saveverbatim", "saveverbatim*", "verbatimout",
  "verbatimwrite", "lstlisting", "lstlisting*", "minted", "minted*", "tcblisting", "tcblisting*", "pygmented", "alltt",
  "filecontents", "filecontents*", "luacode", "luacodestar", "comment"
] as const;

const literalEnvironments = new Set<string>(literalEnvironmentNames);

export const inlineLiteralCommandNames = ["verb", "Verb", "lstinline", "mintinline"] as const;
const inlineLiteralCommands = new Set<string>(inlineLiteralCommandNames);
const INLINE_LITERAL_COMMAND = /\\(verb\*?|Verb\*?|lstinline\*?|mintinline\*?)(?![A-Za-z@])/y;
const LITERAL_ENVIRONMENT_NAME = /[A-Za-z0-9@:_*.\-]+/y;
const LITERAL_ENVIRONMENT_CLOSE = /\\end\s*\{\s*([A-Za-z0-9@:_*.\-]+)\s*\}/y;

export type LatexOpaqueContext = "comment" | "literal";

export function isLatexLiteralEnvironment(name: string): boolean {
  return literalEnvironments.has(name);
}

export function isInlineLatexLiteralCommand(name: string): boolean {
  return inlineLiteralCommands.has(name);
}

interface LiteralCache {
  matches?: Map<number, InlineLatexLiteralSpan>;
}

// Most arguments are short. For a long argument, remember nested matches
// and unfinished openers so a later command on this line can reuse them.
function readInlineGroup(
  source: string, position: number, end: number, cache?: LiteralCache
): InlineLatexLiteralSpan {
  const cached = cache?.matches?.get(position);
  if (cached) return cached;
  const open = source.charCodeAt(position);
  const close = open === 91 ? 93 : 125;
  let depth = 1;
  let tracking: { stack: number[]; matches: Map<number, InlineLatexLiteralSpan> } | undefined;
  let index = position + 1;
  for (; index < end; index += 1) {
    if (cache && !tracking && index - position >= 512) {
      // Replay the bounded prefix once to recover the nested opening offsets.
      cache.matches ??= new Map();
      tracking = { stack: [position], matches: cache.matches };
      index = position + 1;
    }
    const ch = source.charCodeAt(index);
    if (ch === 10) break;
    if (ch === 92 /* \ */) {
      if (source.charCodeAt(index + 1) !== 10) index += 1;
      continue;
    }
    if (ch === open) {
      if (tracking) tracking.stack.push(index);
      else depth += 1;
    } else if (ch === close) {
      if (!tracking) {
        if (--depth === 0) return { end: index + 1, closed: true };
      } else {
        const span = { end: index + 1, closed: true };
        tracking.matches.set(tracking.stack.pop()!, span);
        if (tracking.stack.length === 0) return span;
      }
    }
  }
  const unfinished = { end: Math.min(index, end), closed: false };
  if (tracking) {
    for (const opener of tracking.stack) tracking.matches.set(opener, unfinished);
  }
  return unfinished;
}

/**
 * Return the offset just after a supported inline literal command, or null
 * when the text at `start` is not one. An unfinished literal owns the
 * remainder of its line. This is deliberately small: it covers the forms
 * which can otherwise make a later `\\end{...}` or `$` look like actual
 * LaTeX syntax.
 */
interface InlineLatexLiteralSpan {
  end: number;
  closed: boolean;
}

function inlineLatexLiteralSpan(source: string, start: number, end = source.length, cache?: LiteralCache): InlineLatexLiteralSpan | null {
  if (source.charCodeAt(start) !== 92 /* \ */) return null;
  const first = source.charCodeAt(start + 1);
  if (first !== 118 /* v */ && first !== 86 /* V */ && first !== 108 /* l */ && first !== 109 /* m */) return null;
  let command: RegExpExecArray | null;
  if (end < source.length) {
    const maxCmdEnd = Math.min(end, start + 16);
    command = /^\\(verb\*?|Verb\*?|lstinline\*?|mintinline\*?)(?![A-Za-z@])/.exec(source.slice(start, maxCmdEnd));
  } else {
    INLINE_LITERAL_COMMAND.lastIndex = start;
    command = INLINE_LITERAL_COMMAND.exec(source);
  }
  if (!command || start + command[0].length > end) return null;

  const name = command[1].replace(/\*$/, "");
  let position = start + command[0].length;
  if (name !== "verb" && source[position] === "[") {
    const options = readInlineGroup(source, position, end, cache);
    if (!options.closed) return null;
    position = options.end;
  }
  if (name === "mintinline") {
    if (source[position] !== "{") return null;
    const language = readInlineGroup(source, position, end, cache);
    if (!language.closed) return null;
    position = language.end;
  }

  if (position >= end) return null;
  const delimiter = source[position];
  if (!delimiter || /\s/.test(delimiter)) return null;
  // For verb, '{' is still a symmetric delimiter, not an argument opener.
  if (delimiter === "{" && name !== "verb") {
    return readInlineGroup(source, position, end, cache);
  }
  const delimiterCode = delimiter.charCodeAt(0);
  for (let cursor = position + 1; cursor < end; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (code === delimiterCode) return { end: cursor + 1, closed: true };
    if (code === 10 /* \n */) return { end: cursor, closed: false };
  }
  return { end, closed: false };
}

export function inlineLatexLiteralEnd(source: string, start: number, end = source.length): number | null {
  return inlineLatexLiteralSpan(source, start, end)?.end ?? null;
}

/** Return true only when `start` begins an inline literal whose header was cut off by EOF. */
export function isIncompleteInlineLatexLiteral(source: string, start: number, cache?: LiteralCache): boolean {
  if (source.charCodeAt(start) !== 92 /* \ */) return false;
  const first = source.charCodeAt(start + 1);
  if (first !== 118 /* v */ && first !== 86 /* V */ && first !== 108 /* l */ && first !== 109 /* m */) return false;
  INLINE_LITERAL_COMMAND.lastIndex = start;
  const command = INLINE_LITERAL_COMMAND.exec(source);
  if (!command) return false;
  const name = command[1].replace(/\*$/, "");
  let position = start + command[0].length;
  if (position >= source.length) return true;
  if (name !== "verb" && source[position] === "[") {
    const options = readInlineGroup(source, position, source.length, cache);
    if (!options.closed) return options.end === source.length;
    position = options.end;
    if (position >= source.length) return true;
  }
  if (name === "mintinline") {
    if (source[position] !== "{") return false;
    const language = readInlineGroup(source, position, source.length, cache);
    if (!language.closed) return language.end === source.length;
    position = language.end;
    if (position >= source.length) return true;
  }
  return false;
}

/** One reader per scan keeps long-line matches local to this source. */
export function createInlineLiteralReader(source: string, partial = false): (start: number) => number | null {
  const cache: LiteralCache = {};
  if (!partial) return (start) => inlineLatexLiteralSpan(source, start, source.length, cache)?.end ?? null;
  // Both argument lookahead and the outer scanner must treat a cut-off
  // header as opaque. A brace inside its options cannot close a citation.
  const lastLine = source.lastIndexOf("\n") + 1;
  return (start) => inlineLatexLiteralSpan(source, start, source.length, cache)?.end
    ?? (start >= lastLine && isIncompleteInlineLatexLiteral(source, start, cache) ? source.length : null);
}

const literalEnvironmentEndPatterns = new Map<string, { line: RegExp; inline: RegExp }>();

export function literalEndRequiresOwnLine(name: string): boolean {
  // Keep the existing raw terminator for classic literal environments.
  return name === "minted" || name === "minted*";
}

export function literalEnvironmentClosingMarker(source: string, from: number, atLineStart: boolean): { name: string; to: number } | null {
  LITERAL_ENVIRONMENT_CLOSE.lastIndex = from;
  const match = LITERAL_ENVIRONMENT_CLOSE.exec(source);
  if (!match || !isLatexLiteralEnvironment(match[1])) return null;
  const to = from + match[0].length;
  if (literalEndRequiresOwnLine(match[1])) {
    if (!atLineStart) return null;
    const lineEnd = source.indexOf("\n", to);
    if (!/^[ \t\r]*$/.test(source.slice(to, lineEnd < 0 ? source.length : lineEnd))) return null;
  }
  return { name: match[1], to };
}

/** Find a package-appropriate raw terminator without interpreting the code. */
export function literalEnvironmentEnd(
  source: string, start: number, name: string, firstLineAtStart = true
): { from: number; to: number } | null {
  let patterns = literalEnvironmentEndPatterns.get(name);
  if (!patterns) {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const marker = String.raw`\\end\s*\{\s*${escapedName}\s*\}`;
    patterns = { line: new RegExp(`^[\\t ]*(${marker})(?=[\\t ]*\\r?$)`, "gm"), inline: new RegExp(marker, "g") };
    if (literalEnvironments.has(name)) literalEnvironmentEndPatterns.set(name, patterns);
  }
  if (!literalEndRequiresOwnLine(name)) {
    patterns.inline.lastIndex = start;
    const inline = patterns.inline.exec(source);
    return inline ? { from: inline.index, to: inline.index + inline[0].length } : null;
  }
  patterns.line.lastIndex = start;
  let match = patterns.line.exec(source);
  if (match?.index === 0 && !firstLineAtStart) match = patterns.line.exec(source);
  if (!match) return null;
  const to = match.index + match[0].length;
  return { from: to - match[1].length, to };
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function commandEnd(source: string, start: number): number {
  let cursor = start + 1;
  if (/[A-Za-z@]/.test(source[cursor] ?? "")) {
    while (/[A-Za-z@]/.test(source[cursor] ?? "")) cursor += 1;
    if (source[cursor] === "*") cursor += 1;
    return cursor;
  }
  return Math.min(source.length, cursor + 1);
}

function skipEnvironmentTrivia(source: string, from: number): number {
  let pos = from;
  while (pos < source.length) {
    if (/\s/.test(source[pos])) pos++;
    else if (source[pos] === "%") {
      const newline = source.indexOf("\n", pos);
      pos = newline < 0 ? source.length : newline + 1;
    } else break;
  }
  return pos;
}

/** Undefined means the input ended while a literal header was still possible. */
export function literalEnvironmentBegin(source: string, start: number): { name: string; argumentFrom: number; to: number } | null | undefined {
  if (!source.startsWith("\\begin", start)) return null;
  const argumentFrom = skipEnvironmentTrivia(source, start + 6);
  if (argumentFrom === source.length) return undefined;
  if (source[argumentFrom] !== "{") return null;
  LITERAL_ENVIRONMENT_NAME.lastIndex = skipEnvironmentTrivia(source, argumentFrom + 1);
  if (LITERAL_ENVIRONMENT_NAME.lastIndex === source.length) return undefined;
  const match = LITERAL_ENVIRONMENT_NAME.exec(source);
  if (match && LITERAL_ENVIRONMENT_NAME.lastIndex === source.length
    && literalEnvironmentNames.some((name) => name.startsWith(match[0]))) return undefined;
  if (!match || !isLatexLiteralEnvironment(match[0])) return null;
  const close = skipEnvironmentTrivia(source, LITERAL_ENVIRONMENT_NAME.lastIndex);
  if (close === source.length) return undefined;
  return source[close] === "}" ? { name: match[0], argumentFrom, to: close + 1 } : null;
}

/**
 * Return whether a position is inside a TeX comment or one of the literal
 * code forms shared by editor tooling. Positions after a completed literal are
 * deliberately treated as normal source, including when its delimiter is '%'.
 */
export function latexOpaqueContextAt(source: string, position: number): LatexOpaqueContext | null {
  const cache: LiteralCache = {};
  const target = Math.max(0, Math.min(source.length, position));
  for (let cursor = 0; cursor < target;) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */) {
      const newline = source.indexOf("\n", cursor);
      const end = newline < 0 ? source.length : newline;
      if (target <= end) return "comment";
      cursor = end + 1;
      continue;
    }
    if (code !== 92 /* \ */) {
      cursor += 1;
      continue;
    }
    const inline = inlineLatexLiteralSpan(source, cursor, source.length, cache);
    if (inline !== null) {
      if (target < inline.end || (!inline.closed && target <= inline.end)) return "literal";
      cursor = inline.end;
      continue;
    }
    const environment = literalEnvironmentBegin(source, cursor);
    if (environment) {
      const close = literalEnvironmentEnd(source, environment.to, environment.name);
      const end = close?.to ?? source.length;
      if (target < end || (!close && target <= end)) return "literal";
      cursor = end;
      continue;
    }
    cursor = commandEnd(source, cursor);
  }
  return null;
}

function maskRange(source: string, from: number, to: number): string {
  for (let index = from; index < to; index += 1) {
    const code = source.charCodeAt(index);
    if (code === 10 /* \n */ || code === 13 /* \r */) {
      return source.slice(from, to).replace(/[^\r\n]/g, " ");
    }
  }
  return " ".repeat(to - from);
}

/** Mask ordinary TeX comments while preserving every source offset. */
export function maskLatexComments(source: string): string {
  let cursor = source.indexOf("%");
  if (cursor < 0) return source;
  let chunks: string[] | null = null;
  let copied = 0;
  while (cursor >= 0) {
    if (isEscaped(source, cursor)) {
      cursor = source.indexOf("%", cursor + 1);
      continue;
    }
    const newline = source.indexOf("\n", cursor);
    const end = newline < 0 ? source.length : newline;
    chunks ??= [];
    if (cursor > copied) chunks.push(source.slice(copied, cursor));
    chunks.push(" ".repeat(end - cursor));
    copied = end;
    cursor = end < source.length ? source.indexOf("%", end + 1) : -1;
  }
  if (!chunks) return source;
  if (copied < source.length) chunks.push(source.slice(copied));
  return chunks.join("");
}

/** Visit opaque spans in source order, distinguishing environments from inline commands. */
export function forEachLatexLiteralSpan(
  source: string,
  visit: (from: number, to: number, environment: string | null, closed: boolean) => void
): void {
  const readLiteral = createInlineLiteralReader(source);
  for (let cursor = 0; cursor < source.length;) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */) {
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (code !== 92 /* \ */) {
      cursor += 1;
      continue;
    }
    const inlineEnd = readLiteral(cursor);
    if (inlineEnd !== null) {
      visit(cursor, inlineEnd, null, true);
      cursor = inlineEnd;
      continue;
    }
    const environment = literalEnvironmentBegin(source, cursor);
    if (environment) {
      const close = literalEnvironmentEnd(source, environment.to, environment.name);
      const end = close?.to ?? source.length;
      visit(cursor, end, environment.name, close !== null);
      cursor = end;
      continue;
    }
    // Skip both the unescaped backslash and the character it escapes (e.g.
    // `\\`, `\%`, or the first letter of an ordinary command) in O(1).
    cursor += 2;
  }
}

/**
 * Mask literal source while preserving offsets and line structure. Callers can
 * then use lightweight regular expressions without learning project commands
 * declared inside listings or verbatim examples.
 */
export function maskLatexLiteralContent(source: string): string {
  const chunks: string[] = [];
  let copied = 0;
  forEachLatexLiteralSpan(source, (from, to) => {
    if (from > copied) chunks.push(source.slice(copied, from));
    chunks.push(maskRange(source, from, to));
    copied = to;
  });
  if (!chunks.length) return source;
  if (copied < source.length) chunks.push(source.slice(copied));
  return chunks.join("");
}
