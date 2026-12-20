// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { yCollabBinding } from "../src/client/yCollabBinding";

vi.mock("yjs", async (original) => {
  const lib = await original<typeof import("yjs")>();
  return { ...lib, createRelativePositionFromTypeIndex: vi.fn(lib.createRelativePositionFromTypeIndex) };
});

it("captures each selection endpoint once for local, remote and programmatic edits", () => {
  const doc = new Y.Doc();
  const text = doc.getText("source:main.tex");
  text.insert(0, "abc");
  const undoManager = new Y.UndoManager(text);
  // Exclude awareness, which independently publishes cursor positions.
  const view = new EditorView({ doc: text.toString(), extensions: [yCollabBinding(text, null, { undoManager })] });
  const position = vi.mocked(Y.createRelativePositionFromTypeIndex);
  try {
    position.mockClear();
    view.dispatch({ changes: { from: 0, insert: "x" }, selection: { anchor: 1 } });
    expect(position).toHaveBeenCalledTimes(1);
    position.mockClear();
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    expect(position).toHaveBeenCalledTimes(2);
    position.mockClear();
    doc.transact(() => text.insert(0, "remote"), "remote");
    expect(position).toHaveBeenCalledTimes(2);
    position.mockClear();
    doc.transact(() => text.insert(0, "prefix"));
    expect(position).toHaveBeenCalledTimes(2);
  } finally {
    view.destroy();
    undoManager.destroy();
    doc.destroy();
  }
});
