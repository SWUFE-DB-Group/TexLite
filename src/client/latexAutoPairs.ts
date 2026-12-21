import { isLatexEscaped } from "../shared/latexScanner";
import { EditorState, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { latexOpaqueContextAt } from "../shared/latexLiterals";
import { isEmptyInlineDollarPairAt, latexContextAt, MAX_LATEX_CONTEXT_LENGTH } from "./latex/context";
import { indexedLatexOpaqueAt } from "./latexPairLiteralIndex";
import { findReusableLatexEnvironmentEnd, latexEnvironmentBeginStart, latexEnvironmentTakesArguments } from "./latexFolding";

export interface LatexAutoPair {
  insert: string;
  cursorOffset: number;
  kind: "environment" | "delimiter";
}

function lineContext(source: string, from: number, text: string): {
  nextSource: string;
  cursor: number;
  lineStart: number;
  prefix: string;
  suffix: string;
} {
  const nextSource = source.slice(0, from) + text + source.slice(from);
  const cursor = from + text.length;
  const lineStart = nextSource.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
  const lineEnd = nextSource.indexOf("\n", cursor);
  return {
    nextSource,
    cursor,
    lineStart,
    prefix: nextSource.slice(lineStart, cursor),
    suffix: nextSource.slice(cursor, lineEnd < 0 ? nextSource.length : lineEnd)
  };
}

function environmentMatch(context: ReturnType<typeof lineContext>): RegExpMatchArray | null {
  if (context.suffix.trim()) return null;
  return context.prefix.match(/^([ \t]*)\\begin\s*\{\s*([A-Za-z][A-Za-z0-9*:_-]*)\s*\}$/);
}

function environmentPair(doc: Text, cursor: number, match: RegExpMatchArray, unit: string): LatexAutoPair | null {
  const environment = match[2];
  const beginStart = latexEnvironmentBeginStart(doc, cursor);
  if (beginStart !== null && findReusableLatexEnvironmentEnd(doc, beginStart, cursor, environment)) return null;
  const bodyIndent = match[1] + unit;
  const insert = "\n" + bodyIndent + "\n" + match[1] + "\\end{" + environment + "}";
  return { insert, cursorOffset: latexEnvironmentTakesArguments(environment) ? 0 : 1 + bodyIndent.length, kind: "environment" };
}

function delimiterMatch(context: ReturnType<typeof lineContext>): RegExpMatchArray | null {
  if (context.suffix.trim()) return null;
  const match = /\\left[ \t]*(\\[{}]|[()[\]|.])$/.exec(context.prefix);
  return match && !isLatexEscaped(context.prefix, match.index) ? match : null;
}

function delimiterPair(match: RegExpMatchArray): LatexAutoPair | null {
  const closing: Record<string, string> = {
    "(": "\\right)",
    ")": "\\right(",
    "[": "\\right]",
    "]": "\\right[",
    "|": "\\right|",
    "\\{": "\\right\\}",
    "\\}": "\\right\\{"
  };
  const insert = closing[match[1]];
  if (!insert) return null;
  return { insert, cursorOffset: 0, kind: "delimiter" };
}

/**
 * Returns a closing insertion when a user has just completed a safe, standalone
 * LaTeX environment or scalable delimiter expression. The caller can apply the
 * returned insertion in the same transaction as the original input.
 */
export function latexAutoPair(
  source: string,
  from: number,
  to: number,
  text: string,
  unit = "\t"
): LatexAutoPair | null {
  if (from !== to || !text) return null;
  const context = lineContext(source, from, text);
  const environment = environmentMatch(context);
  const delimiter = environment ? null : delimiterMatch(context);
  if (!environment && !delimiter) return null;
  if (latexOpaqueContextAt(context.nextSource, environment ? context.lineStart + environment[1].length : context.cursor)) return null;
  if (environment) return environmentPair(Text.of(context.nextSource.split("\n")), context.cursor, environment, unit);
  if (delimiter) return delimiterPair(delimiter);
  return null;
}

export function latexAutoPairAtCursor(source: string, cursor: number, unit = "\t"): LatexAutoPair | null {
  if (cursor < 0 || cursor > source.length) return null;
  const context = lineContext(source, cursor, "");
  const environment = environmentMatch(context);
  const delimiter = environment ? null : delimiterMatch(context);
  if (!environment && !delimiter) return null;
  if (latexOpaqueContextAt(context.nextSource, environment ? context.lineStart + environment[1].length : context.cursor)) return null;
  if (environment) return environmentPair(Text.of(context.nextSource.split("\n")), context.cursor, environment, unit);
  if (delimiter) return delimiterPair(delimiter);
  return null;
}

function opaqueAt(state: EditorState, position: number): boolean {
  const context = latexContextAt(state, position);
  if (context.available) return context.region === "literal" || context.region === "comment";
  // With an incomplete syntax tree, never infer literal state from a tail.
  return indexedLatexOpaqueAt(state, position)
    ?? (position > MAX_LATEX_CONTEXT_LENGTH || !!latexOpaqueContextAt(state.sliceDoc(0, position), position));
}

function editorPair(state: EditorState, cursor: number, text: string): LatexAutoPair | null {
  const line = state.doc.lineAt(cursor);
  const context = lineContext(line.text, cursor - line.from, text);
  const environment = environmentMatch(context);
  const delimiter = environment ? null : delimiterMatch(context);
  if (!environment) return delimiter && !opaqueAt(state, cursor) ? delimiterPair(delimiter) : null;
  // Check whether \begin itself starts inside an enclosing comment or literal
  // environment; checking after \begin{verbatim} sees the newly opened literal.
  if (opaqueAt(state, Math.min(cursor, line.from + environment[1].length))) return null;
  const doc = text ? state.doc.replace(cursor, cursor, Text.of(text.split("\n"))) : state.doc;
  return environmentPair(doc, cursor + text.length, environment, state.facet(indentUnit));
}

const escapedClosers: Readonly<Record<string, string>> = { "[": "\\]", "(": "\\)", "{": "\\}" };
/** A sized delimiter is closed by its own command, never by a bare closer. */
const sizedDelimiter = /\\(?:left|right|middle|[bB]igg?[lmr]?)\s*\\$/;

/** The character before `position` is a backslash that is not itself escaped. */
function followsActiveBackslash(doc: Text, position: number): boolean {
  let count = 0;
  while (position - count > 0 && count < 64 && doc.sliceString(position - count - 1, position - count) === "\\") count += 1;
  return count % 2 === 1;
}

/** `\[`, `\(` and `\{` close with their escaped forms; a plain closer would be wrong TeX. */
function escapedDelimiterInput(view: EditorView, from: number, to: number, text: string, insert: () => Transaction): boolean {
  const { doc } = view.state;
  if (from !== to || !followsActiveBackslash(doc, from)) return false;
  // Typing the closer by hand steps over the one already there.
  if (text.length === 1 && "])}".includes(text) && doc.sliceString(from, from + 2) === "\\" + text) {
    view.dispatch({ changes: { from: from - 1, to: from }, selection: { anchor: from + 1 }, userEvent: "input.type" });
    return true;
  }
  const closer = escapedClosers[text];
  if (!closer || opaqueAt(view.state, from)) return false;
  const next = doc.sliceString(from, from + 1);
  const pairs = (!next || /[\s)\]}:;>]/.test(next)) && !sizedDelimiter.test(doc.sliceString(doc.lineAt(from).from, from));
  const input = insert();
  if (!pairs) { view.dispatch(input); return true; }
  const cursor = input.newSelection.main.head;
  view.dispatch(view.state.update(input, { sequential: true, changes: { from: cursor, insert: closer }, selection: { anchor: cursor }, annotations: Transaction.userEvent.of("input.type") }));
  return true;
}

