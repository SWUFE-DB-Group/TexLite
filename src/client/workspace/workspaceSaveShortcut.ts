import { isLatexEditorFile } from "../textLanguages";

export type WorkspaceSaveShortcutMode = "compile" | "save" | "delegate";

export function workspaceSaveShortcutMode(activeFile: string, activeLatexmkrc: string | null | undefined, drawioOpen: boolean): WorkspaceSaveShortcutMode {
  if (drawioOpen) return "delegate";
  // TeX can also read arbitrary data files. Keep the shortcut predictable for
  // those files: saving never starts a build unless the type is a TeX input
  // or the project explicitly selected this file as its latexmk configuration.
  if (activeFile && (activeFile === activeLatexmkrc || isLatexEditorFile(activeFile)
    || /\.(?:latex|bib(?:tex)?|bst|bbx|cbx|lbx|dbx|fd|clo|ldf|bbl|ist|xdy)$/i.test(activeFile))) return "compile";
  return "save";
}
