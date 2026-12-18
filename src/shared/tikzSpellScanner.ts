// Recognize drawing syntax and common node labels without expanding TeX macros.
import { isDrawingLibraryCommand } from "./latexDrawingLibraries.js";
import {
  addRange, codeUnitLength, isCommandNameCharacter, isParagraphBreak, isWhitespace, macroDefinitionArgumentCounts,
  readCommand, skipTrivia, type Span
} from "./latexSpellLexing.js";

export const tikzNodeEnvironments = new Set(["tikzpicture", "axis", "semilogxaxis", "semilogyaxis", "loglogaxis", "polaraxis", "groupplot", "scope"]);
// A file included by a picture may contain only path commands. Keep \path
// and other ambiguous commands drawing-specific only inside a picture.
export const standaloneDrawingCommands = new Set(["draw", "node", "coordinate", "filldraw", "addplot", "addplot3"]);
export const tikzPathCommands = new Set([
  ...standaloneDrawingCommands,
  "path", "fill", "shade", "shadedraw", "clip", "useasboundingbox",
  "pattern", "graph"
]);
// Outside a picture, require recognizable path syntax before swallowing a
// semicolon-terminated statement. An unfinished \tikz must not eat prose.
const inlineTikzPathWords = new Set([
  "node", "coordinate", "at", "to", "edge", "arc", "circle", "ellipse", "rectangle", "grid",
  "plot", "coordinates", "function", "file", "table", "parabola", "bend", "sin", "cos", "cycle", "controls", "and"
]);
export const maxTikzLookahead = 32_768;
const drawingKeyCommands = new Set(["tikzset", "pgfplotsset", "pgfkeys", "usepgflibrary", "tikzstyle"]);
const texDefinitionCommands = new Set(["def", "gdef", "edef", "xdef"]);

export function isDrawingSettingsCommand(name: string): boolean {
  return drawingKeyCommands.has(name) || isDrawingLibraryCommand(name);
}
type TikzGroupOpener = "{" | "[" | "(";

function isTikzGroupOpener(character: string): character is TikzGroupOpener {
  return character === "{" || character === "[" || character === "(";
}

export interface GroupReadOptions {
  stopAtParagraph?: boolean;
  stopAtEnvEnd?: boolean;
}

