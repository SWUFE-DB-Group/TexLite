import { literalEnvironmentNames } from "./latexLiterals.js";
import {
  addRange, codeUnitLength, isWhitespace, macroDefinitionArgumentCounts, readCommand, skipTrivia, skipWhitespace, type Span
} from "./latexSpellLexing.js";
import {
  bracedTikzLabels, createTikzGroupReader, isDrawingSettingsCommand, maxTikzLookahead, readTikzPath,
  standaloneDrawingCommands, tikzNodeEnvironments, tikzPathCommands, type TikzGroupReader
} from "./tikzSpellScanner.js";

// This intentionally recognizes only the parts of LaTeX that are clearly not
// prose. It is a single-pass lexer, not a parser: malformed delimiters remain
// narrow, so they never hide the rest of a document or cause backtracking.
const literalEnvironments = new Set(literalEnvironmentNames.map((name) => name.toLowerCase()));
const nonProseEnvironments = new Set([
  ...literalEnvironments,
  ...tikzNodeEnvironments,
  // Display and helper math environments commonly used by amsmath/mathtools.
  "math", "displaymath", "equation", "equation*", "align", "align*", "alignat", "alignat*", "aligned", "alignedat", "gather", "gather*", "gathered", "multline", "multline*", "multlined", "flalign", "flalign*", "split", "cases", "dcases", "rcases", "drcases",
  "array", "matrix", "pmatrix", "bmatrix", "vmatrix", "smallmatrix", "psmallmatrix", "bsmallmatrix", "vsmallmatrix",
  // Diagram, table, and literal/code environments. Keep prose containers such
  // as figure, table, theorem, and caption outside this list.
  "tikzcd", "pgfonlayer", "pgfpicture",
  "tabular", "tabularx", "tabulary", "longtable",
  "verbatim", "verbatim*", "bverbatim", "bverbatim*", "lverbatim", "lverbatim*", "saveverbatim", "saveverbatim*", "verbatimout",
  "lstlisting", "minted", "minted*", "filecontents", "filecontents*", "luacode", "luacodestar", "comment", "algorithmic"
]);
const opaqueArgumentCommands = new Set([
  "documentclass", "usepackage", "requirepackage", "includegraphics", "hypersetup", "lstset",
  "label", "hypertarget", "ref", "pageref", "autoref", "nameref", "hyperref", "index", "gls", "glspl",
  "bibliography", "addbibresource", "input", "include", "url", "path", "setlength", "setcounter", "color", "textcolor", "colorbox", "pagecolor",
  // These arguments are code, identifiers, or paths rather than prose.
  "texttt", "detokenize", "lstinputlisting"
]);
// Math delimiter commands take a single delimiter token (such as `[` in
// `\left[0, 1\right)`), never a bracketed LaTeX optional argument.
const mathDelimiterCommands = new Set([
  "left", "right", "middle", "big", "bigl", "bigr", "bigm", "bigg", "biggl", "biggr", "biggm"
]);
const maxEnvironmentNameLength = 256;
const optionReadConstraints = { stopAtParagraph: true, stopAtEnvEnd: true } as const;

function balancedEnvironmentName(source: string, start: number): Span | null {
  if (source[start] !== "{") return null;
  const limit = Math.min(source.length, start + maxEnvironmentNameLength);
  let depth = 1;
  for (let index = start + 1; index < limit;) {
    if (source[index] === "\\") {
      index += 1 + (index + 1 < limit ? codeUnitLength(source, index + 1) : 0);
      continue;
    }
    if (source[index] === "%") {
      const lineEnd = source.indexOf("\n", index);
      if (lineEnd < 0 || lineEnd >= limit) return null;
      index = lineEnd + 1;
      continue;
    }
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && --depth === 0) return { from: start, to: index + 1 };
    index += codeUnitLength(source, index);
  }
  return null;
}

function isCitationCommand(name: string): boolean {
  const normalized = name.toLocaleLowerCase("en-US");
  return normalized === "cite" || normalized.startsWith("cite") || normalized.endsWith("cite");
}

