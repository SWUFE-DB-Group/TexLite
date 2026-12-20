import { maskLatexComments, maskLatexLiteralContent } from "./latexLiterals.js";

const DOCUMENTCLASS_TOKEN = "\\documentclass";

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source.charCodeAt(cursor) === 92 /* \ */; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function isCommandNameLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 64;
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || (code >= 128 && /\s/.test(String.fromCharCode(code)));
}

function skipSpaces(source: string, position: number): number {
  let cursor = position;
  while (cursor < source.length && isWhitespaceCode(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

export interface DocumentClassMatch {
  optionsFrom: number;
  optionsTo: number;
  braceFrom: number;
}

/**
 * Visit unescaped `\\documentclass` declarations in already-masked TeX source
 * in linear time without regex backtracking over long masked-comment runs.
 */
export function findLatexDocumentClassMatches(
  visible: string,
  visitor: (match: DocumentClassMatch) => boolean
): boolean {
  let lastBracketFrom = -1;
  let lastBracketPos = -2;
  let lastAfterBracket = -1;

  const findNextCloseBracket = (from: number): number => {
    if (lastBracketPos === -1 && from >= lastBracketFrom) return -1;
    if (lastBracketPos >= from && from >= lastBracketFrom) return lastBracketPos;
    lastBracketFrom = from;
    lastBracketPos = visible.indexOf("]", from);
    lastAfterBracket = lastBracketPos >= 0 ? skipSpaces(visible, lastBracketPos + 1) : -1;
    return lastBracketPos;
  };

  for (
    let index = visible.indexOf(DOCUMENTCLASS_TOKEN);
    index >= 0;
    index = visible.indexOf(DOCUMENTCLASS_TOKEN, index + DOCUMENTCLASS_TOKEN.length)
  ) {
    if (isEscaped(visible, index)) continue;
    const afterToken = index + DOCUMENTCLASS_TOKEN.length;
    if (afterToken < visible.length && isCommandNameLetter(visible.charCodeAt(afterToken))) continue;

    let pos = skipSpaces(visible, afterToken);
    let optionsFrom = -1;
    let optionsTo = -1;
    if (visible.charCodeAt(pos) === 91 /* [ */) {
      const closeBracket = findNextCloseBracket(pos + 1);
      if (closeBracket < 0) continue;
      optionsFrom = pos + 1;
      optionsTo = closeBracket;
      pos = closeBracket === lastBracketPos ? lastAfterBracket : skipSpaces(visible, closeBracket + 1);
    }
    if (visible.charCodeAt(pos) !== 123 /* { */) continue;
    if (visitor({ optionsFrom, optionsTo, braceFrom: pos })) return true;
  }
  return false;
}

/**
 * Return whether source contains a real `\\documentclass` declaration.
 * Literal code and comments are ignored consistently by browser-side root
 * selection and server-side ZIP import.
 */
export function hasLatexDocumentClass(source: string): boolean {
  if (!source.includes(DOCUMENTCLASS_TOKEN)) return false;
  const visible = maskLatexComments(maskLatexLiteralContent(source));
  return findLatexDocumentClassMatches(visible, () => true);
}
