import { HighlightStyle, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { Tag, tags } from "@lezer/highlight";
import { classifyLatexReferenceCommand } from "../../shared/latexReferenceCommands";

// Parent tags preserve the language's semantics for other highlighters. These
// refinements distinguish environments from reference keys and raw text from math.
export const latexHighlightTags = {
  environment: Tag.define(tags.attributeValue),
  referenceKey: Tag.define(tags.attributeValue),
  heading: Tag.define(tags.heading),
  mathDelimiter: Tag.define(tags.string),
  literal: Tag.define(tags.string)
};

export const latexHighlightStyle = HighlightStyle.define([
  { tag: tags.tagName, class: "cm-tl-command" },
  { tag: tags.keyword, class: "cm-tl-structure" },
  { tag: latexHighlightTags.environment, class: "cm-tl-environment" },
  { tag: latexHighlightTags.heading, class: "cm-tl-heading" },
  { tag: latexHighlightTags.mathDelimiter, class: "cm-tl-math-delimiter" },
  { tag: latexHighlightTags.literal, class: "cm-tl-literal" },
  { tag: tags.attributeValue, class: "cm-tl-key" },
  { tag: latexHighlightTags.referenceKey, class: "cm-tl-key" },
  { tag: tags.escape, class: "cm-tl-special" },
  { tag: [tags.brace, tags.squareBracket], class: "cm-tl-bracket" },
  { tag: tags.comment, class: "cm-tl-comment" }
]);

const commandToken = /^(?:CtrlSeq|Csname)$|CtrlSeq$/;
// The grammar specializes known text, reference, declaration and layout
// commands. Math symbols/operators/font macros generally remain CtrlSeq;
// fences and underline are the recognized commands valid in math expressions.
const mathCapableTokens = new Set(["CtrlSeq", "LeftCtrlSeq", "RightCtrlSeq", "UnderlineCtrlSeq"]);
const nonMathCommands = new Set([
  "color", "pagecolor", "normalcolor", "textnormal", "normalfont", "fontsize", "selectfont",
  "mbox", "makebox", "fbox", "framebox", "raisebox", "hspace", "vspace",
  "tag", "notag", "nonumber", "shortintertext", "label", "hypertarget",
  "phantomsection", "texorpdfstring"
]);
// Font-size declarations change layout, not the mathematical expression.
// TeX command spelling is case-sensitive: large/Large/LARGE are distinct.
const fontSizeCommands = new Set([
  "tiny", "scriptsize", "footnotesize", "small", "normalsize",
  "large", "Large", "LARGE", "huge", "Huge"
]);

function isMathCommand(node: SyntaxNode, state: EditorState): boolean {
  if (!mathCapableTokens.has(node.name)) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    // Commands in \text{...} retain ordinary prose-command colors.
    if (parent.name === "TextArgument") return false;
    if (parent.name === "Math") {
      if (node.name !== "CtrlSeq") return true;
      // Read only the command token, never its argument or the source prefix.
      // Preserve custom math macros without maintaining a huge math whitelist.
      if (node.to - node.from > 128) return false;
      const command = state.sliceDoc(node.from + 1, node.to);
      return !nonMathCommands.has(command) && !fontSizeCommands.has(command)
        && !classifyLatexReferenceCommand(command);
    }
  }
  return false;
}

function environmentPair(state: EditorState, tree: Tree): Array<{ from: number; to: number }> {
  const selection = state.selection.main;
  if (!selection.empty) return [];
  let marker: SyntaxNode | null = null;
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(selection.head, side); node; node = node.parent) {
      if (node.name === "BeginEnv" || node.name === "EndEnv") {
        marker = node;
        break;
      }
    }
    if (marker) break;
  }
  const environment = marker?.parent;
  if (!environment?.type.is("$Environment")) return [];
  const begin = environment.getChild("BeginEnv");
  const end = environment.getChild("EndEnv");
  const nameOf = (node: SyntaxNode | null) => {
    const group = node?.getChild("EnvNameGroup");
    const close = group?.lastChild;
    if (!close || close.name !== "CloseBrace" || close.from === close.to) return null;
    for (let name = group?.firstChild; name; name = name.nextSibling) {
      if (/EnvName$/.test(name.name) && name.to > name.from && name.to - name.from <= 256) {
        return { name: state.sliceDoc(name.from, name.to), to: group!.to };
      }
    }
    return null;
  };
  const opening = nameOf(begin);
  const closing = nameOf(end);
  const active = marker?.name === "BeginEnv" ? opening : closing;
  if (!active || selection.head > active.to) return [];
  // Only accent real, matching pairs. An inferred parser-recovery end must
  // not look like a valid pair, nor should options after \begin be tinted.
  return begin && end && opening && closing && opening.name === closing.name
    ? [{ from: begin.from, to: opening.to }, { from: end.from, to: closing.to }]
    : [];
}

