import type { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, language } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import { parser } from "./latex.mjs";
import { classifyLatexReferenceCommand, isLatexReferenceKind, type LatexReferenceKind } from "../../shared/latexReferenceCommands";
import { maskLatexComments } from "../../shared/latexLiterals";
import { findLatexReferenceCompletionForCommand } from "../../shared/latexReferences";
import { isLatexEscaped, readLatexBalancedArgument, skipLatexTrivia } from "../../shared/latexScanner";
import { isDrawingLibraryCommand } from "../../shared/latexDrawingLibraries";

export type LatexArgumentKind = LatexReferenceKind | "environment" | "file" | "package" | "class" | "bibliographyStyle" | "drawingLibrary";
export interface LatexCursorArgument {
  kind: LatexArgumentKind;
  command: string;
  commandFrom: number;
  from: number;
  query: string;
  /** Contents of the first argument, for commands that complete their second. */
  firstArgument?: string;
}
export type LatexCursorRegion = "text" | "math" | "comment" | "literal";
export type LatexCursorContext =
  | { available: false; region: "unknown"; argument: null }
  | { available: true; region: LatexCursorRegion; argument: LatexCursorArgument | null };

// Compatibility scans are confined to an AST-identified command, not the
// document prefix. Oversized/unfinished contexts defer completion safely.
export const MAX_LATEX_CONTEXT_LENGTH = 8_192;
const parseBudgetMs = 5;
const argumentNodes = new Set([
  "EnvNameGroup", "ShortTextArgument", "TextArgument", "MathArgument", "OptionalArgument",
  "Group", "NonEmptyGroup", "DefinitionArgument", "FilePathArgument", "BareFilePathArgument", "UrlArgument"
]);
const mathContainers = new Set(["DollarMath", "ParenMath", "BracketMath"]);
const typedArguments: Readonly<Record<string, LatexArgumentKind>> = {
  EnvNameGroup: "environment", BibKeyArgument: "citation", RefArgument: "label",
  PackageArgument: "package", DocumentClassArgument: "class", FilePathArgument: "file"
};
const commandToken = /^(?:CtrlSeq|Begin|End)$|CtrlSeq$/;
const fileCommands = new Set(["input", "include", "subfile", "includegraphics", "bibliography", "addbibresource",
  "includepdf", "includesvg", "lstinputlisting", "inputminted", "import", "subimport"]);
const secondArgumentCommands = new Set(["inputminted", "import", "subimport"]);

function contextTree(state: EditorState, position: number): Tree | null {
  const activeLanguage = state.facet(language);
  if (!activeLanguage) {
    // Small standalone consumers/tests can use the same grammar. Never
    // manufacture context from a truncated tail with unknown literal state.
    return state.doc.length <= MAX_LATEX_CONTEXT_LENGTH ? parser.parse(state.sliceDoc()) : null;
  }
  if (activeLanguage.name !== "latex") return null;
  // ensureSyntaxTree returns the parse context's latest tree even if the
  // immutable state's tree has not yet been replaced by a view transaction.
  // Already-parsed positions require no additional parsing work.
  return ensureSyntaxTree(state, position, parseBudgetMs);
}

function rawContentClosed(state: EditorState, node: SyntaxNode): boolean {
  if (node.to - node.from > MAX_LATEX_CONTEXT_LENGTH) return false;
  const raw = state.sliceDoc(node.from, node.to);
  if (node.name === "VerbContent") {
    const start = raw.startsWith("*") ? 1 : 0;
    return raw.length > start + 1 && raw.at(-1) === raw[start];
  }
  if (!raw.startsWith("{")) return raw.length > 1 && raw.at(-1) === raw[0];
  // Braced inline literals are raw: '%' is not a TeX comment here.
  let depth = 0;
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] === "\\") { index++; continue; }
    if (raw[index] === "{") depth++;
    if (raw[index] === "}" && --depth === 0) return index === raw.length - 1;
  }
  return false;
}

