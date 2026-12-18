import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { hoverTooltip, type Tooltip } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { findLatexMathRangeAt, isLatexMathEnvironment, type LatexMathRange } from "./latexMath";

const MAX_MATH_HOVER_SOURCE_LENGTH = 32 * 1024;
const MAX_MATH_HOVER_NODE_LENGTH = 64 * 1024;
const MATH_HOVER_PARSE_BUDGET_MS = 5;
const mathContainerNodes = new Set([
  "DollarMath", "ParenMath", "BracketMath", "EquationEnvironment", "EquationArrayEnvironment"
]);

function isMathContainerNode(node: SyntaxNode, state: EditorState): boolean {
  if (mathContainerNodes.has(node.name)) return true;
  if (node.name !== "Environment") return false;
  const begin = node.getChild("BeginEnv");
  const group = begin?.getChild("EnvNameGroup");
  if (!group) return false;
  for (let child = group.firstChild; child; child = child.nextSibling) {
    if (/EnvName$/.test(child.name) && child.to > child.from && child.to - child.from <= 64) {
      return isLatexMathEnvironment(state.sliceDoc(child.from, child.to));
    }
  }
  return false;
}

function outermostMathNodeAt(state: EditorState, tree: Tree, position: number, side: -1 | 1): SyntaxNode | null {
  const findFrom = (probeSide: -1 | 1): SyntaxNode | null => {
    let outermost: SyntaxNode | null = null;
    for (let node: SyntaxNode | null = tree.resolveInner(position, probeSide); node; node = node.parent) {
      if (isMathContainerNode(node, state)) outermost = node;
    }
    return outermost;
  };
  const direct = findFrom(side);
  if (direct) return direct;
  if (side < 0) {
    const right = findFrom(1);
    if (right && right.from === position) return right;
  }
  return null;
}

/**
 * Resolve the math range beneath `position` without flattening the whole
 * document when the Lezer LaTeX syntax tree is available.
 */
export function findLatexMathRangeInState(
  state: EditorState,
  position: number,
  side: -1 | 1 = 1
): LatexMathRange | null {
  const activeLanguage = state.facet(language);
  if (activeLanguage?.name !== "latex") {
    return findLatexMathRangeAt(state.doc.toString(), position, side);
  }
  const tree = ensureSyntaxTree(state, position, MATH_HOVER_PARSE_BUDGET_MS) ?? syntaxTree(state);
  if (tree.length < position) return null;
  const node = outermostMathNodeAt(state, tree, position, side);
  if (!node || node.to - node.from > MAX_MATH_HOVER_NODE_LENGTH) return null;
  const slice = state.sliceDoc(node.from, node.to);
  const local = findLatexMathRangeAt(slice, position - node.from, side);
  if (!local) return null;
  return {
    from: node.from + local.from,
    to: node.from + local.to,
    source: local.source,
    displayMode: local.displayMode
  };
}

interface MathHoverLabels {
  loading: string;
  unavailable: string;
  preview: string;
}

type Katex = typeof import("katex").default;

let katexPromise: Promise<Katex> | null = null;

function loadKatex(): Promise<Katex> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css")
    ]).then(([module]) => module.default).catch((error: unknown) => {
      katexPromise = null;
      throw error;
    });
  }
  return katexPromise;
}

function mathTooltip(source: string, from: number, to: number, displayMode: boolean, labels: MathHoverLabels): Tooltip {
  let disposed = false;
  return {
    pos: from,
    end: to,
    above: true,
    arrow: true,
    create() {
      const dom = document.createElement("div");
      dom.className = `texlite-math-hover${displayMode ? " display" : " inline"}`;
      dom.setAttribute("role", "status");
      dom.setAttribute("aria-label", labels.preview);
      dom.textContent = labels.loading;
      void loadKatex().then((katex) => {
        if (disposed) return;
        dom.replaceChildren();
        try {
          katex.render(source, dom, {
            displayMode,
            throwOnError: true,
            strict: "ignore",
            trust: false
          });
        } catch {
          dom.textContent = labels.unavailable;
          dom.classList.add("texlite-math-hover-error");
        }
      }).catch(() => {
        if (disposed) return;
        dom.textContent = labels.unavailable;
        dom.classList.add("texlite-math-hover-error");
      });
      return { dom, destroy() { disposed = true; } };
    }
  };
}

/** Create an opt-in CodeMirror hover renderer for common LaTeX math forms. */
export function latexMathHover(labels: MathHoverLabels): Extension {
  return hoverTooltip((view, position, side) => {
    const range = findLatexMathRangeInState(view.state, position, side);
    if (!range || !range.source.trim() || range.source.length > MAX_MATH_HOVER_SOURCE_LENGTH) return null;
    return mathTooltip(range.source, range.from, range.to, range.displayMode, labels);
  }, { hoverTime: 350, hideOnChange: true });
}
