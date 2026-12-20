import { createInlineLiteralReader, isLatexLiteralEnvironment, literalEnvironmentEnd } from "./latexLiterals";

export interface LatexMathRange {
  /** Inclusive source offset of the opening delimiter or environment. */
  from: number;
  /** Exclusive source offset after the closing delimiter or environment. */
  to: number;
  /** TeX passed to the preview renderer, without its outer delimiter. */
  source: string;
  displayMode: boolean;
}

const mathEnvironments = new Set([
  "math", "displaymath", "equation", "align", "alignat", "flalign", "gather", "multline",
  "split", "aligned", "alignedat", "gathered", "matrix", "pmatrix", "bmatrix", "vmatrix",
  "cases", "dcases", "rcases", "smallmatrix", "subarray", "array"
]);

const ENVIRONMENT_COMMAND = /\\(begin|end)[ \t]*\{[ \t]*([^{}\s]+)[ \t]*\}/y;
const BLANK_LINE_AFTER_NL = /[\t \r]*\n/y;
const PAR_COMMAND = /\\par(?![A-Za-z@])/y;

interface EnvironmentCommand {
  type: "begin" | "end";
  name: string;
  end: number;
}

function isEscaped(source: string, position: number): boolean {
  let slashCount = 0;
  for (let cursor = position - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) slashCount += 1;
  return slashCount % 2 === 1;
}

function skipComment(source: string, position: number): number {
  const newline = source.indexOf("\n", position);
  return newline < 0 ? source.length : newline + 1;
}

function normalizeEnvironmentName(name: string): string {
  return name.replace(/\*$/, "").toLowerCase();
}

export function isLatexMathEnvironment(name: string): boolean {
  return mathEnvironments.has(normalizeEnvironmentName(name));
}

function readEnvironmentCommand(source: string, position: number): EnvironmentCommand | null {
  if (source.charCodeAt(position) !== 92 /* \ */ || isEscaped(source, position)) return null;
  const next = source.charCodeAt(position + 1);
  if (next !== 98 /* b */ && next !== 101 /* e */) return null;
  ENVIRONMENT_COMMAND.lastIndex = position;
  const match = ENVIRONMENT_COMMAND.exec(source);
  if (!match) return null;
  return { type: match[1] as "begin" | "end", name: match[2], end: position + match[0].length };
}

function skipInlineVerb(source: string, position: number, readLiteral: (start: number) => number | null): number | null {
  if (source.charCodeAt(position) !== 92 /* \ */ || isEscaped(source, position)) return null;
  return readLiteral(position);
}

function findDelimitedEnd(
  source: string,
  position: number,
  delimiter: "dollar" | "paren" | "bracket",
  stopAtParagraph = false
): { end: number; hitParagraph: boolean } {
  for (let cursor = position; cursor < source.length; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (stopAtParagraph) {
      if (code === 10 /* \n */) {
        BLANK_LINE_AFTER_NL.lastIndex = cursor + 1;
        if (BLANK_LINE_AFTER_NL.test(source)) return { end: -1, hitParagraph: true };
      } else if (code === 92 /* \ */ && source.charCodeAt(cursor + 1) === 112 /* p */ && !isEscaped(source, cursor)) {
        PAR_COMMAND.lastIndex = cursor;
        if (PAR_COMMAND.test(source)) return { end: -1, hitParagraph: true };
      }
    }
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      cursor = skipComment(source, cursor) - 1;
      continue;
    }
    if (delimiter === "dollar" && code === 36 /* $ */ && !isEscaped(source, cursor)) return { end: cursor, hitParagraph: false };
    if (delimiter === "paren" && code === 92 /* \ */ && source.charCodeAt(cursor + 1) === 41 /* ) */ && !isEscaped(source, cursor)) {
      return { end: cursor, hitParagraph: false };
    }
    if (delimiter === "bracket" && code === 92 /* \ */ && source.charCodeAt(cursor + 1) === 93 /* ] */ && !isEscaped(source, cursor)) {
      return { end: cursor, hitParagraph: false };
    }
  }
  return { end: -1, hitParagraph: false };
}

function findDoubleDollarEnd(source: string, position: number): number {
  for (let cursor = position; cursor < source.length - 1; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      cursor = skipComment(source, cursor) - 1;
      continue;
    }
    if (code === 36 /* $ */ && source.charCodeAt(cursor + 1) === 36 /* $ */ && !isEscaped(source, cursor)) return cursor;
  }
  return -1;
}

