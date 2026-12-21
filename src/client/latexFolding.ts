import type { Text } from "@codemirror/state";
import { createInlineLiteralReader, isLatexLiteralEnvironment, literalEnvironmentEnd } from "./latexLiterals";
import { maskLatexComments } from "../shared/latexLiterals";
import { readLatexBalancedArgument, skipLatexTrivia } from "../shared/latexScanner";

interface EnvironmentCommand {
  kind: "begin" | "end";
  name: string;
  from: number;
  to: number;
}

const environmentCommand = /\\(begin|end)(?![A-Za-z@])/y;
const inlineEnvironmentArgument = /[ \t]*\{[ \t]*([A-Za-z0-9@:_*.+\-]+)[ \t]*\}/y;
const environmentName = /^[A-Za-z0-9@:_*.+\-]+$/;
const incompleteBeginCommand = /\\begin\s*\{\s*[A-Za-z0-9@:_*.+\-]*\s*(?:\}[ \t]*)?$/;
const environmentLookahead = 8_192;

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function* environmentCommands(doc: Text, start = 0, literal: { name: string | null } = { name: null }): Generator<EnvironmentCommand> {
  // Keep line-based literal/comment handling, but allow a real begin/end
  // argument to cross lines. Only that argument gets bounded lookahead.
  let position = start;
  for (let number = doc.lineAt(Math.min(start, doc.length)).number; number <= doc.lines; number++) {
    const line = doc.line(number);
    const text = line.text;
    const readLiteral = createInlineLiteralReader(text);
    let cursor = Math.max(0, position - line.from);
    while (cursor < text.length) {
      if (literal.name) {
        const close = literalEnvironmentEnd(text, cursor, literal.name);
        if (!close) break;
        yield { kind: "end", name: literal.name, from: line.from + close.from, to: line.from + close.to };
        literal.name = null;
        cursor = close.to;
        continue;
      }
      if (text[cursor] === "%") break;
      if (text[cursor] !== "\\") { cursor++; continue; }
      const literalEnd = readLiteral(cursor);
      if (literalEnd !== null) { cursor = literalEnd; continue; }
      environmentCommand.lastIndex = cursor;
      const match = environmentCommand.exec(text);
      if (!match) { cursor = Math.min(cursor + 2, text.length); continue; }
      const from = line.from + cursor;
      const localEnd = cursor + match[0].length;
      const tokenEnd = from + match[0].length;
      // Fast path for ordinary single-line \begin{name} / \end{name} without
      // slicing 8 KB per environment across large documents.
      inlineEnvironmentArgument.lastIndex = localEnd;
      const inline = inlineEnvironmentArgument.exec(text);
      let name: string | null;
      let to: number;
      if (inline) {
        name = inline[1];
        to = tokenEnd + inline[0].length;
      } else {
        const argumentSource = doc.sliceString(tokenEnd, Math.min(doc.length, tokenEnd + environmentLookahead));
        const argument = readLatexBalancedArgument(argumentSource, skipLatexTrivia(argumentSource, 0), "{", "}");
        name = argument && maskLatexComments(argumentSource.slice(argument.contentFrom, argument.contentTo)).trim();
        if (!argument || !name || !environmentName.test(name)) { cursor = localEnd; continue; }
        to = tokenEnd + argument.to;
      }
      yield { kind: match[1] as "begin" | "end", name, from, to };
      if (match[1] === "begin" && isLatexLiteralEnvironment(name)) literal.name = name;
      cursor = to - line.from;
    }
    position = Math.max(line.to + 1, line.from + cursor);
  }
}

/**
 * Finds the matching environment close after a known opening command. The
 * scanner intentionally ignores comments and common literal environments so
 * that examples in listings do not change structural folding or completion.
 */
export function findMatchingLatexEnvironmentEnd(doc: Text, from: number, name: string): { from: number; to: number } | null {
  let depth = 1;
  const literal = { name: isLatexLiteralEnvironment(name) ? name : null };
  for (const command of environmentCommands(doc, from, literal)) {
    if (command.name !== name) continue;
    if (command.kind === "begin") {
      depth += 1;
      continue;
    }
    depth -= 1;
    if (depth === 0) return { from: command.from, to: command.to };
  }
  return null;
}

const environmentsWithArguments = new Set([
  "tabular", "tabular*", "tabularx", "tabulary", "longtable", "array", "minipage", "figure", "figure*", "table", "table*",
  "subfigure", "subtable", "wrapfigure", "wraptable", "multicols", "multicols*"
]);

/** Arguments follow \begin{name} on its line, so a new pair keeps the cursor there. */
export function latexEnvironmentTakesArguments(name: string): boolean {
  return environmentsWithArguments.has(name);
}

/** Locate a nearby begin command, including trivia on preceding lines. */
export function latexEnvironmentBeginStart(doc: Text, position: number): number | null {
  const start = Math.max(0, position - environmentLookahead);
  const prefix = maskLatexComments(doc.sliceString(start, position));
  const match = incompleteBeginCommand.exec(prefix);
  return match && !isEscaped(prefix, match.index) ? start + match.index : null;
}

function existingEnvironmentOwnsEnd(doc: Text, beginStart: number, endTo: number, name: string): boolean {
  // Match the same-name depth used by findMatchingLatexEnvironmentEnd.
  // An unfinished unrelated environment cannot hide an outer owner, and
  // outer environments own `end` only when too few unmatched closes follow it.
  let outerDepth = 0;
  for (const command of environmentCommands(doc)) {
    if (command.from >= beginStart) break;
    if (command.name !== name) continue;
    if (command.kind === "begin") outerDepth++;
    else if (outerDepth > 0) outerDepth--;
  }
  if (outerDepth === 0) return false;
  let innerDepth = 0;
  for (const command of environmentCommands(doc, endTo)) {
    if (command.name !== name) continue;
    if (command.kind === "begin") innerDepth++;
    else if (innerDepth > 0) innerDepth--;
    else if (--outerDepth === 0) return false;
  }
  return true;
}

/**
 * Find an end command that belongs to an unfinished begin command, while
 * preserving an already balanced outer environment of the same name.
 */
export function findReusableLatexEnvironmentEnd(doc: Text, beginStart: number, afterBegin: number, name: string): { from: number; to: number } | null {
  const end = findMatchingLatexEnvironmentEnd(doc, afterBegin, name);
  if (!end || existingEnvironmentOwnsEnd(doc, beginStart, end.to, name)) return null;
  return end;
}
