import * as Y from "yjs";
import { describe, expect, it, vi } from "vitest";
import { captureFormattingSelection, matchesFormattingTarget, resolveFormattingSelectionEdits, resumeFormatting } from "../src/client/workspace/formattingTarget";
import { deferred } from "./helpers/deferred";

describe("workspace formatter target", () => {
  it("applies edits to the original selection when a peer inserts an identical copy at its old start", () => {
    const local = new Y.Doc(), peer = new Y.Doc();
    try {
      const text = local.getText("a.tex");
      text.insert(0, "prefix\nsection  text\n");
      const selectedText = "section  text";
      const selection = { startOffset: 7, endOffset: 7 + selectedText.length, selectedText };
      const captured = captureFormattingSelection(text, selection)!;
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(local));
      peer.getText("a.tex").insert(selection.startOffset, selectedText + "\n");
      Y.applyUpdate(local, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(local)));

      expect(text.toString().slice(selection.startOffset, selection.endOffset)).toBe(selectedText);
      expect(resolveFormattingSelectionEdits(text, captured, [], "prefix\n")).toBeNull();
      const edits = resolveFormattingSelectionEdits(text, captured, [{ from: 0, to: selectedText.length, replacement: "section text" }])!;
      expect(edits).toEqual([{ from: 21, to: 34, replacement: "section text" }]);
      for (const edit of edits) { text.delete(edit.from, edit.to - edit.from); text.insert(edit.from, edit.replacement); }
      expect(text.toString()).toBe("prefix\nsection  text\nsection text\n");
    } finally { local.destroy(); peer.destroy(); }
  });

  it("rejects retry for a different file or even an identically worded selection elsewhere", () => {
    const doc = new Y.Doc();
    try {
      const text = doc.getText("a.tex");
      text.insert(0, "same\nsame");
      const range = { startOffset: 0, endOffset: 4, selectedText: "same" };
      const file = { path: "a.tex", text };
      const selection = captureFormattingSelection(text, range)!;
      expect(matchesFormattingTarget(file, "b.tex", range)).toBe(false);
      expect(matchesFormattingTarget({ ...file, selection }, "a.tex", { ...range, startOffset: 5, endOffset: 9 })).toBe(false);
      expect(matchesFormattingTarget({ ...file, selection }, "a.tex", range)).toBe(true);
      text.insert(2, "changed");
      expect(resolveFormattingSelectionEdits(text, selection, [])).toBeNull();
    } finally { doc.destroy(); }
  });

  it("waits for settings persistence and never runs the formatter when the save is rejected", async () => {
    const retry = vi.fn();
    const conflict = new Error("PROJECT_SETTINGS_CONFLICT");
    await expect(resumeFormatting(() => true, retry, async () => { throw conflict; })).rejects.toBe(conflict);
    expect(retry).not.toHaveBeenCalled();

    const saved = deferred<string>();
    const pending = resumeFormatting(() => true, retry, () => saved.promise);
    expect(retry).not.toHaveBeenCalled();
    saved.resolve("wrap = true");
    await pending;
    expect(retry).toHaveBeenCalledExactlyOnceWith("wrap = true");
  });

  it("does not run after the original target disappears during the reset request", async () => {
    const retry = vi.fn(), saved = deferred<string>();
    let current = true;
    const pending = resumeFormatting(() => current, retry, () => saved.promise);
    current = false;
    saved.resolve("");
    await pending;
    expect(retry).not.toHaveBeenCalled();
  });
});
