/*
 * Internal BibTeX language support for TexLite.
 *
 * Derived from TeXlyre/codemirror-lang-bib under the MIT license. See the
 * adjacent LICENSE file. This narrow entry point deliberately leaves generic
 * CodeMirror keymaps, indentation, close-brackets, and autocomplete UI under
 * TexLite's single editor configuration.
 */

import { forceLinting, linter } from "@codemirror/lint";
import { bracketMatching, ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { StateEffect, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { parser } from "./parser";
import { bibtexLinter } from "./diagnostics";
import { createBibtexHoverTooltip } from "./hover";
import { defaultBibtexMessages, type BibtexMessages } from "./messages";

export const bibtexLanguage = parser;
export { bibtexHighlightStyle } from "./parser";

export const bibtexBracketMatching = bracketMatching({
  brackets: "()[]{}"
});

const BIBTEX_BACKGROUND_OPEN_DELAY_MS = 25;
const BIBTEX_BACKGROUND_EDIT_DELAY_MS = 300;
const BIBTEX_BACKGROUND_SLICE_DELAY_MS = 20;
const BIBTEX_BACKGROUND_SLICE_BUDGET_MS = 15;
const bibtexFullParseComplete = StateEffect.define<void>();

/**
 * CodeMirror's default background parser stops ~100KB ahead of the viewport
 * (`MaxParseAhead`), which can leave duplicate-key and syntax diagnostics
 * incomplete on large `.bib` files when the user stays near the top. Finish
 * parsing in short cancellable slices and re-run linting once complete.
 */
const bibtexFullParseForDiagnostics = ViewPlugin.fromClass(class {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.schedule(BIBTEX_BACKGROUND_OPEN_DELAY_MS);
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) {
      this.cancel();
      this.schedule(BIBTEX_BACKGROUND_EDIT_DELAY_MS);
    } else if (this.isTreeComplete()) {
      this.cancel();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.cancel();
  }

  private isTreeComplete(): boolean {
    const { state } = this.view;
    return state.doc.length === 0
      || (syntaxTreeAvailable(state, state.doc.length) && syntaxTree(state).length >= state.doc.length);
  }

  private cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    if (this.destroyed || this.timer !== null || this.isTreeComplete()) return;
    const targetDoc = this.view.state.doc;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.destroyed || this.view.state.doc !== targetDoc) return;
      const complete = ensureSyntaxTree(this.view.state, targetDoc.length, BIBTEX_BACKGROUND_SLICE_BUDGET_MS);
      if (this.destroyed || this.view.state.doc !== targetDoc) return;
      if (complete && complete.length >= targetDoc.length) {
        this.view.dispatch({ effects: bibtexFullParseComplete.of() });
        if (!this.destroyed && this.view.state.doc === targetDoc) forceLinting(this.view);
      } else {
        this.schedule(BIBTEX_BACKGROUND_SLICE_DELAY_MS);
      }
    }, delayMs);
  }
});

/**
 * BibTeX-specific extensions only. Shared CodeMirror concerns such as
 * autocomplete UI, close brackets, indentation and keymaps stay in
 * LatexEditor so every source language has one consistent editor shell.
 */
export function createBibtexEditorExtensions(messages: BibtexMessages = defaultBibtexMessages): Extension[] {
  return [
    bibtexBracketMatching,
    linter(bibtexLinter({ messages }), {
      needsRefresh(update) {
        if (update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(bibtexFullParseComplete)))) {
          return true;
        }
        return syntaxTree(update.startState) !== syntaxTree(update.state)
          && syntaxTree(update.startState).length < update.startState.doc.length;
      }
    }),
    bibtexFullParseForDiagnostics,
    createBibtexHoverTooltip(messages)
  ];
}

export { bibtexCompletionSource, entryTypes, fieldNames, snippets } from "./completion";
export { bibtexLinter, type BibtexLinterOptions } from "./diagnostics";
export {
  bibtexHoverInfoAt,
  createBibtexHoverTooltip,
  type BibtexHoverInfo,
  type BibtexEntryHoverInfo,
  type BibtexFieldHoverInfo
} from "./hover";
export { defaultBibtexMessages, type BibtexMessages } from "./messages";
export { localizedBibtexMessages } from "./localization";
export {
  fieldRequirements,
  ignoredFields,
  validEntryTypes,
  validFieldNames,
  type FieldAlternative,
  type FieldRequirement
} from "./schema";
export {
  collectDocumentValues,
  findTopLevelAndSeparators,
  splitAuthors,
  type DocumentValues
} from "./documentValues";
export { parser } from "./parser";
