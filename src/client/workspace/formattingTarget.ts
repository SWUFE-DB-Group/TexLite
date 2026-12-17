import * as Y from "yjs";
import type { SourceSelection } from "./useProjectComments";

export interface FormattingSelection {
  start: Y.RelativePosition;
  end: Y.RelativePosition;
  selectedText: string;
}

export interface FormattingTarget {
  path: string;
  text: Y.Text;
  selection?: FormattingSelection;
}

export function captureFormattingSelection(text: Y.Text, { startOffset, endOffset, selectedText }: SourceSelection): FormattingSelection | null {
  if (!text.doc || startOffset < 0 || endOffset > text.length || startOffset >= endOffset
    || text.toString().slice(startOffset, endOffset) !== selectedText) return null;
  return {
    start: Y.createRelativePositionFromTypeIndex(text, startOffset, 0),
    end: Y.createRelativePositionFromTypeIndex(text, endOffset, -1),
    selectedText
  };
}

export function resolveFormattingSelection(text: Y.Text, selection: FormattingSelection): SourceSelection | null {
  if (!text.doc) return null;
  const start = Y.createAbsolutePositionFromRelativePosition(selection.start, text.doc);
  const end = Y.createAbsolutePositionFromRelativePosition(selection.end, text.doc);
  if (start?.type !== text || end?.type !== text || start.index >= end.index
    || text.toString().slice(start.index, end.index) !== selection.selectedText) return null;
  return { startOffset: start.index, endOffset: end.index, selectedText: selection.selectedText };
}

export function matchesFormattingTarget(target: FormattingTarget, path: string, selection: SourceSelection): boolean {
  if (target.path !== path) return false;
  if (!target.selection) return true;
  const resolved = resolveFormattingSelection(target.text, target.selection);
  return !!resolved && resolved.startOffset === selection.startOffset && resolved.endOffset === selection.endOffset
    && resolved.selectedText === selection.selectedText;
}

export function resolveFormattingSelectionEdits(text: Y.Text, selection: FormattingSelection, edits: readonly { from: number; to: number; replacement: string }[], paragraphPrefix?: string) {
  const resolved = resolveFormattingSelection(text, selection);
  if (!resolved) return null;
  // Earlier edits can move prose into a literal or math environment.
  if (paragraphPrefix !== undefined && (resolved.startOffset !== paragraphPrefix.length
    || !text.toString().startsWith(paragraphPrefix))) return null;
  return edits.map(({ from, to, replacement }) => ({ from: resolved.startOffset + from, to: resolved.startOffset + to, replacement }));
}

/** Keep the destructive part of retry behind both the settings save and a fresh target check. */
export async function resumeFormatting(
  isCurrent: () => boolean,
  retry: (config?: string) => void,
  saveReset?: () => Promise<string>
): Promise<void> {
  if (!isCurrent()) return;
  const config = saveReset ? await saveReset() : undefined;
  if (isCurrent()) retry(config);
}
