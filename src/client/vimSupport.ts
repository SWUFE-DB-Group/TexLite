import { redoDepth, undoDepth } from "@codemirror/commands";
import { Facet, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";

interface VimHistoryCommands {
  undo: () => boolean;
  redo: () => boolean;
}

const vimHistoryCommands = Facet.define<VimHistoryCommands, VimHistoryCommands | undefined>({
  combine: (values) => values.at(-1)
});

// Module initialization runs once. Each editor supplies its own history
// commands through a facet, never through mutable global user/project state.
for (const command of ["undo", "redo"] as const) {
  Vim.defineAction(command === "undo" ? "texliteUndo" : "texliteRedo", (cm, { repeat }) => {
    const view = cm.cm6;
    if (view.state.readOnly) return;
    const custom = view.state.facet(vimHistoryCommands);
    const depth = command === "undo" ? undoDepth : redoDepth;
    for (let step = 0; step < Math.max(1, repeat); step++) {
      if (custom) {
        // Do not fall back to another stack if collaborative history is empty.
        if (!custom[command]()) break;
      } else {
        if (!depth(view.state)) break;
        // Keep the Vim adapter's cursor placement on ordinary undo/redo.
        cm.execCommand(command);
      }
    }
  });
}
Vim.mapCommand("u", "action", "texliteUndo", {}, { context: "normal" });
Vim.mapCommand("<C-r>", "action", "texliteRedo", {}, { context: "normal" });

export function createVimExtension(historyCommands?: VimHistoryCommands): Extension {
  return [
    historyCommands ? vimHistoryCommands.of(historyCommands) : [],
    vim(),
    EditorView.contentAttributes.of({ "data-texlite-vim": "true" })
  ];
}

export function watchVimStatus(editor: EditorView, onChange: (mode: string) => void): () => void {
  const cm = getCM(editor);
  if (!cm) throw new Error("Vim extension did not initialize");
  const update = () => {
    const mode = cm.state.vim?.mode ?? (cm.state.vim?.insertMode ? "insert" : "normal");
    onChange(mode.toUpperCase());
  };
  update();
  cm.on("vim-mode-change", update);
  return () => cm.off("vim-mode-change", update);
}
