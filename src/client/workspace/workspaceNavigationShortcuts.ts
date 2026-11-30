import { isApplePlatform } from "../shortcuts";
import type { QuickOpenMode } from "../QuickOpenDialog";

export function listenForWorkspaceNavigation(open: (mode: QuickOpenMode) => void): () => void {
  const handler = (event: KeyboardEvent) => {
    if (event.altKey || event.shiftKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    const target = event.target instanceof Element ? event.target : null;
    if ((event.ctrlKey || event.metaKey) && key === "p") {
      // Check the installed editor extension, not the saved Vim preference.
      // Physical Ctrl+P belongs to Vim; macOS Cmd+P still opens files.
      if (event.ctrlKey && !event.metaKey && target?.closest(".cm-content[data-texlite-vim]")) return;
      event.preventDefault();
      open("files");
      return;
    }
    const commandMod = isApplePlatform() ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey || event.metaKey);
    if (commandMod && key === "k" && !(event.ctrlKey && target?.closest(".agent-xterm"))) {
      event.preventDefault();
      open("commands");
    }
  };
  window.addEventListener("keydown", handler, true);
  return () => window.removeEventListener("keydown", handler, true);
}
