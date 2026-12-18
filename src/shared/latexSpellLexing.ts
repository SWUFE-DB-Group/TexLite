// Lexical primitives used by the LaTeX and TikZ spell-check scanners.
export interface Span {
  from: number;
  to: number;
}

/** Number of brace arguments after a macro/environment target. */
export const macroDefinitionArgumentCounts = new Map<string, number>([
  ["newcommand", 1], ["renewcommand", 1], ["providecommand", 1], ["declarerobustcommand", 1],
  ["newenvironment", 2], ["renewenvironment", 2],
  ["newdocumentcommand", 2], ["renewdocumentcommand", 2], ["providedocumentcommand", 2], ["declaredocumentcommand", 2],
  ["declaremathoperator", 1], ["declarepaireddelimiter", 2]
]);

export function addRange(ranges: Span[], from: number, to: number): void {
  if (to > from) ranges.push({ from, to });
}

export function isWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\r" || character === "\n";
}

export function isCommandNameCharacter(character: string | undefined): boolean {
  if (!character) return false;
  const code = character.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
    || character === "@" || character === ":" || character === "_";
}

export function isParagraphBreak(source: string, index: number, limit = source.length): boolean {
  if (source[index] !== "\n") return false;
  let next = index + 1;
  while (next < limit && isWhitespace(source[next]) && source[next] !== "\n") next += 1;
  return next < limit && source[next] === "\n";
}

export function skipWhitespace(source: string, start: number, stopAtParagraph = false): number {
  let index = start;
  while (isWhitespace(source[index]) && !(stopAtParagraph && isParagraphBreak(source, index))) index += 1;
  return index;
}

/** Skip whitespace and TeX comments between arguments while masking comments. */
export function skipTrivia(source: string, start: number, ranges?: Span[], stopAtParagraph = false): number {
  let index = skipWhitespace(source, start, stopAtParagraph);
  while (source[index] === "%") {
    const lineEnd = source.indexOf("\n", index);
    const end = lineEnd < 0 ? source.length : lineEnd;
    if (ranges) addRange(ranges, index, end);
    index = skipWhitespace(source, end, stopAtParagraph);
  }
  return index;
}

export function codeUnitLength(source: string, index: number): number {
  const code = source.codePointAt(index);
  return code !== undefined && code > 0xffff ? 2 : 1;
}

export function readCommand(source: string, start: number): { name: string; end: number } {
  let end = start + 1;
  if (isCommandNameCharacter(source[end])) while (isCommandNameCharacter(source[end])) end += 1;
  else if (end < source.length) end += codeUnitLength(source, end);
  const name = source.slice(start + 1, end);
  if (source[end] === "*") end += 1;
  return { name, end };
}