// An empty inline pair and the opening of display math have identical text.
// Remember the pair we actually inserted, including while its body is edited.
// An edit outside the body invalidates the hint (e.g. typing a display formula).
const insertedDollarPair = StateEffect.define<number>();
export const latexDollarPairState = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(pair, tr) {
    for (const effect of tr.effects) {
      if (effect.is(insertedDollarPair)) return { from: effect.value, to: effect.value };
    }
    if (!pair || !tr.docChanged) return pair;
    let inside = true;
    tr.changes.iterChangedRanges((from, to) => {
      if (from < pair.from || to > pair.to) inside = false;
    });
    return inside ? { from: pair.from, to: tr.changes.mapPos(pair.to, 1) } : null;
  }
});

/**
 * `$` opens a pair only in ordinary text, where the parser says no math is open,
 * and steps over a closer already at the cursor. Elsewhere it is an ordinary character.
 */
function dollarInput(view: EditorView, from: number, to: number, insert: () => Transaction): boolean {
  const { state } = view;
  if (followsActiveBackslash(state.doc, from)) return false;
  const context = latexContextAt(state, from);
  if (!context.available) return false;
  const next = state.sliceDoc(to, to + 1);
  if (from !== to) {
    if (context.region !== "text") return false;
    view.dispatch({ changes: [{ from, insert: "$" }, { from: to, insert: "$" }], selection: { anchor: from + 1, head: to + 1 }, userEvent: "input.type" });
    return true;
  }
  if (context.region === "math" && next === "$") {
    view.dispatch({ selection: { anchor: from + 1 }, scrollIntoView: true, userEvent: "input.type" });
    return true;
  }
  if (context.region !== "text" || (next && !/[\s)\]}:;>,.]/.test(next))) return false;
  const input = insert();
  const cursor = input.newSelection.main.head;
  view.dispatch(view.state.update(input, {
    sequential: true, changes: { from: cursor, insert: "$" }, selection: { anchor: cursor },
    effects: insertedDollarPair.of(cursor), annotations: Transaction.userEvent.of("input.type")
  }));
  return true;
}