function findEnvironmentEnd(
  source: string,
  position: number,
  environmentName: string
): { from: number; to: number } | null {
  const readLiteral = createInlineLiteralReader(source);
  let depth = 1;
  for (let cursor = position; cursor < source.length; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      cursor = skipComment(source, cursor) - 1;
      continue;
    }
    if (code !== 92 /* \ */) continue;
    const verbEnd = skipInlineVerb(source, cursor, readLiteral);
    if (verbEnd !== null) {
      cursor = verbEnd - 1;
      continue;
    }
    const command = readEnvironmentCommand(source, cursor);
    if (!command) continue;
    if (command.type === "begin" && isLatexLiteralEnvironment(command.name)) {
      const end = literalEnvironmentEnd(source, command.end, command.name);
      cursor = end ? end.to - 1 : source.length;
      continue;
    }
    if (command.name !== environmentName) {
      cursor = command.end - 1;
      continue;
    }
    if (command.type === "begin") depth += 1;
    else if (--depth === 0) return { from: cursor, to: command.end };
    cursor = command.end - 1;
  }
  return null;
}

function buildEnvironmentMatches(
  source: string,
  environmentName: string,
  startFrom: number
): Map<number, { from: number; to: number }> {
  const readLiteral = createInlineLiteralReader(source);
  const matches = new Map<number, { from: number; to: number }>();
  const openStarts: number[] = [];
  for (let cursor = startFrom; cursor < source.length; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      cursor = skipComment(source, cursor) - 1;
      continue;
    }
    if (code !== 92 /* \ */) continue;
    const verbEnd = skipInlineVerb(source, cursor, readLiteral);
    if (verbEnd !== null) {
      cursor = verbEnd - 1;
      continue;
    }
    const command = readEnvironmentCommand(source, cursor);
    if (!command) continue;
    if (command.type === "begin" && isLatexLiteralEnvironment(command.name)) {
      const end = literalEnvironmentEnd(source, command.end, command.name);
      cursor = end ? end.to - 1 : source.length;
      continue;
    }
    if (command.name !== environmentName) {
      cursor = command.end - 1;
      continue;
    }
    if (command.type === "begin") {
      openStarts.push(cursor);
    } else if (openStarts.length > 0) {
      matches.set(openStarts.pop()!, { from: cursor, to: command.end });
    }
    cursor = command.end - 1;
  }
  return matches;
}

function isInside(range: LatexMathRange, position: number, side: -1 | 1): boolean {
  return position >= range.from && (position < range.to || (position === range.to && side < 0));
}

function stripCommentsForPreview(source: string): string {
  let commentStart = source.indexOf("%");
  let stripped = source;
  if (commentStart >= 0) {
    let chunks: string[] | null = null;
    let copied = 0;
    while (commentStart >= 0) {
      if (isEscaped(source, commentStart)) {
        commentStart = source.indexOf("%", commentStart + 1);
        continue;
      }
      const end = skipComment(source, commentStart);
      chunks ??= [];
      if (commentStart > copied) chunks.push(source.slice(copied, commentStart));
      if (end > commentStart && source[end - 1] === "\n") chunks.push("\n");
      copied = end;
      commentStart = end < source.length ? source.indexOf("%", end) : -1;
    }
    if (chunks) {
      if (copied < source.length) chunks.push(source.slice(copied));
      stripped = chunks.join("");
    }
  }
  // Labels affect the document, but are not meaningful in an isolated math preview.
  return stripped.replace(/\\(?:label|notag|nonumber)\b(?:[ \t]*\{[^{}]*\})?/g, "");
}

function previewEnvironmentSource(source: string, name: string, bodyFrom: number, bodyTo: number): string {
  let body = stripCommentsForPreview(source.slice(bodyFrom, bodyTo));
  const normalized = normalizeEnvironmentName(name);
  if (normalized === "equation" || normalized === "displaymath") return body;
  if (normalized === "align" || normalized === "flalign") return `\\begin{aligned}${body}\\end{aligned}`;
  if (normalized === "alignat") {
    body = body.replace(/^\s*\{[^{}]*\}/, "");
    return `\\begin{aligned}${body}\\end{aligned}`;
  }
  if (normalized === "gather" || normalized === "multline") return `\\begin{gathered}${body}\\end{gathered}`;
  return stripCommentsForPreview(source);
}

function createRange(from: number, to: number, source: string, displayMode: boolean): LatexMathRange {
  return { from, to, source: stripCommentsForPreview(source), displayMode };
}

/** Whether a file type is a LaTeX source form for which hover previews make sense. */
export function supportsLatexMathHover(filePath: string): boolean {
  return /\.(?:tex|ltx|sty|cls)$/i.test(filePath);
}

