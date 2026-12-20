import { StateEffect } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { projectDictionaryKey } from "../shared/writingChecks";
import { buildSpellIndex, type SpellIndexRequest } from "./browserSpellIndex";
import { BACKGROUND_SCAN_LENGTH, EditorScanWorker } from "./editorScanWorker";

const ignore = Decoration.mark({ attributes: { spellcheck: "false" } });
const refreshIgnores = StateEffect.define<Uint32Array>();
const checkDelayMs = 180;
export const MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH = 500_000;

function visibleIgnores(view: EditorView, pairs: Uint32Array): DecorationSet {
  const ranges = [];
  for (const { from, to } of view.visibleRanges) {
    let lo = 0, hi = pairs.length / 2;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[mid * 2 + 1] <= from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo * 2; i < pairs.length && pairs[i] < to; i += 2) {
      const start = Math.max(from, pairs[i]), end = Math.min(to, pairs[i + 1]);
      if (start < end) ranges.push(ignore.range(start, end));
    }
  }
  return Decoration.set(ranges);
}

export function browserSpellCheckIgnores(latex: boolean, words: readonly string[]) {
  const dictionary = new Set(words.map(projectDictionaryKey).filter(Boolean));
  if (!latex && dictionary.size === 0) return [];
  return ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    private index?: Uint32Array;
    private timer?: ReturnType<typeof setTimeout>;
    private readonly worker = new EditorScanWorker<SpellIndexRequest, Uint32Array>(
      () => new Worker(new URL("./browserSpellWorker.ts", import.meta.url), { type: "module" })
    );

    constructor(view: EditorView) {
      const { doc } = view.state;
      if (doc.length > MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH) return;
      if (doc.length >= BACKGROUND_SCAN_LENGTH) this.schedule(view, 0);
      else {
        this.index = buildSpellIndex({ source: doc.toString(), latex, dictionary });
        this.decorations = visibleIgnores(view, this.index);
      }
    }

    update(update: ViewUpdate) {
      if (update.docChanged) {
        this.index = undefined;
        clearTimeout(this.timer);
        this.worker.cancel();
        if (update.state.doc.length > MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH) {
          this.decorations = Decoration.none;
          return;
        }
        // Only the previous viewport's marks survive until the next scan.
        this.decorations = this.decorations.map(update.changes);
        this.schedule(update.view);
        return;
      }
      for (const transaction of update.transactions) {
        for (const effect of transaction.effects) {
          if (effect.is(refreshIgnores)) {
            this.index = effect.value;
            this.decorations = visibleIgnores(update.view, this.index);
            return;
          }
        }
      }
      if (update.viewportChanged && this.index) this.decorations = visibleIgnores(update.view, this.index);
    }

    private schedule(view: EditorView, delay = checkDelayMs) {
      this.timer = setTimeout(() => {
        if (view.composing) { this.schedule(view); return; }
        const { doc } = view.state;
        const input = { source: doc.toString(), latex, dictionary };
        const publish = (pairs: Uint32Array) => {
          if (view.state.doc === doc) view.dispatch({ effects: refreshIgnores.of(pairs) });
        };
        if (doc.length < BACKGROUND_SCAN_LENGTH) publish(buildSpellIndex(input));
        else this.worker.run(input, () => buildSpellIndex(input), publish);
      }, delay);
    }

    destroy() {
      clearTimeout(this.timer);
      this.worker.destroy();
    }
  }, { decorations: plugin => plugin.decorations });
}