function opaqueArgumentCount(name: string): number {
  const normalized = name.toLocaleLowerCase("en-US");
  if (normalized === "definecolor" || normalized === "colorlet") return 3;
  if (normalized === "mint" || normalized === "inputminted") return 2;
  return opaqueArgumentCommands.has(normalized) || isCitationCommand(normalized) || normalized === "href" ? 1 : 0;
}

function maskBraceArguments(source: string, readGroup: TikzGroupReader, start: number, count: number, ranges: Span[]): number {
  let cursor = start;
  for (let index = 0; index < count; index += 1) {
    const argument = readGroup(cursor, "{");
    if (!argument) break;
    addRange(ranges, argument.from, argument.to);
    cursor = skipTrivia(source, argument.to, ranges);
  }
  return cursor;
}

function maskMacroTarget(source: string, readGroup: TikzGroupReader, start: number, ranges: Span[]): number {
  const bracedTarget = readGroup(start, "{");
  if (bracedTarget) {
    addRange(ranges, bracedTarget.from, bracedTarget.to);
    return skipTrivia(source, bracedTarget.to, ranges);
  }
  if (source[start] === "\\") {
    const target = readCommand(source, start);
    addRange(ranges, start, target.end);
    return skipTrivia(source, target.end, ranges);
  }
  return start;
}

function maskMacroDefinition(source: string, readGroup: TikzGroupReader, start: number, definitionArgumentCount: number, ranges: Span[]): number {
  let cursor = maskMacroTarget(source, readGroup, start, ranges);
  if (cursor === start) return cursor;
  // newcommand-style macros may have both an argument-count option and a
  // default-argument option. Mask every immediately following option before
  // their definition bodies, while keeping malformed input narrow.
  for (;;) {
    const option = readGroup(cursor, "[", cursor + maxTikzLookahead, optionReadConstraints);
    if (!option) break;
    addRange(ranges, option.from, option.to);
    cursor = skipTrivia(source, option.to, ranges);
  }
  return maskBraceArguments(source, readGroup, cursor, definitionArgumentCount, ranges);
}

function maskDelimitedCode(source: string, start: number, ranges: Span[]): number {
  if (start >= source.length || isWhitespace(source[start])) return start;
  const width = codeUnitLength(source, start);
  const delimiter = source.slice(start, start + width);
  // TeX's delimiter-based inline literal commands cannot span a line. If a
  // user is still typing the closing delimiter, hide only the incomplete
  // current line rather than accidentally suppressing all later prose until a
  // matching character happens to occur.
  for (let cursor = start + width; cursor < source.length;) {
    if (source.startsWith(delimiter, cursor)) {
      addRange(ranges, start, cursor + width);
      return skipTrivia(source, cursor + width, ranges);
    }
    const character = source[cursor];
    if (character === "\r" || character === "\n") {
      addRange(ranges, start, cursor);
      return cursor;
    }
    cursor += codeUnitLength(source, cursor);
  }
  addRange(ranges, start, source.length);
  return source.length;
}

function maskDelimitedOrBracedCode(source: string, start: number, ranges: Span[]): number {
  if (source[start] !== "{") return maskDelimitedCode(source, start, ranges);
  // The brace form is also inline literal code. Preserve nested braces and
  // escaped characters, but never let an unfinished argument conceal a later
  // source line from the writing checker.
  let depth = 1;
  for (let cursor = start + 1; cursor < source.length;) {
    const character = source[cursor];
    if (character === "\\" && cursor + 1 < source.length && source[cursor + 1] !== "\r" && source[cursor + 1] !== "\n") {
      cursor += 1 + codeUnitLength(source, cursor + 1);
      continue;
    }
    if (character === "\r" || character === "\n") {
      addRange(ranges, start, cursor);
      return cursor;
    }
    if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) {
      addRange(ranges, start, cursor + 1);
      return cursor + 1;
    }
    cursor += codeUnitLength(source, cursor);
  }
  addRange(ranges, start, source.length);
  return source.length;
}