function regionAt(state: EditorState, position: number, ancestors: readonly SyntaxNode[]): LatexCursorRegion {
  for (const node of ancestors) {
    if (node.name === "Comment" && (position < node.to || state.sliceDoc(node.to - 1, node.to) !== "\n")) return "comment";
    if (["VerbContent", "LstInlineContent"].includes(node.name)
      && (position < node.to || !rawContentClosed(state, node))) return "literal";
    if (node.name === "VerbatimContent") return "literal";
    if (node.name === "VerbatimEnvironment") {
      const end = node.getChild("EndEnv");
      if (!end || position < end.to) {
        const begin = node.getChild("BeginEnv");
        const close = begin?.getChild("EnvNameGroup")?.lastChild;
        if (begin && close?.name === "CloseBrace" && close.from < close.to && position >= begin.to) return "literal";
      }
    }
  }
  for (const node of ancestors) {
    if (node.name === "Math") return "math";
    if (["EquationEnvironment", "EquationArrayEnvironment"].includes(node.name)) {
      const begin = node.getChild("BeginEnv");
      const end = node.getChild("EndEnv");
      if (begin && position >= begin.to && (!end || position <= end.from)) return "math";
    }
    if (mathContainers.has(node.name)) {
      const last = node.lastChild;
      if (position < node.to || !last || last.type.isError) return "math";
    }
  }
  return "text";
}

function commandKind(command: string): LatexArgumentKind | null {
  if (command === "begin" || command === "end") return "environment";
  if (fileCommands.has(command)) return "file";
  if (command === "bibliographystyle") return "bibliographyStyle";
  if (command === "usepackage" || command === "RequirePackage") return "package";
  if (command === "documentclass") return "class";
  if (isDrawingLibraryCommand(command)) return "drawingLibrary";
  return classifyLatexReferenceCommand(command)?.kind ?? null;
}

function listItem(source: string, start: number): { from: number; query: string } {
  for (let index = start; index < source.length; index++) {
    if (source[index] === "%" && !isLatexEscaped(source, index)) {
      const newline = source.indexOf("\n", index);
      if (newline < 0) break;
      index = newline;
    } else if (source[index] === ",") start = index + 1;
  }
  const from = skipLatexTrivia(source, start);
  return { from, query: source.slice(from) };
}

function unfinishedMandatoryArgument(source: string, start: number, options: boolean): number | null {
  let index = skipLatexTrivia(source, start);
  while (options && source[index] === "[") {
    const argument = readLatexBalancedArgument(source, index, "[", "]");
    if (!argument) return null;
    index = skipLatexTrivia(source, argument.to);
  }
  if (source[index] !== "{" || readLatexBalancedArgument(source, index, "{", "}")) return null;
  // Never replace an outer value while editing a nested group. Comments do
  // not contribute braces, and completed optional arguments were skipped.
  const value = maskLatexComments(source.slice(index + 1));
  for (let cursor = 0; cursor < value.length; cursor++) {
    if (value[cursor] === "\\") { cursor++; continue; }
    if (value[cursor] === "{" || value[cursor] === "}") return null;
  }
  return index + 1;
}

/** The finished first argument, when the cursor has moved on to the one after it. */
function completedFirstArgument(source: string, start: number): { to: number; content: string } | null {
  let index = skipLatexTrivia(source, start);
  while (source[index] === "[") {
    const options = readLatexBalancedArgument(source, index, "[", "]");
    if (!options) return null;
    index = skipLatexTrivia(source, options.to);
  }
  const argument = readLatexBalancedArgument(source, index, "{", "}");
  return argument ? { to: argument.to, content: source.slice(index + 1, argument.to - 1) } : null;
}

function typedArgumentAt(state: EditorState, position: number, ancestors: readonly SyntaxNode[]): LatexCursorArgument | null {
  for (const node of ancestors) {
    const kind = typedArguments[node.name];
    if (!kind || position - node.from > MAX_LATEX_CONTEXT_LENGTH) continue;
    const owner = ancestors.find((ancestor) => ancestor.from <= node.from
      && ancestor.firstChild && commandToken.test(ancestor.firstChild.name));
    const token = owner?.firstChild;
    if (!token) continue;
    const command = state.sliceDoc(token.from + 1, token.to);
    // The shared classifier remains authoritative, including explicit
    // exclusions for citation configuration commands.
    if (commandKind(command) !== kind) continue;
    const source = state.sliceDoc(node.from, position);
    const start = kind === "citation" || kind === "label"
      ? source.startsWith("{") && !readLatexBalancedArgument(source, 0, "{", "}") ? 1 : null
      : unfinishedMandatoryArgument(source, 0, false);
    if (start === null) continue;
    const keyList = classifyLatexReferenceCommand(command)?.keyList;
    const argumentStart = kind === "label" ? skipLatexTrivia(source, start) : start;
    const result = keyList || kind === "package" || command === "bibliography"
      ? listItem(source, start) : { from: argumentStart, query: source.slice(argumentStart) };
    return { ...result, from: result.from + node.from, command, commandFrom: token.from, kind };
  }
  return null;
}

function commandTokenOf(node: SyntaxNode | null): SyntaxNode | null {
  let current = node;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (commandToken.test(current.name)) return current;
    current = current.firstChild;
  }
  return null;
}