/**
 * Locate the delimited LaTeX math expression beneath a CodeMirror document
 * position. The scanner deliberately recognizes common LaTeX forms rather
 * than attempting to parse an entire document.
 */
export function findLatexMathRangeAt(source: string, position: number, side: -1 | 1 = 1): LatexMathRange | null {
  const readLiteral = createInlineLiteralReader(source);
  const target = Math.max(0, Math.min(source.length, position));
  let noClosingParen = false;
  let noClosingBracket = false;
  let noClosingDoubleDollar = false;
  let noClosingDollar = false;
  let environmentMatches: Map<string, Map<number, { from: number; to: number }>> | null = null;

  for (let cursor = 0; cursor < source.length && cursor <= target; cursor += 1) {
    const code = source.charCodeAt(cursor);
    if (code === 37 /* % */ && !isEscaped(source, cursor)) {
      cursor = skipComment(source, cursor) - 1;
      continue;
    }

    if (code === 92 /* \ */) {
      const verbEnd = skipInlineVerb(source, cursor, readLiteral);
      if (verbEnd !== null) {
        cursor = verbEnd - 1;
        continue;
      }

      const environment = readEnvironmentCommand(source, cursor);
      if (environment?.type === "begin") {
        const normalized = normalizeEnvironmentName(environment.name);
        const isVerbatim = isLatexLiteralEnvironment(environment.name);
        const isMath = mathEnvironments.has(normalized);
        if (!isVerbatim && !isMath) continue;
        if (isVerbatim) {
          const end = literalEnvironmentEnd(source, environment.end, environment.name);
          if (end) cursor = end.to - 1;
          else cursor = source.length;
          continue;
        }
        const cachedMatches = environmentMatches?.get(environment.name);
        let end: { from: number; to: number } | null;
        if (cachedMatches) {
          end = cachedMatches.get(cursor) ?? null;
        } else {
          end = findEnvironmentEnd(source, environment.end, environment.name);
          if (!end) {
            environmentMatches ??= new Map();
            environmentMatches.set(environment.name, buildEnvironmentMatches(source, environment.name, environment.end));
          }
        }
        if (end) {
          const range: LatexMathRange = {
            from: cursor,
            to: end.to,
            source: previewEnvironmentSource(source.slice(cursor, end.to), environment.name, environment.end - cursor, end.from - cursor),
            displayMode: true
          };
          if (isInside(range, target, side)) return range;
          cursor = end.to - 1;
          continue;
        }
        cursor = environment.end - 1;
        continue;
      }

      const next = source.charCodeAt(cursor + 1);
      if ((next === 40 /* ( */ || next === 91 /* [ */) && !isEscaped(source, cursor)) {
        const displayMode = next === 91;
        if ((displayMode && noClosingBracket) || (!displayMode && noClosingParen)) {
          cursor += 1;
          continue;
        }
        const { end } = findDelimitedEnd(source, cursor + 2, displayMode ? "bracket" : "paren");
        if (end >= 0) {
          const range = createRange(cursor, end + 2, source.slice(cursor + 2, end), displayMode);
          if (isInside(range, target, side)) return range;
          cursor = range.to - 1;
          continue;
        }
        if (displayMode) noClosingBracket = true;
        else noClosingParen = true;
        cursor += 1;
      }
      continue;
    }

    if (code !== 36 /* $ */ || isEscaped(source, cursor)) continue;
    const displayMode = source.charCodeAt(cursor + 1) === 36;
    if (displayMode) {
      if (noClosingDoubleDollar) {
        cursor += 1;
        continue;
      }
      const end = findDoubleDollarEnd(source, cursor + 2);
      if (end < 0) {
        noClosingDoubleDollar = true;
        cursor += 1;
        continue;
      }
      const range = createRange(cursor, end + 2, source.slice(cursor + 2, end), true);
      if (isInside(range, target, side)) return range;
      cursor = range.to - 1;
      continue;
    }
    if (noClosingDollar) continue;
    const { end, hitParagraph } = findDelimitedEnd(source, cursor + 1, "dollar", true);
    if (end < 0) {
      if (!hitParagraph) noClosingDollar = true;
      continue;
    }
    if (source.charCodeAt(end + 1) === 36 /* $ */) {
      // A single-dollar opener cannot close against the first half of `$$`.
      cursor = end;
      continue;
    }
    const range = createRange(cursor, end + 1, source.slice(cursor + 1, end), false);
    if (isInside(range, target, side)) return range;
    cursor = range.to - 1;
  }
  return null;
}