function rawUrlEnd(source: string, start: number): number | null {
  const first = source[start];
  if (first !== "h" && first !== "H" && first !== "f" && first !== "F") return null;
  for (const prefix of ["http://", "https://", "ftp://"]) {
    if (source.slice(start, start + prefix.length).toLowerCase() !== prefix) continue;
    let end = start + prefix.length;
    while (end < source.length && !isWhitespace(source[end])) end += 1;
    return end;
  }
  return null;
}

function mergeOrderedRanges(ranges: Span[]): Span[] {
  const merged: Span[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to);
    else merged.push({ ...range });
  }
  return merged;
}

function restoreTikzProse(source: string, masked: Span[], labels: Span[]): Span[] {
  if (!labels.length) return masked;
  const visible: Span[] = [];
  for (const label of labels) {
    let from = label.from;
    // Reapply the ordinary mask inside the label: math, comments, nested
    // commands, and inline code still aren't prose.
    for (const range of scanIgnoredLatexRanges(source.slice(label.from, label.to), false)) {
      addRange(visible, from, label.from + range.from);
      from = label.from + range.to;
    }
    addRange(visible, from, label.to);
  }
  const remaining: Span[] = [];
  let index = 0;
  for (const range of masked) {
    let from = range.from;
    while (index < visible.length && visible[index].from < range.to) {
      const prose = visible[index];
      addRange(remaining, from, prose.from);
      from = Math.max(from, prose.to);
      if (prose.to > range.to) break;
      index += 1;
    }
    addRange(remaining, from, range.to);
  }
  return remaining;
}