/** Reuse delimiter matches and partial progress for overlapping LaTeX/TikZ lookaheads. */
export function createTikzGroupReader(source: string) {
  const braces: Array<{ from: number; brackets: number; parentheses: number }> = [];
  const brackets: number[] = [];
  const parentheses: number[] = [];
  const ends = new Map<number, number>();
  const paragraphs: number[] = [];
  const envEnds: number[] = [];
  let scannedTo = 0;

  const hasBoundaryInRange = (boundaries: readonly number[], from: number, to: number) => {
    // Locate the first boundary in the already scanned range. Reusing the
    // index matters when many incomplete paths overlap the same paragraphs.
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (boundaries[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    return lo < boundaries.length && boundaries[lo] < to;
  };

  return (from: number, opener: TikzGroupOpener, limit = source.length, options: GroupReadOptions = {}): Span | null => {
    limit = Math.min(limit, source.length);
    if (source[from] !== opener || from >= limit) return null;
    if (from >= scannedTo) {
      // No overlap: earlier matches can't help with this region.
      braces.length = brackets.length = parentheses.length = paragraphs.length = envEnds.length = 0;
      ends.clear();
      scannedTo = from;
    }
    let to = ends.get(from);
    while (to === undefined && scannedTo < limit) {
      const index = scannedTo++;
      const character = source[index];
      if (character === "\\") {
        if (source.startsWith("end", scannedTo) && !isCommandNameCharacter(source[scannedTo + 3])) {
          envEnds.push(index);
        }
        if (scannedTo < source.length && source[scannedTo] !== "\n") {
          scannedTo += codeUnitLength(source, scannedTo);
        }
      } else if (character === "%") {
        const end = source.indexOf("\n", index);
        scannedTo = end < 0 ? source.length : end;
      } else if (character === "\n") {
        if (isParagraphBreak(source, index)) paragraphs.push(index);
      } else if (character === "{") {
        braces.push({ from: index, brackets: brackets.length, parentheses: parentheses.length });
      } else if (character === "[") brackets.push(index);
      else if (character === "(") parentheses.push(index);
      else if (character === "}" || character === "]" || character === ")") {
        let start: number | undefined;
        const scope = braces.at(-1);
        // Delimiters inside braced keys or labels cannot close an outer
        // option or coordinate. Still cache pairs within each brace scope.
        if (character === "}") {
          start = braces.pop()?.from;
          brackets.length = scope?.brackets ?? 0;
          parentheses.length = scope?.parentheses ?? 0;
        } else if (character === "]" && brackets.length > (scope?.brackets ?? 0)) start = brackets.pop();
        else if (character === ")" && parentheses.length > (scope?.parentheses ?? 0)) start = parentheses.pop();
        if (start === undefined) continue;
        ends.set(start, scannedTo);
        if (start === from) to = scannedTo;
      }
    }
    return to !== undefined && to <= limit
      && (!options.stopAtParagraph || !hasBoundaryInRange(paragraphs, from, to))
      && (!options.stopAtEnvEnd || !hasBoundaryInRange(envEnds, from, to))
      ? { from, to } : null;
  };
}

export type TikzGroupReader = ReturnType<typeof createTikzGroupReader>;

/** Recognize the common braced body of a node without interpreting its drawing options. */
export function readTikzPath(source: string, readGroup: TikzGroupReader, start: number, limit: number, mode: "picture" | "braced" | "inline", initialNode = false) {
  const labels: Span[] = [];
  const strict = mode !== "picture";
  const inline = mode === "inline";
  let nodePending = initialNode;
  let hasSyntax = initialNode || !strict;
  let index = start;
  limit = Math.min(limit, start + maxTikzLookahead);
  while (index < limit) {
    const character = source[index];
    if (character === ";") return hasSyntax ? { to: index + 1, labels } : null;
    if (character === "%") {
      const end = source.indexOf("\n", index);
      if (end < 0 || end >= limit) return null;
      // Process the newline normally so a following blank line still ends
      // an unbraced path, even when the previous line ended in a comment.
      index = end;
      continue;
    }
    if (character === "\\") {
      const command = readCommand(source, index);
      if (command.name === "begin" || command.name === "end" || command.name === "tikz") return null;
      if (tikzPathCommands.has(command.name)) {
        if (!strict || index !== start) return null;
        hasSyntax = true;
        nodePending = command.name === "node";
      } else {
        if (strict) return null;
        nodePending = false;
      }
      index = command.end;
      continue;
    }
    if (isTikzGroupOpener(character)) {
      const group = readGroup(index, character, limit, {
        stopAtParagraph: inline && character !== "{",
        stopAtEnvEnd: character !== "{"
      });
      if (!group) return null;
      if (character === "{") {
        if (nodePending) addRange(labels, group.from + 1, group.to - 1);
        nodePending = false;
      }
      hasSyntax = true;
      index = group.to;
      continue;
    }
    if (isCommandNameCharacter(character)) {
      const from = index++;
      while (index < limit && isCommandNameCharacter(source[index])) index += 1;
      const word = source.slice(from, index);
      if (strict && !inlineTikzPathWords.has(word)) return null;
      hasSyntax = true;
      if (word !== "at") nodePending = word === "node";
      continue;
    }
    if (character === "}" || (strict && !isWhitespace(character) && !"-+|.:,!<>*/".includes(character))) return null;
    // A blank line is a paragraph boundary, never a continuation of an
    // unbraced inline drawing.
    if (inline && isParagraphBreak(source, index, limit)) return null;
    index += 1;
  }
  return null;
}

function skipTikzDefinition(source: string, readGroup: TikzGroupReader, name: string, from: number, limit: number): number {
  let cursor = skipTrivia(source, from);
  if (texDefinitionCommands.has(name)) {
    // Skip the target and parameter text: neither can start a new drawing
    // statement, even when the target is a command such as \node.
    if (source[cursor] !== "\\") return limit;
    cursor = readCommand(source, cursor).end;
    while (cursor < limit && source[cursor] !== "{") {
      if (source[cursor] === "\\") cursor = readCommand(source, cursor).end;
      else if (source[cursor] === "%") cursor = skipTrivia(source, cursor);
      else cursor += 1;
    }
    return readGroup(cursor, "{", limit)?.to ?? limit;
  }
  const target = readGroup(cursor, "{", limit);
  if (!target && source[cursor] !== "\\") return limit;
  cursor = skipTrivia(source, target?.to ?? readCommand(source, cursor).end);
  while (source[cursor] === "[") {
    const option = readGroup(cursor, "[", limit);
    if (!option) return limit;
    cursor = skipTrivia(source, option.to);
  }
  const argumentsCount = macroDefinitionArgumentCounts.get(name) ?? 0;
  for (let index = 0; index < argumentsCount; index += 1) {
    const argument = readGroup(cursor, "{", limit);
    if (!argument) return limit;
    cursor = index + 1 === argumentsCount ? argument.to : skipTrivia(source, argument.to);
  }
  return cursor;
}

/** Skip the common \foreach [options] \x/\y in {values} {body} form. */
function bracedForeachEnd(source: string, readGroup: TikzGroupReader, from: number, limit: number): number | null {
  let cursor = skipTrivia(source, from);
  if (source[cursor] === "[") {
    const options = readGroup(cursor, "[", limit);
    if (!options) return null;
    cursor = skipTrivia(source, options.to);
  }
  for (;;) {
    if (source[cursor] !== "\\" || !isCommandNameCharacter(source[cursor + 1])) return null;
    cursor = skipTrivia(source, readCommand(source, cursor).end);
    if (source[cursor] !== "/") break;
    cursor = skipTrivia(source, cursor + 1);
  }
  if (source[cursor] === "[") {
    const options = readGroup(cursor, "[", limit);
    if (!options) return null;
    cursor = skipTrivia(source, options.to);
  }
  if (!source.startsWith("in", cursor) || isCommandNameCharacter(source[cursor + 2])) return null;
  const list = readGroup(skipTrivia(source, cursor + 2), "{", limit);
  return list ? readGroup(skipTrivia(source, list.to), "{", limit)?.to ?? null : null;
}

/** Resume only after an opaque definition, a top-level semicolon, or a new line's drawing command. */
function recoverTikzStatement(source: string, readGroup: TikzGroupReader, start: number, limit: number): number {
  let lineStart = false;
  for (let cursor = start; cursor < limit;) {
    const character = source[cursor];
    if (character === ";") return cursor + 1;
    if (character === "%") {
      const end = source.indexOf("\n", cursor);
      if (end < 0) return limit;
      cursor = end;
      continue;
    }
    if (character === "\\") {
      const command = readCommand(source, cursor);
      const name = command.name.toLocaleLowerCase("en-US");
      if (texDefinitionCommands.has(name) || macroDefinitionArgumentCounts.has(name)) {
        return skipTikzDefinition(source, readGroup, name, command.end, limit);
      }
      if (name === "foreach") {
        const end = bracedForeachEnd(source, readGroup, command.end, limit);
        if (end !== null) return end;
      }
      if (lineStart && (tikzPathCommands.has(command.name) || isDrawingSettingsCommand(name))) return cursor;
      cursor = command.end;
    } else if (isTikzGroupOpener(character)) {
      const group = readGroup(cursor, character, limit);
      if (!group) return limit; // A boundary inside an unbalanced argument is ambiguous.
      cursor = group.to;
    } else if (isWhitespace(character)) {
      if (character === "\n") lineStart = true;
      cursor += 1;
      continue;
    } else cursor += 1;
    lineStart = false;
  }
  return limit;
}

export function bracedTikzLabels(source: string, readGroup: TikzGroupReader, group: Span): Span[] {
  const labels: Span[] = [];
  const limit = group.to - 1;
  for (let start = skipTrivia(source, group.from + 1); start < limit; start = skipTrivia(source, start)) {
    if (source[start] === "\\") {
      const command = readCommand(source, start);
      const commandName = command.name.toLocaleLowerCase("en-US");
      if (isDrawingSettingsCommand(commandName)) {
        const keys = readGroup(skipTrivia(source, command.end), "{", limit);
        if (!keys) break;
        start = keys.to;
        if (commandName === "tikzstyle") {
          const operator = skipTrivia(source, start);
          const length = source[operator] === "=" ? 1 : source.startsWith("+=", operator) ? 2 : 0;
          if (length) {
            const options = readGroup(skipTrivia(source, operator + length), "[", limit, { stopAtEnvEnd: true });
            if (!options) break;
            start = options.to;
          }
        }
        continue;
      }
    }
    const path = readTikzPath(source, readGroup, start, limit, "braced");
    if (!path) {
      start = recoverTikzStatement(source, readGroup, start, limit);
      continue;
    }
    labels.push(...path.labels);
    start = path.to;
  }
  return labels;
}
