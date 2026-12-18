import { StateEffect, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { ignoredLatexRanges } from "../shared/latexSpellMask";
import { projectDictionaryKey } from "../shared/writingChecks";

const ignore = Decoration.mark({ attributes: { spellcheck: "false" } });
const refreshIgnores = StateEffect.define<null>();
const checkDelayMs = 180;
export const MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH = 500_000;

function ignoreDecorations(doc: Text, latex: boolean, dictionary: ReadonlySet<string>): DecorationSet {
  // Keep browser spellcheck exclusions off the main thread for oversized files.
  if (doc.length > MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH) return Decoration.none;
  const source = doc.toString();
  // Use the original UTF-16 ranges, not Harper's space-masked scalar text.
  const ranges = latex ? ignoredLatexRanges(source).map(({ from, to }) => ignore.range(from, to)) : [];
  if (dictionary.size) {
    for (const match of source.matchAll(/[\p{L}\p{M}\p{N}_]+(?:['’\-][\p{L}\p{M}\p{N}_]+)*/gu)) {
      if (dictionary.has(projectDictionaryKey(match[0]))) {
        ranges.push(ignore.range(match.index, match.index + match[0].length));
      }
    }
  }
  return Decoration.set(ranges, true);
}

export function browserSpellCheckIgnores(latex: boolean, words: readonly string[]) {
  const dictionary = new Set(words.map(projectDictionaryKey).filter(Boolean));
  if (!latex && dictionary.size === 0) return [];
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(view: EditorView) {
      this.decorations = ignoreDecorations(view.state.doc, latex, dictionary);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) {
        if (update.state.doc.length > MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH) {
          clearTimeout(this.timer);
          this.timer = undefined;
          this.decorations = Decoration.none;
        } else {
          this.decorations = this.decorations.map(update.changes);
          this.schedule(update.view);
        }
      }
      if (update.transactions.some(transaction => transaction.effects.some(effect => effect.is(refreshIgnores)))) {
        this.decorations = ignoreDecorations(update.state.doc, latex, dictionary);
      }
    }

    private schedule(view: EditorView) {
      clearTimeout(this.timer);
      // Re-scan the entire document off the keystroke path: a math or
      // verbatim environment may begin well above the visible viewport.
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (view.composing) this.schedule(view);
        else view.dispatch({ effects: refreshIgnores.of(null) });
      }, checkDelayMs);
    }

    destroy() { clearTimeout(this.timer); }
  }, { decorations: plugin => plugin.decorations });
}