function scanIgnoredLatexRanges(source: string, keepTikzProse: boolean): Span[] {
  const ranges: Span[] = [];
  const tikzLabels: Span[] = [];
  const readTikzGroup = createTikzGroupReader(source);
  // Each non-prose environment installs its span at \begin and extends it at
  // \end. This preserves source order, so final merging stays linear.
  const nonProseStack: Array<{ name: string; range: Span; inDrawing: boolean }> = [];
  // The same technique keeps unmatched $ / \[ delimiters cheap and local.
  let pendingMath: { close: string; range: Span } | null = null;

  for (let index = 0; index < source.length;) {
    // An open literal environment owns its full body. Do not parse
    // dollars, comments, or nested commands within it: literal code often
    // contains all of those. Only look for its matching \end marker.
    const activeNonProse = nonProseStack.at(-1);
    if (activeNonProse && literalEnvironments.has(activeNonProse.name)) {
      if (source[index] === "\\") {
        const command = readCommand(source, index);
        if (command.name === "end") {
          const cursor = skipTrivia(source, command.end, ranges);
          const environment = balancedEnvironmentName(source, cursor);
          const environmentName = environment
            ? source.slice(environment.from + 1, environment.to - 1).trim().toLocaleLowerCase("en-US")
            : "";
          if (environment && environmentName === activeNonProse.name) {
            activeNonProse.range.to = skipTrivia(source, environment.to, ranges);
            nonProseStack.pop();
            index = activeNonProse.range.to;
            continue;
          }
        }
        index = Math.max(index + 1, command.end);
      } else {
        index += 1;
      }
      continue;
    }

    if (pendingMath?.close.startsWith("\\") && source.startsWith(pendingMath.close, index)) {
      pendingMath.range.to = index + pendingMath.close.length;
      index += pendingMath.close.length;
      pendingMath = null;
      continue;
    }

    if (source[index] === "%") {
      const end = source.indexOf("\n", index);
      addRange(ranges, index, end < 0 ? source.length : end);
      index = end < 0 ? source.length : end + 1;
      continue;
    }

    if (source[index] === "$") {
      if (pendingMath) {
        if (pendingMath.close === "$" || (pendingMath.close === "$$" && source.startsWith("$$", index))) {
          pendingMath.range.to = index + pendingMath.close.length;
          index += pendingMath.close.length;
          pendingMath = null;
        } else {
          index += 1;
        }
      } else {
        const delimiter = source[index + 1] === "$" ? "$$" : "$";
        const range = { from: index, to: index + delimiter.length };
        ranges.push(range);
        pendingMath = { close: delimiter, range };
        index += delimiter.length;
      }
      continue;
    }

    const urlEnd = rawUrlEnd(source, index);
    if (urlEnd !== null) {
      addRange(ranges, index, urlEnd);
      index = urlEnd;
      continue;
    }

    if (source[index] !== "\\") {
      index += 1;
      continue;
    }

    const commandStart = index;
    if (source[index + 1] === "(" || source[index + 1] === "[") {
      if (pendingMath) {
        addRange(ranges, commandStart, index + 2);
      } else {
        const range = { from: commandStart, to: index + 2 };
        ranges.push(range);
        pendingMath = { close: source[index + 1] === "(" ? "\\)" : "\\]", range };
      }
      index += 2;
      continue;
    }

    const command = readCommand(source, commandStart);
    const commandName = command.name.toLocaleLowerCase("en-US");
    const isInlineTikz = commandName === "tikz";
    const isStandaloneDrawing = !activeNonProse && !pendingMath && standaloneDrawingCommands.has(command.name);
    const unbracedDrawing = isInlineTikz || isStandaloneDrawing;
    // Reserve the command span before scanning trivia, which may append spans.
    const commandRange = { from: commandStart, to: command.end };
    ranges.push(commandRange);
    let cursor = commandName === "verb" || commandName === "lstinline"
      ? command.end : skipTrivia(source, command.end, ranges, unbracedDrawing);
    if (commandName === "verb") {
      const options = command.name === "Verb"
        ? readTikzGroup(cursor, "[", cursor + maxTikzLookahead, optionReadConstraints) : null;
      if (options) {
        addRange(ranges, options.from, options.to);
        cursor = skipWhitespace(source, options.to);
      }
      cursor = maskDelimitedOrBracedCode(source, cursor, ranges);
      index = Math.max(command.end, cursor);
      continue;
    }

    if (command.name === "begin" || command.name === "end") {
      const environment = readTikzGroup(cursor, "{", cursor + maxEnvironmentNameLength, optionReadConstraints);
      if (!environment) {
        index = command.end;
        continue;
      }
      const environmentName = source.slice(environment.from + 1, environment.to - 1).trim().toLocaleLowerCase("en-US");
      addRange(ranges, environment.from, environment.to);
      cursor = skipTrivia(source, environment.to, ranges);
      if (command.name === "begin") {
        const options = readTikzGroup(cursor, "[", cursor + maxTikzLookahead, optionReadConstraints);
        if (options) {
          addRange(ranges, options.from, options.to);
          cursor = skipTrivia(source, options.to, ranges);
        }
        if (nonProseEnvironments.has(environmentName)) {
          commandRange.to = cursor;
          nonProseStack.push({
            name: environmentName, range: commandRange,
            inDrawing: tikzNodeEnvironments.has(environmentName) && (!activeNonProse || activeNonProse.inDrawing)
          });
        }
      } else {
        const open = nonProseStack.at(-1);
        if (open?.name === environmentName) {
          nonProseStack.pop();
          open.range.to = cursor;
        }
      }
      index = Math.max(command.end, cursor);
      continue;
    }

    const canKeepLabels = keepTikzProse && !pendingMath && (!activeNonProse || activeNonProse.inDrawing);
    const path = activeNonProse?.inDrawing && tikzPathCommands.has(command.name)
      ? readTikzPath(source, readTikzGroup, cursor, source.length, "picture", command.name === "node")
      : isStandaloneDrawing
        ? readTikzPath(source, readTikzGroup, commandStart, source.length, "inline")
        : null;
    if (path) {
      addRange(ranges, cursor, path.to);
      if (canKeepLabels) tikzLabels.push(...path.labels);
      index = path.to;
      continue;
    }
    const isDrawingSettings = isDrawingSettingsCommand(commandName);
    const canReadOptions = !pendingMath && (!activeNonProse || activeNonProse.inDrawing) && !mathDelimiterCommands.has(commandName);
    const options = canReadOptions
      ? readTikzGroup(cursor, "[", cursor + maxTikzLookahead, optionReadConstraints)
      : null;
    if (options) {
      addRange(ranges, options.from, options.to);
      cursor = commandName === "lstinline" ? skipWhitespace(source, options.to) : skipTrivia(source, options.to, ranges, unbracedDrawing);
    }
    if (isInlineTikz) {
      if (source[cursor] === "{") {
        const drawing = readTikzGroup(cursor, "{", cursor + maxTikzLookahead);
        if (drawing) {
          addRange(ranges, cursor, drawing.to);
          if (canKeepLabels) tikzLabels.push(...bracedTikzLabels(source, readTikzGroup, drawing));
          cursor = drawing.to;
        }
      } else {
        const path = readTikzPath(source, readTikzGroup, cursor, source.length, "inline");
        if (path) {
          addRange(ranges, cursor, path.to);
          if (canKeepLabels) tikzLabels.push(...path.labels);
          cursor = path.to;
        }
      }
    } else if (isDrawingSettings) {
      const settings = readTikzGroup(cursor, "{");
      if (settings) {
        addRange(ranges, settings.from, settings.to);
        cursor = skipTrivia(source, settings.to, ranges);
        if (commandName === "tikzstyle" && (source[cursor] === "=" || source.startsWith("+=", cursor))) {
          const start = skipTrivia(source, cursor + (source[cursor] === "+" ? 2 : 1), ranges);
          const style = readTikzGroup(start, "[", start + maxTikzLookahead, optionReadConstraints);
          if (style) addRange(ranges, start, style.to);
          cursor = style?.to ?? start;
        }
      }
    } else if (commandName === "lstinline") {
      cursor = maskDelimitedOrBracedCode(source, cursor, ranges);
    } else if (commandName === "mintinline") {
      const language = readTikzGroup(cursor, "{", cursor + maxEnvironmentNameLength, optionReadConstraints);
      if (language) {
        addRange(ranges, language.from, language.to);
        cursor = maskDelimitedOrBracedCode(source, skipWhitespace(source, language.to), ranges);
      }
    } else {
      const macroDefinitionArgumentCount = macroDefinitionArgumentCounts.get(commandName);
      if (macroDefinitionArgumentCount !== undefined) {
        cursor = maskMacroDefinition(source, readTikzGroup, cursor, macroDefinitionArgumentCount, ranges);
      } else {
        const opaqueCount = opaqueArgumentCount(commandName);
        if (opaqueCount > 0) cursor = maskBraceArguments(source, readTikzGroup, cursor, opaqueCount, ranges);
      }
    }
    index = Math.max(command.end, cursor);
  }

  return restoreTikzProse(source, mergeOrderedRanges(ranges), tikzLabels);
}