/** Backspace in an empty `\[|\]` or `$|$` removes the pair, as it does for plain brackets. */
export function deleteLatexEscapedPair(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length !== 1 || !main.empty || main.head < 1) return false;
  const pair = state.field(latexDollarPairState, false);
  if (state.sliceDoc(main.head - 1, main.head + 1) === "$$" && !followsActiveBackslash(state.doc, main.head - 1)
    && isEmptyInlineDollarPairAt(state, main.head, pair?.from === main.head && pair.to === main.head)) {
    view.dispatch({ changes: { from: main.head - 1, to: main.head + 1 }, scrollIntoView: true, userEvent: "delete.backward" });
    return true;
  }
  if (main.head < 2) return false;
  const before = state.sliceDoc(main.head - 2, main.head);
  if (before[0] !== "\\" || escapedClosers[before[1]] === undefined || state.sliceDoc(main.head, main.head + 2) !== escapedClosers[before[1]]
    || !followsActiveBackslash(state.doc, main.head - 1)) return false;
  view.dispatch({ changes: { from: main.head - 2, to: main.head + 2 }, scrollIntoView: true, userEvent: "delete.backward" });
  return true;
}

/** Enter after the arguments of a just-paired environment goes to its empty body. */
export function enterLatexEnvironmentBody(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length !== 1 || !main.empty) return false;
  const line = state.doc.lineAt(main.head);
  if (main.head !== line.to || line.number + 2 > state.doc.lines) return false;
  const name = /^[ \t]*\\begin\s*\{\s*([^{}\s]+)\s*\}/.exec(line.text)?.[1];
  const body = state.doc.line(line.number + 1);
  if (!name || body.text.trim() || state.doc.line(line.number + 2).text.trim() !== "\\end{" + name + "}") return false;
  view.dispatch({ selection: { anchor: body.to }, scrollIntoView: true, userEvent: "select" });
  return true;
}

/** Keep automatic pairs atomic for undo, collaboration and source observers. */
export function latexAutoPairInput(view: EditorView, from: number, to: number, text: string, insert: () => Transaction): boolean {
  if (view.state.readOnly || view.composing || view.state.selection.ranges.length !== 1) return false;
  // Ordinary prose never needs a whole-document string or literal-state scan.
  // Reuse the exact insertion predicates before materializing global context.
  if (text === "$") return dollarInput(view, from, to, insert);
  const pair = from === to && text ? editorPair(view.state, from, text) : null;
  if (!pair) return escapedDelimiterInput(view, from, to, text, insert);
  const input = insert();
  if (!input.docChanged) return false;
  const cursor = input.newSelection.main.head;
  view.dispatch(view.state.update(input, {
    sequential: true,
    changes: { from: cursor, insert: pair.insert },
    selection: { anchor: cursor + pair.cursorOffset },
    annotations: Transaction.userEvent.of("input.type")
  }));
  return true;
}

/** closeBrackets steps over a closer by replacing it with the same character. */
function leavesDocumentUnchanged(transaction: Transaction): boolean {
  if (!transaction.docChanged) return true;
  let same = true;
  transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    same &&= toA - fromA === inserted.length && transaction.startState.sliceDoc(fromA, toA) === inserted.toString();
  });
  return same;
}

// Extend the transaction that steps over an auto-inserted '}', never dispatch
// recursively from an update listener.
export const latexSkippedBracePair = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.selection || !transaction.isUserEvent("input") || !leavesDocumentUnchanged(transaction)
    || transaction.startState.readOnly || transaction.newSelection.ranges.length !== 1
    || !transaction.newSelection.main.empty) return transaction;
  const cursor = transaction.newSelection.main.head;
  const pair = editorPair(transaction.startState, cursor, "");
  if (!pair) return transaction;
  return [transaction, {
    sequential: true,
    changes: { from: cursor, insert: pair.insert },
    selection: { anchor: cursor + pair.cursorOffset },
    userEvent: "input.complete"
  }];
});