function sameRanges(
  left: readonly { from: number; to: number }[],
  right: readonly { from: number; to: number }[]
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index].from !== right[index].from || left[index].to !== right[index].to) return false;
  }
  return true;
}

function collectViewportSemanticMarks(
  state: EditorState,
  visibleRanges: readonly { from: number; to: number }[],
  tree: Tree,
  marks: Range<Decoration>[]
): void {
  for (const visible of visibleRanges) {
    tree.iterate({ from: visible.from, to: visible.to, enter(ref) {
      if (ref.from === ref.to) return;
      const node = ref.node;
      const from = Math.max(ref.from, visible.from);
      const to = Math.min(ref.to, visible.to);
      if (from >= to) return;
      if (commandToken.test(ref.name) && isMathCommand(node, state)) {
        marks.push(Decoration.mark({ class: "cm-tl-math-command" }).range(from, to));
      }
      if (ref.name === "Comment") {
        // Read only the visible portion, with word boundaries preserved at its
        // edges. A long commented-out paragraph must not copy the entire line.
        const start = Math.max(ref.from, from - 1);
        const end = Math.min(ref.to, to + 1);
        const text = state.sliceDoc(start, end);
        for (const match of text.matchAll(/\b(?:TODO|FIXME)\b/g)) {
          const wordFrom = start + match.index;
          const wordTo = wordFrom + match[0].length;
          if (wordFrom >= from && wordTo <= to) {
            marks.push(Decoration.mark({ class: "cm-tl-comment-task" }).range(wordFrom, wordTo));
          }
        }
        return false;
      }
    } });
  }
}

function environmentMatchDecorations(
  pair: readonly { from: number; to: number }[],
  visibleRanges: readonly { from: number; to: number }[]
): DecorationSet {
  if (pair.length === 0) return Decoration.none;
  const marks: Range<Decoration>[] = [];
  for (const visible of visibleRanges) {
    for (const marker of pair) {
      const from = Math.max(marker.from, visible.from);
      const to = Math.min(marker.to, visible.to);
      if (from < to) marks.push(Decoration.mark({ class: "cm-tl-environment-match" }).range(from, to));
    }
  }
  return marks.length ? Decoration.set(marks, true) : Decoration.none;
}

/** Visible tree ranges only; no independent TeX regex parser or forced parsing. */
export function latexSemanticDecorations(
  state: EditorState,
  visibleRanges: readonly { from: number; to: number }[],
  tree: Tree = syntaxTree(state)
): DecorationSet {
  const marks: Range<Decoration>[] = [];
  const pair = environmentPair(state, tree);
  for (const visible of visibleRanges) {
    for (const marker of pair) {
      const from = Math.max(marker.from, visible.from);
      const to = Math.min(marker.to, visible.to);
      if (from < to) marks.push(Decoration.mark({ class: "cm-tl-environment-match" }).range(from, to));
    }
  }
  collectViewportSemanticMarks(state, visibleRanges, tree, marks);
  return Decoration.set(marks, true);
}

const viewportSemanticHighlighting = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    const marks: Range<Decoration>[] = [];
    collectViewportSemanticMarks(view.state, view.visibleRanges, syntaxTree(view.state), marks);
    this.decorations = marks.length ? Decoration.set(marks, true) : Decoration.none;
  }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      const marks: Range<Decoration>[] = [];
      collectViewportSemanticMarks(update.state, update.view.visibleRanges, syntaxTree(update.state), marks);
      this.decorations = marks.length ? Decoration.set(marks, true) : Decoration.none;
    }
  }
}, { decorations: (plugin) => plugin.decorations });

const environmentMatchHighlighting = ViewPlugin.fromClass(class {
  private pair: Array<{ from: number; to: number }>;
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.pair = environmentPair(view.state, syntaxTree(view.state));
    this.decorations = environmentMatchDecorations(this.pair, view.visibleRanges);
  }
  update(update: ViewUpdate) {
    const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
    if (!update.docChanged && !update.selectionSet && !update.viewportChanged && !treeChanged) return;
    const nextPair = environmentPair(update.state, syntaxTree(update.state));
    if (!update.docChanged && !update.viewportChanged && sameRanges(this.pair, nextPair)) return;
    this.pair = nextPair;
    this.decorations = environmentMatchDecorations(this.pair, update.view.visibleRanges);
  }
}, { decorations: (plugin) => plugin.decorations });

export const latexSemanticHighlighting: Extension = [
  viewportSemanticHighlighting,
  environmentMatchHighlighting
];