function directCommandOwner(node: SyntaxNode): SyntaxNode | null {
  for (let current = node.parent; current; current = current.parent) {
    const first = current.firstChild;
    if (first && commandToken.test(first.name)) return first;
    // Argument wrappers such as BibliographyStyleArgument share the inner
    // argument's start offset; stop once we leave into prose/document nodes.
    if (current.from !== node.from) return null;
  }
  return null;
}

const skippableArgumentSiblings = new Set([
  "Whitespace", "NewLine", "Comment", "Group", "NonEmptyGroup", "OptionalArgument"
]);

function precedingCommandToken(state: EditorState, node: SyntaxNode, position: number): SyntaxNode | null {
  let current: SyntaxNode | null = node;
  let bracketDepth = 0;
  for (;;) {
    while (current && !current.prevSibling && current.parent && current.parent.from === current.from) {
      current = current.parent;
    }
    const previous: SyntaxNode | null = current?.prevSibling ?? null;
    if (!previous || position - previous.from > MAX_LATEX_CONTEXT_LENGTH) return null;
    current = previous;
    if (previous.name === "CloseBracket") {
      bracketDepth += 1;
      continue;
    }
    if (previous.name === "OpenBracket") {
      if (bracketDepth === 0) return null;
      bracketDepth -= 1;
      continue;
    }
    if (bracketDepth > 0 || skippableArgumentSiblings.has(previous.name)) continue;
    // Starred commands whose grammar rules do not absorb `*` emit a standalone
    // Normal (in text) or MathSpecialChar (in math) node directly after the
    // control sequence.
    if ((previous.name === "Normal" || previous.name === "MathSpecialChar")
      && state.sliceDoc(previous.from, previous.from + 1) === "*") {
      let beforeStar: SyntaxNode | null = previous;
      while (beforeStar && !beforeStar.prevSibling && beforeStar.parent && beforeStar.parent.from === beforeStar.from) {
        beforeStar = beforeStar.parent;
      }
      const token = commandTokenOf(beforeStar?.prevSibling ?? null);
      if (token && token.to === previous.from && state.sliceDoc(previous.from + 1, previous.to).trim() === "") {
        return token;
      }
      return null;
    }
    return commandTokenOf(previous);
  }
}

function recoveredEnvironmentCommand(ancestors: readonly SyntaxNode[], position: number): SyntaxNode | null {
  // In a specialized environment, an unfinished end name can be recovered
  // as the next Normal node instead of remaining inside EnvNameGroup. Return
  // that exact Begin/End command token directly without rescanning the prefix.
  for (const node of ancestors) {
    let previous = node.prevSibling;
    while (previous && ["Whitespace", "NewLine"].includes(previous.name)) previous = previous.prevSibling;
    for (let tail = previous; tail; tail = tail.lastChild) {
      if (tail.name !== "BeginEnv" && tail.name !== "EndEnv") continue;
      const group = tail.getChild("EnvNameGroup");
      const close = group?.lastChild;
      if (group && (!close || close.name !== "CloseBrace" || close.from === close.to)
        && position >= tail.to && position - tail.from <= MAX_LATEX_CONTEXT_LENGTH) {
        return commandTokenOf(tail);
      }
      break;
    }
  }
  return null;
}

function evaluateCommandArgument(state: EditorState, token: SyntaxNode, position: number): LatexCursorArgument | null {
  if (token.from < 0 || token.to > position || position - token.from > MAX_LATEX_CONTEXT_LENGTH) return null;
  const command = state.sliceDoc(token.from + 1, token.to);
  const kind = commandKind(command);
  if (!kind) return null;
  const source = state.sliceDoc(token.from, position);
  const tokenEnd = token.to - token.from + (source[token.to - token.from] === "*" ? 1 : 0);
  let result: { from: number; query: string; firstArgument?: string } | null;
  if (isLatexReferenceKind(kind)) {
    result = findLatexReferenceCompletionForCommand(source, tokenEnd, command);
  } else {
    const first = secondArgumentCommands.has(command) ? completedFirstArgument(source, tokenEnd) : null;
    const start = secondArgumentCommands.has(command) && !first
      ? null : unfinishedMandatoryArgument(source, first?.to ?? tokenEnd, !first && kind !== "environment");
    result = start === null ? null : kind === "package" || kind === "drawingLibrary" || command === "bibliography"
      ? listItem(source, start)
      : { from: start, query: source.slice(start), ...(first ? { firstArgument: first.content } : {}) };
  }
  return result ? { ...result, from: result.from + token.from, kind, command, commandFrom: token.from } : null;
}

