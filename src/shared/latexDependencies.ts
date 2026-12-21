/** Lightweight extraction of source and bibliography dependencies from TeX. */

import {
  createLatexArgumentCache,
  forEachLatexCommand,
  isLatexCommentStart,
  isLatexEscaped,
  readLatexBalancedArgument,
  readLatexMandatoryArguments,
  skipLatexComment,
  skipLatexTrivia,
  type LatexArgumentCache,
  type LatexArgumentSpan
} from "./latexScanner.js";

export interface LatexPathReference {
  path: string;
  command: string;
  from: number;
  to: number;
  /** Directory argument of an import-package directive, when present. */
  directory?: string;
}

function pathRanges(
  cache: LatexArgumentCache, argument: LatexArgumentSpan, splitOnComma = false
): LatexPathReference[] {
  const { source } = cache;
  const paths: LatexPathReference[] = [];
  let from = -1;
  let to = -1;
  let fragment = argument.contentFrom;
  let prefix = "";
  let dynamic = false;
  let index = argument.contentFrom;
  while (index <= argument.contentTo) {
    if (index === argument.contentTo || (splitOnComma && source[index] === ",")) {
      if (!dynamic && from >= 0) {
        const path = prefix + source.slice(fragment, to);
        paths.push({ path: path.trimEnd(), command: "", from, to });
      }
      fragment = ++index;
      from = -1;
      prefix = "";
      dynamic = false;
      continue;
    }
    if (isLatexCommentStart(source, index)) {
      // TeX removes comments, including their newline. Keep the original
      // offsets for navigation even when a path spans multiple fragments.
      if (from >= 0 && !dynamic) prefix += source.slice(fragment, index);
      index = skipLatexComment(source, index);
      if (source[index] === "\n") index += 1;
      fragment = index;
      continue;
    }
    if (source[index] === "{" && !isLatexEscaped(source, index)) {
      // Nested commands are visited separately. Skip their groups here so
      // neither their contents nor their commas become sibling filenames.
      if (!splitOnComma) return [];
      dynamic = true;
      const nested = readLatexBalancedArgument(source, index, "{", "}", cache);
      if (!nested || nested.to > argument.contentTo) break;
      index = nested.to;
      continue;
    }
    if (!dynamic && !/\s/.test(source[index])) {
      if (from < 0) from = fragment = index;
      to = index + 1;
    }
    index += 1;
  }
  return paths;
}

/** Read TeX's common `\\input filename` form without guessing macro expansion. */
function readUnbracedInputPath(source: string, start: number): LatexPathReference | null {
  const from = skipLatexTrivia(source, start);
  if (from >= source.length || /[\\{}\[\]#~]/.test(source[from])) return null;
  let to = from;
  while (to < source.length && !/\s/.test(source[to]) && !isLatexCommentStart(source, to)) {
    if (/[\\{}\[\]#~]/.test(source[to])) break;
    to += 1;
  }
  if (to === from) return null;
  return { path: source.slice(from, to), command: "", from, to };
}

/**
 * Find source files pulled into a LaTeX document. Paths intentionally remain
 * raw: project-level code is responsible for resolving them safely.
 */
export interface LatexSourceInclude extends LatexPathReference {
  commandFrom: number;
  commandTo: number;
}

export function findLatexSourceIncludes(source: string, cache?: LatexArgumentCache): LatexSourceInclude[] {
  const activeCache = cache?.source === source ? cache : createLatexArgumentCache(source);
  const includes: LatexSourceInclude[] = [];
  forEachLatexCommand(source, (command) => {
    const name = command.name.toLowerCase();
    if (name === "input" || name === "include" || name === "subfile") {
      const argument = readLatexMandatoryArguments(source, command.to, 1, activeCache)[0];
      if (argument) {
        for (const include of pathRanges(activeCache, argument)) includes.push({ ...include, command: command.name, commandFrom: command.from, commandTo: argument.to });
      } else if (name === "input") {
        const include = readUnbracedInputPath(source, command.to);
        if (include) includes.push({ ...include, command: command.name, commandFrom: command.from, commandTo: include.to });
      }
      return;
    }
    if (name !== "import" && name !== "subimport" && name !== "includefrom" && name !== "inputfrom"
      && name !== "subinputfrom" && name !== "subincludefrom") return;
    const argumentsFound = readLatexMandatoryArguments(source, command.to, 2, activeCache);
    if (argumentsFound.length !== 2) return;
    const directoryArg = argumentsFound[0];
    const directory = pathRanges(activeCache, directoryArg)[0]?.path ?? "";
    if (!directory && skipLatexTrivia(source, directoryArg.contentFrom) < directoryArg.contentTo) return;
    const file = pathRanges(activeCache, argumentsFound[1])[0];
    if (!file) return;
    const separator = directory && !directory.endsWith("/") ? "/" : "";
    includes.push({
      path: directory + separator + file.path,
      command: command.name,
      commandFrom: command.from,
      commandTo: argumentsFound[1].to,
      from: file.from,
      to: file.to,
      directory
    });
  }, activeCache);
  return includes;
}

/** Find bibliography resources declared by a LaTeX document. */
export function findLatexBibliographyFiles(source: string, cache?: LatexArgumentCache): LatexPathReference[] {
  const activeCache = cache?.source === source ? cache : createLatexArgumentCache(source);
  const files: LatexPathReference[] = [];
  forEachLatexCommand(source, (command) => {
    const name = command.name.toLowerCase();
    if (name !== "bibliography" && name !== "addbibresource" && name !== "addglobalbib" && name !== "addsectionbib") return;
    const argument = readLatexMandatoryArguments(source, command.to, 1, activeCache)[0];
    if (!argument) return;
    const splitOnComma = name === "bibliography";
    for (const file of pathRanges(activeCache, argument, splitOnComma)) files.push({ ...file, command: command.name });
  }, activeCache);
  return files;
}