/** Return ordered source spans that should not be sent to a prose checker. */
export function ignoredLatexRanges(source: string): Span[] {
  return scanIgnoredLatexRanges(source, true);
}

/** Replace syntax with spaces while retaining Unicode-scalar offsets and line breaks. */
export function maskLatexSource(source: string): string {
  const ranges = ignoredLatexRanges(source);
  if (!ranges.length) return source;
  const chunks: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, range.from);
    const end = Math.min(source.length, range.to);
    if (end <= start) continue;
    if (start > cursor) chunks.push(source.slice(cursor, start));
    // `harper-cli` reports Unicode scalar positions. One space for every
    // masked source scalar (while keeping `\n` and `\r` verbatim) keeps
    // diagnostics aligned after masked astral characters.
    let spaces = 0;
    let index = start;
    while (index < end) {
      const code = source.charCodeAt(index);
      if (code === 10 /* \n */ || code === 13 /* \r */) {
        if (spaces > 0) {
          chunks.push(" ".repeat(spaces));
          spaces = 0;
        }
        const breakStart = index;
        do {
          index += 1;
        } while (index < end && (source.charCodeAt(index) === 10 || source.charCodeAt(index) === 13));
        chunks.push(source.slice(breakStart, index));
        continue;
      }
      spaces += 1;
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < source.length) {
        const next = source.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          index += 2;
          continue;
        }
      }
      index += 1;
    }
    if (spaces > 0) chunks.push(" ".repeat(spaces));
    cursor = index;
  }
  if (cursor < source.length) chunks.push(source.slice(cursor));
  return chunks.join("");
}
