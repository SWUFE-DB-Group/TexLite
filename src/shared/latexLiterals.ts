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
const LITERAL_ENVIRONMENT_BEGIN = /\\begin\s*\{\s*([A-Za-z0-9@:_*.\-]+)\s*\}/y;

export type LatexOpaqueContext = "comment" | "literal";

export function isLatexLiteralEnvironment(name: string): boolean {
  return literalEnvironments.has(name);
}

export function isInlineLatexLiteralCommand(name: string): boolean {
  return inlineLiteralCommands.has(name);
}

function skipOptionalArgumentOnLine(source: string, position: number, end: number): number | null {
  if (source[position] !== "[") return position;
  let depth = 1;
  for (let index = position + 1; index < end; index += 1) {
    const ch = source.charCodeAt(index);
    if (ch === 10 /* \n */) return null;
    if (ch === 92 /* \ */) {
      if (index + 1 < end && source.charCodeAt(index + 1) === 10) return null;
      index += 1;
      continue;
    }
    if (ch === 91 /* [ */) depth += 1;
    else if (ch === 93 /* ] */) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return null;
}

function skipRequiredArgumentOnLine(source: string, position: number, end: number): { end: number; closed: boolean } | null {
  if (source[position] !== "{") return null;
  let depth = 1;
  for (let index = position + 1; index < end; index += 1) {
    const ch = source.charCodeAt(index);
    if (ch === 10 /* \n */) return { end: index, closed: false };
    if (ch === 92 /* \ */) {
      if (index + 1 < end && source.charCodeAt(index + 1) === 10) return { end: index + 1, closed: false };
      index += 1;
      continue;
    }
    if (ch === 123 /* { */) depth += 1;
    else if (ch === 125 /* } */) {
      depth -= 1;
      if (depth === 0) return { end: index + 1, closed: true };
    }
  }
  return { end, closed: false };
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

function inlineLatexLiteralSpan(source: string, start: number, end = source.length): InlineLatexLiteralSpan | null {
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
  if (name !== "verb") {
    const optionalEnd = skipOptionalArgumentOnLine(source, position, end);
    if (optionalEnd === null) return null;
    position = optionalEnd;
  }
  if (name === "mintinline") {
    const language = skipRequiredArgumentOnLine(source, position, end);
    if (!language || !language.closed) return null;
    position = language.end;
  }

  if (position >= end) return null;
  const delimiter = source[position];
  if (!delimiter || /\s/.test(delimiter)) return null;
  // For verb, '{' is still a symmetric delimiter, not an argument opener.
  if (delimiter === "{" && name !== "verb") {
    return skipRequiredArgumentOnLine(source, position, end);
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

export function literalEnvironmentEnd(source: string, start: number, name: string): { from: number; to: number } | null {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(String.raw`\\end\s*\{\s*${escapedName}\s*\}`, "g");
  pattern.lastIndex = start;
  const match = pattern.exec(source);
  return match ? { from: match.index, to: match.index + match[0].length } : null;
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

function literalEnvironmentBegin(source: string, start: number): { name: string; to: number } | null {
  if (!source.startsWith("\\begin", start)) return null;
  LITERAL_ENVIRONMENT_BEGIN.lastIndex = start;
  const match = LITERAL_ENVIRONMENT_BEGIN.exec(source);
  if (!match || !isLatexLiteralEnvironment(match[1])) return null;
  return { name: match[1], to: start + match[0].length };
}

/**
 * Return whether a position is inside a TeX comment or one of the literal
 * code forms shared by editor tooling. Positions after a completed literal are
 * deliberately treated as normal source, including when its delimiter is '%'.
 */
export function latexOpaqueContextAt(source: string, position: number): LatexOpaqueContext | null {
  const target = Math.max(0, Math.min(source.length, position));
  for (let cursor = 0; cursor < target;) {
    if (source[cursor] === "%" && !isEscaped(source, cursor)) {
      const newline = source.indexOf("\n", cursor);
      const end = newline < 0 ? source.length : newline;
      if (target <= end) return "comment";
      cursor = end + 1;
      continue;
    }
    if (source[cursor] !== "\\" || isEscaped(source, cursor)) {
      cursor += 1;
      continue;
    }
    const inline = inlineLatexLiteralSpan(source, cursor);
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

/**
 * Mask literal source while preserving offsets and line structure. Callers can
 * then use lightweight regular expressions without learning project commands
 * declared inside listings or verbatim examples.
 */
export function maskLatexLiteralContent(source: string): string {
  let chunks: string[] | null = null;
  let copied = 0;
  for (let cursor = 0; cursor < source.length;) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      const newline = source.indexOf("\n", cursor);
      cursor = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (code !== 92 /* \ */ || isEscaped(source, cursor)) {
      cursor += 1;
      continue;
    }
    const inlineEnd = inlineLatexLiteralEnd(source, cursor);
    if (inlineEnd !== null) {
      chunks ??= [];
      if (cursor > copied) chunks.push(source.slice(copied, cursor));
      chunks.push(maskRange(source, cursor, inlineEnd));
      copied = inlineEnd;
      cursor = inlineEnd;
      continue;
    }
    const environment = literalEnvironmentBegin(source, cursor);
    if (environment) {
      const close = literalEnvironmentEnd(source, environment.to, environment.name);
      const end = close?.to ?? source.length;
      chunks ??= [];
      if (cursor > copied) chunks.push(source.slice(copied, cursor));
      chunks.push(maskRange(source, cursor, end));
      copied = end;
      cursor = end;
      continue;
    }
    cursor += 1;
  }
  if (!chunks) return source;
  if (copied < source.length) chunks.push(source.slice(copied));
  return chunks.join("");
}
