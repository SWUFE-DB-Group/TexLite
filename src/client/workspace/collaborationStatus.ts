import type { CollaborationStatus } from "../collaboration";

/** Connection and permission states overlay save progress without mutating stored persistence state. */
export function collaborationSaveState(
  status: CollaborationStatus,
  saveState: string,
  hasPendingDraft: boolean,
  readOnly = false
): string {
  if (status === "connected") {
    if (readOnly && hasPendingDraft && saveState !== "editor.loading") return "editor.localDraft";
    return saveState;
  }
  if (status === "disconnected" && hasPendingDraft) return "editor.offlineDraft";
  return `editor.collaboration.${status}`;
}
