import { isApplePlatform } from "../shortcuts";
import type { QuickOpenMode } from "../QuickOpenDialog";

export function listenForWorkspaceNavigation(open: (mode: QuickOpenMode) => void): () => void {
  const handler = (event: KeyboardEvent) => {
    if (event.altKey || event.shiftKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    const target = event.target instanceof Element ? event.target : null;
    const apple = isApplePlatform();
    const fileMod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    // On Apple platforms Cmd+P opens files; physical Ctrl+P remains available
    // to Vim. Elsewhere Ctrl+P is a workspace shortcut regardless of focus.
    if (fileMod && key === "p") {
      event.preventDefault();
      open("files");
      return;
    }
    const commandMod = apple ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey || event.metaKey);
    if (commandMod && key === "k" && !(event.ctrlKey && target?.closest(".agent-xterm"))) {
      event.preventDefault();
      open("commands");
    }
  };
  window.addEventListener("keydown", handler, true);
  return () => window.removeEventListener("keydown", handler, true);
}