function argumentAt(state: EditorState, position: number, ancestors: readonly SyntaxNode[]): LatexCursorArgument | null {
  const recovered = recoveredEnvironmentCommand(ancestors, position);
  if (recovered) return evaluateCommandArgument(state, recovered, position);
  const argumentNode = ancestors.find((node) => argumentNodes.has(node.name));
  if (!argumentNode || position - argumentNode.from > MAX_LATEX_CONTEXT_LENGTH) return null;
  const owner = directCommandOwner(argumentNode) ?? precedingCommandToken(state, argumentNode, position);
  return owner ? evaluateCommandArgument(state, owner, position) : null;
}

function isClosedDisplayMath(dollarMath: SyntaxNode): boolean {
  const open = dollarMath.firstChild;
  const display = open?.nextSibling;
  const close = display?.nextSibling;
  if (!open || open.name !== "Dollar" || !display || display.name !== "DisplayMath"
    || !close || close.name !== "Dollar" || close.nextSibling !== null) {
    return false;
  }
  const innerOpen = display.firstChild;
  const innerClose = display.lastChild;
  return Boolean(innerOpen && innerClose && innerOpen.name === "Dollar" && innerClose.name === "Dollar"
    && innerClose.from > innerOpen.from && close.from === display.to);
}

// A blank line can force Lezer to end a math node with a recovery error.
// The following formula tokens then appear as siblings, even across comments.
function followsUnclosedMath(node: SyntaxNode): boolean {
  const limit = node.from - MAX_LATEX_CONTEXT_LENGTH;
  for (let prev = node.prevSibling; prev && prev.to >= limit; prev = prev.prevSibling) {
    if (prev.name === "BracketMath" || prev.name === "ParenMath") return !!prev.lastChild?.type.isError;
    if (prev.name === "KnownEnvironment") {
      const env = prev.firstChild;
      if (env?.name === "EquationEnvironment" || env?.name === "EquationArrayEnvironment") {
        return !env.getChild("EndEnv");
      }
    }
    if (prev.name === "EndEnv" || prev.name === "End") break;
  }
  return false;
}

/**
 * True only when `position` sits inside an empty inline `$|$` pair rather than
 * inside the opening/closing `$$` delimiter of display math (`$|$x$$`, `$$x$|$`,
 * `$$|$$`) or another non-pair math context.
 */
export function isEmptyInlineDollarPairAt(state: EditorState, position: number, autoInserted = false): boolean {
  if (position < 1 || position >= state.doc.length) return false;
  if (state.sliceDoc(position - 1, position + 1) !== "$$") return false;
  if ((position >= 2 && state.sliceDoc(position - 2, position - 1) === "$")
    || state.sliceDoc(position + 1, position + 2) === "$") {
    return false;
  }
  const after = state.sliceDoc(position + 1, position + 2);
  if (after && !/[\s)\]}:;>,.]/.test(after)) return false;
  const tree = contextTree(state, autoInserted ? position : Math.min(state.doc.length, position + MAX_LATEX_CONTEXT_LENGTH));
  if (!tree) return false;
  const ancestors: SyntaxNode[] = [];
  for (let node: SyntaxNode | null = tree.resolveInner(position, -1); node; node = node.parent) ancestors.push(node);
  if (regionAt(state, position, ancestors) !== "math") return false;
  const dollarMath = ancestors.find((node) => node.name === "DollarMath");
  if (!dollarMath || dollarMath.from !== position - 1) return false;
  if (followsUnclosedMath(dollarMath)) return false;
  if (autoInserted) return true;
  // An inferred close at a partial parse boundary says nothing about the
  // remainder of the display. Never consume a second dollar on that evidence.
  if (tree.length < state.doc.length && dollarMath.to >= tree.length) return false;
  return !isClosedDisplayMath(dollarMath);
}

/** One cursor-local query for editor features; no source-wide symbol scan. */
export function latexContextAt(state: EditorState, position: number): LatexCursorContext {
  position = Math.max(0, Math.min(position, state.doc.length));
  const tree = contextTree(state, position);
  if (!tree) return { available: false, region: "unknown", argument: null };
  const ancestors: SyntaxNode[] = [];
  for (let node: SyntaxNode | null = tree.resolveInner(position, -1); node; node = node.parent) ancestors.push(node);
  const region = regionAt(state, position, ancestors);
  if (region === "literal" || region === "comment") return { available: true, region, argument: null };
  const argument = typedArgumentAt(state, position, ancestors) ?? argumentAt(state, position, ancestors);
  return { available: true, region, argument };
}
