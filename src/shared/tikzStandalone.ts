import { maskLatexComments, maskLatexLiteralContent } from "./latexLiterals.js";
import { findLatexDocumentClassMatches } from "./latexRoot.js";

const STANDALONE_CLASS = "standalone";
const BEGIN_TOKEN = "\\begin";
const TIKZPICTURE_ARG = "{tikzpicture}";

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || (code >= 128 && /\s/.test(String.fromCharCode(code)));
}

function skipSpaces(source: string, position: number): number {
  let cursor = position;
  while (cursor < source.length && isWhitespaceCode(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source.charCodeAt(cursor) === 92 /* \ */; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function hasTikzPictureEnvironment(visible: string): boolean {
  if (!visible.includes("tikzpicture")) return false;
  for (
    let index = visible.indexOf(BEGIN_TOKEN);
    index >= 0;
    index = visible.indexOf(BEGIN_TOKEN, index + BEGIN_TOKEN.length)
  ) {
    if (isEscaped(visible, index)) continue;
    const pos = skipSpaces(visible, index + BEGIN_TOKEN.length);
    if (visible.startsWith(TIKZPICTURE_ARG, pos)) return true;
  }
  return false;
}

/**
 * A complete `standalone` document that draws with TikZ, as opposed to a main
 * document. Comments and verbatim examples do not count.
 */
export function isStandaloneTikz(source: string): boolean {
  if (!source.includes(STANDALONE_CLASS) || !source.includes("\\documentclass")) return false;
  const visible = maskLatexComments(maskLatexLiteralContent(source));
  let matchedOptionsFrom = -1;
  let matchedOptionsTo = -1;
  let lastOptionsBrace = -1;
  const foundStandalone = findLatexDocumentClassMatches(visible, ({ optionsFrom, optionsTo, braceFrom }) => {
    // Only declarations sharing a closing ] can revisit the same brace.
    if (optionsFrom >= 0) {
      if (braceFrom === lastOptionsBrace) return false;
      lastOptionsBrace = braceFrom;
    }
    const nameStart = skipSpaces(visible, braceFrom + 1);
    if (!visible.startsWith(STANDALONE_CLASS, nameStart)) return false;
    const afterName = skipSpaces(visible, nameStart + STANDALONE_CLASS.length);
    if (visible.charCodeAt(afterName) !== 125 /* } */) return false;
    matchedOptionsFrom = optionsFrom;
    matchedOptionsTo = optionsTo;
    return true;
  });
  if (!foundStandalone) return false;
  if (matchedOptionsFrom >= 0 && matchedOptionsTo > matchedOptionsFrom) {
    if (visible.slice(matchedOptionsFrom, matchedOptionsTo).split(",").some((option) => option.trim() === "tikz")) {
      return true;
    }
  }
  return hasTikzPictureEnvironment(visible);
}
