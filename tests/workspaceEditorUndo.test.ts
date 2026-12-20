// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { YRange } from "y-codemirror.next";
import { Y_COLLAB_SELECTION_META_KEY } from "../src/client/yCollabBinding";
import { defaultEditorPreferences } from "../src/client/editorPreferences";
import { WorkspaceEditorPanel, type WorkspaceEditorPanelProps } from "../src/client/workspace/WorkspaceEditorPanel";
import { FileFormatConfirmation, useFileFormatConfirmation } from "../src/client/workspace/FileFormatConfirmation";
import { createSourceCursorMemory } from "../src/client/workspace/sourceCursorMemory";
import { MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH } from "../src/client/browserSpellCheck";
import * as latexSpellMask from "../src/shared/latexSpellMask";
import * as sourceCommentDecorations from "../src/client/sourceCommentDecorations";
import { sourceHash } from "../src/client/sourceHash";
import type { Comment } from "../src/client/types";
import i18n from "../src/client/i18n";

vi.mock("react-resizable-panels", async (original) => ({
  ...await original<typeof import("react-resizable-panels")>(),
  Panel: ({ children }: { children: ReactNode }) => createElement("section", null, children)
}));

const initial = "Original source\n";
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let doc: Y.Doc;
let text: Y.Text;
let awareness: Awareness;
let manager: Y.UndoManager;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  doc = new Y.Doc();
  text = doc.getText("source:main.tex");
  text.insert(0, initial);
  awareness = new Awareness(doc);
  manager = new Y.UndoManager(text);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  manager.destroy();
  awareness.destroy();
  doc.destroy();
  vi.unstubAllGlobals();
});

const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor")!)!;
const noop = () => {};
function ConfirmingEditor({ panel, formatFile }: { panel: WorkspaceEditorPanelProps; formatFile: (path: string) => void }) {
  const availablePath = !panel.readOnly && panel.loadedFile === panel.activeFile ? panel.activeFile : null;
  const confirmation = useFileFormatConfirmation(panel.projectId, availablePath);
  return createElement(Fragment, null,
    createElement(WorkspaceEditorPanel, {
      ...panel,
      formatControls: panel.formatControls && { ...panel.formatControls, onFormatFile: () => confirmation.request(formatFile) }
    }),
    createElement(FileFormatConfirmation, confirmation.dialog));
}

const render = (readOnly: boolean, overrides: Partial<WorkspaceEditorPanelProps> = {}, formatFile?: (path: string) => void) => act(async () => {
  const props: WorkspaceEditorPanelProps = {
    project: { mainFile: "main.tex" } as WorkspaceEditorPanelProps["project"],
    projectId: "paper", activeFile: "main.tex", mainFile: "main.tex", loadedFile: "main.tex", openTabs: [], content: initial,
    readOnly, comments: [], focusComment: null, editorPreferences: defaultEditorPreferences,
    completionIndex: null, nativeSpellCheck: false, spellCheckIssues: [], spellCheckJump: null, sourceJump: null,
    collaborativeText: text, collaborationAwareness: awareness, undoManager: manager, editorNotice: "",
    activateTab: noop, closeTab: noop, handleTabKeyDown: noop, reorderTab: noop, updateEditorContent: noop,
    setSelection: noop, onAddComment: noop, onSelectionHistory: noop, onCommentClick: noop, onSpellCheckReplace: noop,
    onReferenceNavigate: noop, onCursor: noop, onSourceJumpHandled: noop, ...overrides
  };
  root.render(formatFile ? createElement(ConfirmingEditor, { panel: props, formatFile }) : createElement(WorkspaceEditorPanel, props));
});

const pressUndoKey = (redo = false) => act(async () => {
  const mac = /Mac/.test(navigator.platform);
  view().contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
    key: redo ? "Z" : "z", code: "KeyZ", keyCode: 90, ctrlKey: !mac, metaKey: mac, shiftKey: redo, bubbles: true, cancelable: true
  }));
});

describe("workspace formatting confirmation", () => {
  const controls = { busy: false, disabled: false, hasSelection: () => false, onFormatFile: noop, onFormatSelection: noop };
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const clickFormat = () => act(async () => host.querySelector<HTMLButtonElement>("button[data-texlite-tooltip-always]")!.click());
  const clickDialog = (label: string) => act(async () => {
    [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === label)!.click();
  });

  it("names the file and only formats it after the user confirms", async () => {
    const formatFile = vi.fn();
    const path = "chapters/章 & references.bib";
    await render(false, { activeFile: path, loadedFile: path, formatControls: controls }, formatFile);
    await act(async () => vi.dynamicImportSettled());
    await clickFormat();
    expect(dialog()?.querySelector("strong")?.textContent).toBe(path);
    expect(formatFile).not.toHaveBeenCalled();
    await clickDialog(i18n.t("common.cancel"));
    expect(dialog()).toBeNull();
    expect(formatFile).not.toHaveBeenCalled();
    await clickFormat();
    await clickDialog(i18n.t("editor.format"));
    expect(formatFile).toHaveBeenCalledExactlyOnceWith(path);
    expect(dialog()).toBeNull();
  });

  it("does not retarget a pending confirmation when the active file changes", async () => {
    const formatFile = vi.fn();
    await render(false, { formatControls: controls }, formatFile);
    await act(async () => vi.dynamicImportSettled());
    await clickFormat();
    expect(dialog()).not.toBeNull();
    await render(false, { activeFile: "other.tex", loadedFile: "other.tex", formatControls: controls }, formatFile);
    expect(dialog()).toBeNull();
    await render(false, { formatControls: controls }, formatFile);
    expect(dialog()).toBeNull();
    expect(formatFile).not.toHaveBeenCalled();
  });

  it.each([[0, 8, "Original"], [8, 9, " "]])("routes the live selection %i–%i to selection formatting, never to whole-file formatting", async (anchor, head, selected) => {
    const formatFile = vi.fn();
    const onFormatSelection = vi.fn();
    let current = { text: "", from: 0, to: 0 };
    await render(false, {
      setSelection: (text, from, to) => { current = { text, from, to }; },
      formatControls: { ...controls, hasSelection: () => current.from < current.to, onFormatSelection }
    }, formatFile);
    await act(async () => vi.dynamicImportSettled());
    await act(async () => {
      const button = host.querySelector<HTMLButtonElement>("button[data-texlite-tooltip-always]")!;
      expect(button.getAttribute("aria-label")).toBe(i18n.t("editor.formatFileHint"));
      view().dispatch({ selection: { anchor, head } });
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      button.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      expect(current).toEqual({ text: selected, from: anchor, to: head });
      button.click();
    });
    expect(onFormatSelection).toHaveBeenCalledOnce();
    expect(formatFile).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
});

describe("workspace writing diagnostics", () => {
  const spellcheckAt = (needle: string): string | null => {
    const editor = view();
    const position = editor.state.doc.toString().indexOf(needle);
    expect(position).toBeGreaterThanOrEqual(0);
    const { node } = editor.domAtPos(position + 1, 1);
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest("[spellcheck]")?.getAttribute("spellcheck") ?? null;
  };

  it("excludes LaTeX syntax and project words without disabling spellcheck in prose", async () => {
    const source = "😀 \\textbf{recieve} \\cite{paperkey} $varname$ Projectword ProjectwordTail\n"
      + "\\begin{equation}\nmathword\n\\end{equation}\nMore prose.";
    text.delete(0, text.length);
    text.insert(0, source);
    await render(false, { nativeSpellCheck: true, dictionaryWords: ["projectword"], content: source });
    await act(async () => vi.dynamicImportSettled());
    for (const ignored of ["textbf", "paperkey", "varname", "Projectword", "mathword"]) {
      expect(spellcheckAt(ignored)).toBe("false");
    }
    for (const prose of ["recieve", "ProjectwordTail", "prose"]) expect(spellcheckAt(prose)).toBe("true");
    expect(view().state.doc.toString()).toBe(source);

    await render(false, { nativeSpellCheck: true, dictionaryWords: [], content: source });
    expect(spellcheckAt("Projectword")).toBe("true");
    expect(spellcheckAt("paperkey")).toBe("false");
  });

  it("applies project words to plain text and refreshes exclusions after edits", async () => {
    const source = "Plain text \\textbf and DomainWord.";
    text.delete(0, text.length);
    text.insert(0, source);
    await render(false, { activeFile: "notes.txt", loadedFile: "notes.txt", nativeSpellCheck: true, dictionaryWords: ["domainword"], content: source });
    await act(async () => vi.dynamicImportSettled());
    expect(spellcheckAt("textbf")).toBe("true");
    expect(spellcheckAt("DomainWord")).toBe("false");
    vi.useFakeTimers();
    try {
      await act(async () => {
        view().dispatch({ changes: { from: view().state.doc.length, insert: "\nDOMAINWORD again." } });
        vi.advanceTimersByTime(250);
      });
      expect(spellcheckAt("DOMAINWORD")).toBe("false");
      expect(spellcheckAt("again")).toBe("true");
    } finally { vi.useRealTimers(); }
  });

  it("disables browser spellcheck for TikZ syntax, not node prose", async () => {
    const source = String.raw`\usetikzlibrary{arrows.meta}
\begin{tikzpicture}
\draw[stylekey] (firstpoint) -- node[above] {Recieve a message} (endpoint);
\end{tikzpicture}`;
    text.delete(0, text.length);
    text.insert(0, source);
    await render(false, { nativeSpellCheck: true, content: source });
    await act(async () => vi.dynamicImportSettled());
    for (const ignored of ["arrows.meta", "stylekey", "firstpoint", "above", "endpoint"]) {
      expect(spellcheckAt(ignored)).toBe("false");
    }
    expect(spellcheckAt("Recieve")).toBe("true");
    expect(view().state.doc.toString()).toBe(source);
  });

  it("keeps surrogate pairs intact in browser spellcheck marks and avoids duplicate mount scans", async () => {
    const source = "\\😀 \\textbf{Recieve} hello";
    text.delete(0, text.length);
    text.insert(0, source);
    const scanSpy = vi.spyOn(latexSpellMask, "ignoredLatexRanges");
    try {
      await render(false, { nativeSpellCheck: true, content: source });
      await act(async () => vi.dynamicImportSettled());
      expect(scanSpy).toHaveBeenCalledTimes(1);
      const ignoredSpans = [...view().contentDOM.querySelectorAll('[spellcheck="false"]')].map((el) => el.textContent);
      expect(ignoredSpans).toContain("\\😀");
      expect(spellcheckAt("Recieve")).toBe("true");
      expect(spellcheckAt("hello")).toBe("true");
    } finally {
      scanSpy.mockRestore();
    }
  });

  it("skips browser spellcheck exclusion scans above the document size limit", async () => {
    const oversized = "\\textbf{ok} " + "a".repeat(MAX_BROWSER_SPELLCHECK_IGNORE_LENGTH + 16);
    text.delete(0, text.length);
    text.insert(0, oversized);
    const scanSpy = vi.spyOn(latexSpellMask, "ignoredLatexRanges");
    try {
      await render(false, { nativeSpellCheck: true, content: oversized });
      await act(async () => vi.dynamicImportSettled());
      expect(scanSpy).not.toHaveBeenCalled();
      expect(view().contentDOM.querySelector('[spellcheck="false"]')).toBeNull();
    } finally {
      scanSpy.mockRestore();
    }
  });

  it("preserves existing marks and right-click suggestions when changing the editor language", async () => {
    const language = i18n.language;
    const issue = { from: 9, to: 15, word: "source", kind: "grammar" as const, message: "Use a clearer word.", suggestions: ["text"] };
    const onSpellCheckReplace = vi.fn();
    const options = { spellCheckIssues: [issue], onSpellCheckReplace };
    try {
      await act(async () => { await i18n.changeLanguage("en"); });
      await render(false, options);
      await act(async () => vi.dynamicImportSettled());
      const original = view();
      expect(original.contentDOM.querySelector("[data-spell-error]")?.textContent).toBe(issue.word);

      await act(async () => { await i18n.changeLanguage("zh"); });
      const rebuilt = view();
      expect(rebuilt).not.toBe(original);
      const mark = rebuilt.contentDOM.querySelector<HTMLElement>("[data-spell-error]")!;
      expect(mark?.textContent).toBe(issue.word);
      vi.spyOn(rebuilt, "posAtCoords").mockReturnValue(issue.from);
      const click = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      await act(async () => { mark.dispatchEvent(click); });
      expect(click.defaultPrevented).toBe(true);
      const menu = document.querySelector(".spell-suggestions-menu")!;
      expect(menu.textContent).toContain(issue.message);
      await act(async () => menu.querySelector<HTMLButtonElement>("button")!.click());
      expect(onSpellCheckReplace).toHaveBeenCalledWith(issue, "text");
    } finally {
      await act(async () => { await i18n.changeLanguage(language); });
    }
  });

  it("jumps back to the same issue after the caret moves elsewhere", async () => {
    const range = { from: 9, to: 15 };
    await render(false, { spellCheckJump: { ...range, nonce: 1 } });
    await act(async () => vi.dynamicImportSettled());
    const editor = view();
    expect(editor.state.selection.main.head).toBe(range.from);
    await act(async () => editor.dispatch({ selection: { anchor: 2 } }));
    expect(editor.state.selection.main.head).toBe(2);
    await render(false, { spellCheckJump: { ...range, nonce: 2 } });
    expect(editor.state.selection.main.head).toBe(range.from);
  });
});

describe("workspace collaboration undo", () => {
  it("undoes and redoes local edits after the initial sync without undoing another author's changes", async () => {
    await render(true);
    await act(async () => vi.dynamicImportSettled());
    const current = view();
    expect(current.state.readOnly).toBe(true);
    await render(false);
    expect(view()).toBe(current);
    await act(async () => current.dispatch({ changes: { from: 0, insert: "Local " } }));
    await act(async () => doc.transact(() => text.insert(text.length, "Remote\n"), "remote"));
    await pressUndoKey();
    expect(text.toString()).toBe(initial + "Remote\n");
    expect(current.state.doc.toString()).toBe(text.toString());
    await pressUndoKey(true);
    expect(text.toString()).toBe("Local " + initial + "Remote\n");
  });

  it("preserves history across a disconnect but blocks keyboard and native undo while read-only", async () => {
    await render(false);
    const current = view();
    await act(async () => current.dispatch({ changes: { from: 0, insert: "Local " } }));
    await render(true);
    await pressUndoKey();
    await act(async () => current.contentDOM.dispatchEvent(new InputEvent("beforeinput", {
      inputType: "historyUndo", bubbles: true, cancelable: true
    })));
    expect(text.toString()).toBe("Local " + initial);
    await render(false);
    expect(view()).toBe(current);
    await pressUndoKey();
    expect(text.toString()).toBe(initial);
  });

  it("captures the next selection after typing and a remote insertion", async () => {
    await render(false);
    await act(async () => vi.dynamicImportSettled());
    const editor = view();
    await act(async () => editor.dispatch({ selection: { anchor: 9 } }));
    await act(async () => editor.dispatch({ changes: { from: 9, insert: "abc" }, selection: { anchor: 12 } }));
    manager.stopCapturing();
    await act(async () => doc.transact(() => text.insert(0, ">>"), "remote"));
    expect(editor.state.selection.main.head).toBe(14);
    await act(async () => editor.dispatch({ changes: { from: 14, insert: "!" }, selection: { anchor: 15 } }));
    await pressUndoKey();
    expect(editor.state.selection.main.head).toBe(14);
    await pressUndoKey();
    expect(text.toString()).toBe(">>" + initial);
    expect(editor.state.selection.main.head).toBe(11);
  });

  it("does not leak Y.UndoManager listeners across remounts or pin destroyed EditorView instances in stack metadata", async () => {
    const observerCount = (eventName: string) => {
      const observers = (doc as unknown as { _observers: Map<string, Set<unknown>> })._observers;
      return observers.get(eventName)?.size ?? 0;
    };
    const otherText = doc.getText("source:notes.txt");
    otherText.insert(0, "Secondary notes\n");
    const baselineAfterTx = observerCount("afterTransaction");
    const baselineBeforeTx = observerCount("beforeTransaction");
    const baselineTrackedOrigins = manager.trackedOrigins.size;

    // Mount read-only (no undoManager): must not allocate any hidden Y.UndoManager.
    await render(true, { undoManager: undefined });
    await act(async () => vi.dynamicImportSettled());
    expect(observerCount("afterTransaction")).toBe(baselineAfterTx);
    expect(observerCount("beforeTransaction")).toBe(baselineBeforeTx);

    // Mount writable editor, move caret, make an edit, then cycle tabs multiple times.
    await render(false);
    const firstView = view();
    await act(async () => firstView.dispatch({ selection: { anchor: 9 } }));
    await act(async () => firstView.dispatch({ changes: { from: 9, insert: "edited " }, selection: { anchor: 16 } }));
    manager.stopCapturing();
    expect(text.toString()).toBe("Original edited source\n");
    expect(manager.undoStack).toHaveLength(1);

    for (let cycle = 0; cycle < 4; cycle += 1) {
      await render(false, { activeFile: "notes.txt", loadedFile: "notes.txt", collaborativeText: otherText, undoManager: undefined });
      await render(false);
    }

    // After cycling mounts, Y.Doc must not accumulate leaked Y.UndoManager listeners,
    // and switching to a file without an undo manager must return counts to baseline.
    await render(false, { activeFile: "notes.txt", loadedFile: "notes.txt", collaborativeText: otherText, undoManager: undefined });
    expect(observerCount("afterTransaction")).toBe(baselineAfterTx);
    expect(observerCount("beforeTransaction")).toBe(baselineBeforeTx);
    expect(manager.trackedOrigins.size).toBe(baselineTrackedOrigins);

    // Every stackItem.meta entry must be keyed by the stateless symbol and hold
    // only a plain YRange (never a ViewPlugin, EditorView, or DOM node).
    for (const item of [...manager.undoStack, ...manager.redoStack]) {
      expect([...item.meta.keys()]).toEqual([Y_COLLAB_SELECTION_META_KEY]);
      const stored = item.meta.get(Y_COLLAB_SELECTION_META_KEY);
      expect(stored).toBeInstanceOf(YRange);
      expect(stored.yanchor).toBe(stored.yhead);
      expect(stored).not.toBe(firstView);
      expect(typeof (stored as Record<string, unknown>).view).toBe("undefined");
    }

    // Remounting main.tex must still undo/redo the earlier edit AND restore selection.
    await render(false);
    const remountedView = view();
    expect(remountedView).not.toBe(firstView);
    await pressUndoKey();
    expect(text.toString()).toBe(initial);
    expect(remountedView.state.selection.main.head).toBe(9);
    await pressUndoKey(true);
    expect(text.toString()).toBe("Original edited source\n");
    expect(remountedView.state.selection.main.head).toBe(0);

    // Null-origin programmatic edits (like applyTextEdits) must also undo cleanly
    // with pre-edit caret restoration and without feeding any leaked UndoManager.
    await act(async () => remountedView.dispatch({ selection: { anchor: 4 } }));
    await act(async () => doc.transact(() => text.insert(0, "% formatted\n")));
    expect(text.toString()).toBe("% formatted\nOriginal edited source\n");
    await pressUndoKey();
    expect(text.toString()).toBe("Original edited source\n");
    expect(remountedView.state.selection.main.head).toBe(4);

    // Unmounting releases all plugin listeners and tracked origins.
    await act(async () => root.render(null));
    expect(observerCount("afterTransaction")).toBe(baselineAfterTx);
    expect(observerCount("beforeTransaction")).toBe(baselineBeforeTx);
    expect(manager.trackedOrigins.size).toBe(baselineTrackedOrigins);
    const managerObservers = (manager as unknown as { _observers: Map<string, Set<unknown>> })._observers;
    expect(managerObservers.get("stack-item-added")?.size ?? 0).toBe(0);
    expect(managerObservers.get("stack-item-popped")?.size ?? 0).toBe(0);
    const awarenessObservers = (awareness as unknown as { _observers: Map<string, Set<unknown>> })._observers;
    expect(awarenessObservers.get("change")?.size ?? 0).toBe(0);
    expect((text as unknown as { _eH: { l: unknown[] } })._eH.l).toHaveLength(0);
  });
});

describe("workspace source navigation", () => {
  it("restores independent file carets after switching and waits for the target source", async () => {
    const memory = createSourceCursorMemory("caret-test", "switch");
    const other = doc.getText("source:notes.txt");
    const main = { cursorMemory: memory, activeFile: "main.tex", loadedFile: "main.tex", collaborativeText: text };
    const secondary = { cursorMemory: memory, activeFile: "notes.txt", loadedFile: "notes.txt", collaborativeText: other, undoManager: undefined };
    try {
      await render(false, main);
      await act(async () => vi.dynamicImportSettled());
      await act(async () => view().dispatch({ selection: { anchor: 8 } }));
      await render(false, { ...secondary, loadedFile: "" });
      await act(async () => other.insert(0, "Notes\nSecond line"));
      await render(false, secondary);
      await act(async () => view().dispatch({ selection: { anchor: 10 } }));

      await render(false, { ...main, loadedFile: "" });
      expect(view().state.selection.main.head).toBe(0);
      await render(false, main);
      expect(view().state.selection.main.head).toBe(8);
      await render(false, secondary);
      expect(view().state.selection.main.head).toBe(10);
    } finally { memory.flush(); }
  });

  it.each([false, true])("restores a reflowed viewport independently of the caret (explicit jump: %s)", async (jump) => {
    const memory = createSourceCursorMemory("caret-test", `viewport-${jump}`);
    const main = { cursorMemory: memory };
    try {
      await render(false, main);
      await act(async () => vi.dynamicImportSettled());
      await act(async () => view().dispatch({ selection: { anchor: 8 } }));
      const leaving = view();
      const { scrollDOM } = leaving;
      // Happy DOM has no layout; simulate the first visible wrapped row.
      Object.defineProperty(scrollDOM, "clientHeight", { value: 320 });
      vi.spyOn(leaving, "posAndSideAtCoords").mockReturnValue({ pos: 4, assoc: 1 });
      vi.spyOn(leaving, "coordsAtPos").mockReturnValue({ top: -6, bottom: 12, left: 0, right: 0 });
      scrollDOM.scrollTop = 480;
      scrollDOM.scrollLeft = 36;
      const capture = vi.spyOn(leaving, "requestMeasure");
      scrollDOM.dispatchEvent(new Event("scroll"));
      const save = capture.mock.lastCall?.[0];
      capture.mockRestore();
      if (!save?.write) throw new Error("The editor did not schedule viewport capture");
      save.write(save.read(leaving), leaving);
      expect(memory.get("main.tex")).toEqual({ line: 1, column: 9, viewport: {
        top: 480, left: 36, anchor: { line: 1, column: 5, side: 1, offset: -6 }
      } });

      await render(false, { ...main, activeFile: "notes.txt", loadedFile: "notes.txt", collaborativeText: undefined });
      await render(false, { ...main, loadedFile: "" });
      const returning = view();
      const measure = vi.spyOn(returning, "requestMeasure");
      const coords = vi.spyOn(returning, "coordsAtPos").mockReturnValue({ top: 280, bottom: 298, left: 0, right: 0 });
      await render(false, main);
      expect(returning.state.selection.main.head).toBe(8);
      const restore = measure.mock.calls.find(([request]) => request?.key === returning.scrollDOM)?.[0];
      measure.mockRestore();
      if (!restore?.write) throw new Error("The editor did not schedule viewport restoration");

      if (jump) await render(false, { ...main, sourceJump: { path: "main.tex", line: 1, column: 4, nonce: 1 } });
      // Run the scheduled restoration without invoking layout measurement.
      const { scrollTop, scrollLeft } = returning.scrollDOM;
      restore.write(restore.read(returning), returning);
      if (!jump) expect(coords).toHaveBeenLastCalledWith(4, 1);
      expect(returning.state.selection.main.head).toBe(jump ? 3 : 8);
      expect(returning.scrollDOM.scrollTop).toBe(jump ? scrollTop : 286);
      expect(returning.scrollDOM.scrollLeft).toBe(jump ? scrollLeft : 36);
    } finally { memory.flush(); }
  });

  it("preserves an active file's last caret when collaboration moves and clears its old text", async () => {
    const memory = createSourceCursorMemory("caret-test", "active-rename");
    await render(false, { cursorMemory: memory });
    await act(async () => vi.dynamicImportSettled());
    await act(async () => view().dispatch({ selection: { anchor: 8 } }));
    await act(async () => doc.transact(() => text.delete(0, text.length), "remote"));
    expect(view().state.selection.main.head).toBe(0);
    memory.move("main.tex", "paper.tex");
    await act(async () => root.render(null));
    expect(memory.get("paper.tex")).toEqual({ line: 1, column: 9 });
    expect(memory.get("main.tex")).toBeUndefined();
    memory.flush();
  });

  it("gives explicit jumps precedence over a remembered caret and clamps stale coordinates", async () => {
    const memory = createSourceCursorMemory("caret-test", "jumps");
    memory.track("main.tex").remember(200, 200);
    const onCursor = vi.fn();
    try {
      await render(false, { cursorMemory: memory, onCursor });
      await act(async () => vi.dynamicImportSettled());
      expect(view().state.selection.main.head).toBe(view().state.doc.length);
      expect(onCursor).toHaveBeenLastCalledWith(2, 1, view().state.doc.length);
      await act(async () => root.render(null));
      await render(false, { cursorMemory: memory, sourceJump: { path: "main.tex", line: 1, column: 4, nonce: 1 } });
      expect(view().state.selection.main.head).toBe(3);
      expect(memory.get("main.tex")).toEqual({ line: 1, column: 4 });
    } finally { memory.flush(); }
  });

  it("keeps saved carets isolated by user and project across remounts in the same browser session", () => {
    const memory = createSourceCursorMemory("caret-owner", "paper-a");
    const writer = memory.track("main.tex");
    const viewport = { top: 184, left: 26, anchor: { line: 12, column: 3, side: -1 as const, offset: -3 } };
    writer.remember(7, 3, viewport);
    writer.remember(8, 4);
    memory.flush();
    expect(createSourceCursorMemory("caret-owner", "paper-a").get("main.tex"))
      .toEqual({ line: 8, column: 4, viewport });
    expect(createSourceCursorMemory("caret-reader", "paper-a").get("main.tex")).toBeUndefined();
    expect(createSourceCursorMemory("caret-owner", "paper-b").get("main.tex")).toBeUndefined();
  });

  it.each([
    ["main.tex", "ctrlKey", "hypertarget", "hyperlink", "a,b"],
    ["main.tex", "metaKey", "hypertarget", "hyperlink", "a,b"],
    ["figure.tikz", "ctrlKey", "label", "ref", "fig:demo"],
    ["figure.tikz", "metaKey", "citation", "cite", "paper"]
  ] as const)("navigates from %s on %s-click (%s)", async (filePath, modifier, kind, command, referenceKey) => {
    const source = `\\${command}{${referenceKey}}${command === "hyperlink" ? "{Jump}" : ""}\n`;
    text.delete(0, text.length);
    text.insert(0, source);
    const onReferenceNavigate = vi.fn();
    await render(false, { activeFile: filePath, loadedFile: filePath, content: source, onReferenceNavigate });
    await act(async () => vi.dynamicImportSettled());
    const key = host.querySelector<HTMLElement>(`[data-latex-reference-kind="${kind}"]`)!;
    expect(key.textContent).toBe(referenceKey);
    if (kind === "hypertarget") expect(key.title).toBe(i18n.t("editor.hypertargetJumpHint", { key: referenceKey }));
    const click = new MouseEvent("mousedown", { button: 0, [modifier]: true, bubbles: true, cancelable: true });
    await act(async () => { key.dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(true);
    expect(onReferenceNavigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind, command, key: referenceKey
    }));
  });

  it("waits for the requested file and selects only the clicked occurrence on a line", async () => {
    const content = "Setup\nkey key suffix";
    text.delete(0, text.length);
    text.insert(0, content);
    const onSourceJumpHandled = vi.fn();
    const sourceJump = { path: "main.tex", line: 2, column: 5, matchText: "key", nonce: 1 };
    await render(false, { sourceJump, onSourceJumpHandled, loadedFile: "" });
    await act(async () => vi.dynamicImportSettled());
    expect(view().state.selection.main.empty).toBe(true);
    expect(onSourceJumpHandled).not.toHaveBeenCalled();
    await render(false, { sourceJump, onSourceJumpHandled });
    expect(view().state.selection.main).toMatchObject({ from: 10, to: 13 });
    expect(onSourceJumpHandled).toHaveBeenCalledExactlyOnceWith(1);
    await act(async () => {
      view().dispatch(view().state.replaceSelection("new"));
    });
    expect(text.toString()).toBe("Setup\nkey new suffix");
  });

  it("positions the caret without selecting a line for coordinates or a stale search result", async () => {
    await render(false, { sourceJump: { path: "main.tex", line: 1, column: 4, nonce: 1 } });
    await act(async () => vi.dynamicImportSettled());
    expect(view().state.selection.main).toMatchObject({ from: 3, to: 3 });
    await render(false, { sourceJump: { path: "main.tex", line: 1, column: 10, matchText: "obsolete", nonce: 2 } });
    expect(view().state.selection.main).toMatchObject({ from: 9, to: 9 });
  });

  it("skips stale spellcheck issues when liveDocumentRevisionRef is ahead, and restores them when revision catches up", async () => {
    const issue = { from: 9, to: 15, word: "source", kind: "grammar" as const, message: "Use a clearer word.", suggestions: ["text"] };
    const issues = [issue];
    const liveDocumentRevisionRef = { current: 1 };
    await render(false, { spellCheckIssues: issues, spellCheckRevision: 1, liveDocumentRevisionRef });
    await act(async () => vi.dynamicImportSettled());
    expect(view().contentDOM.querySelector("[data-spell-error]")?.textContent).toBe("source");

    liveDocumentRevisionRef.current = 2;
    await act(async () => {
      view().dispatch({ changes: { from: 0, insert: "X" } });
    });
    expect(view().contentDOM.querySelector("[data-spell-error]")).toBeNull();

    // Even if a fresh issues array or jump arrives for revision 1 while live text is at revision 2, do not paint stale offsets or move the caret.
    await act(async () => view().dispatch({ selection: { anchor: 1 } }));
    await render(false, {
      spellCheckIssues: [{ ...issue }],
      spellCheckRevision: 1,
      liveDocumentRevisionRef,
      spellCheckJump: { from: issue.from, to: issue.to, nonce: 1 }
    });
    expect(view().contentDOM.querySelector("[data-spell-error]")).toBeNull();
    expect(view().contentDOM.querySelector(".cm-spell-error-active")).toBeNull();
    expect(view().state.selection.main.head).toBe(1);

    // Undo back to original text and let revision catch up to 3 -> marks restore cleanly and a current jump works.
    liveDocumentRevisionRef.current = 3;
    await act(async () => {
      view().dispatch({ changes: { from: 0, to: 1, insert: "" } });
    });
    await render(false, {
      spellCheckIssues: issues,
      spellCheckRevision: 3,
      liveDocumentRevisionRef,
      spellCheckJump: { from: issue.from, to: issue.to, nonce: 2 }
    });
    expect(view().contentDOM.querySelector("[data-spell-error]")?.textContent).toBe("source");
    expect(view().contentDOM.querySelector(".cm-spell-error-active")?.textContent).toBe("source");
    expect(view().state.selection.main.head).toBe(issue.from);

    // Move the caret elsewhere, edit and undo within debounce (causing jump to briefly drop to null and reappear with the same nonce):
    // the caret must stay where the user placed it rather than snapping back to the previously handled jump.
    await act(async () => view().dispatch({ selection: { anchor: 2 } }));
    expect(view().state.selection.main.head).toBe(2);
    liveDocumentRevisionRef.current = 4;
    await act(async () => {
      view().dispatch({ changes: { from: 0, insert: "Y" } });
    });
    await render(false, {
      spellCheckIssues: issues,
      spellCheckRevision: 3,
      liveDocumentRevisionRef,
      spellCheckJump: null
    });
    liveDocumentRevisionRef.current = 5;
    await act(async () => {
      view().dispatch({ changes: { from: 0, to: 1, insert: "" } });
    });
    await render(false, {
      spellCheckIssues: issues,
      spellCheckRevision: 5,
      liveDocumentRevisionRef,
      spellCheckJump: { from: issue.from, to: issue.to, nonce: 2 }
    });
    expect(view().contentDOM.querySelector("[data-spell-error]")?.textContent).toBe("source");
    expect(view().state.selection.main.head).toBe(2);

    // An explicit new locate/next click produces a new nonce and still jumps.
    await render(false, {
      spellCheckIssues: issues,
      spellCheckRevision: 5,
      liveDocumentRevisionRef,
      spellCheckJump: { from: issue.from, to: issue.to, nonce: 3 }
    });
    expect(view().state.selection.main.head).toBe(issue.from);
  });

  it("avoids re-dispatching source comments on mount and unrelated workspace re-renders", async () => {
    const baseComment: Comment = {
      id: "c1", filePath: "main.tex", authorId: "u1", authorUsername: "alice", authorDisplayName: "Alice",
      selectedText: "Original", startOffset: 0, endOffset: 8, startLine: 1, endLine: 1,
      anchorSourceHash: sourceHash(initial),
      content: "Clarify opening", resolved: false, orphaned: false, createdAt: "2026-01-01T00:00:00Z",
      resolvedById: null, resolvedByUsername: null, resolvedByDisplayName: null, resolvedAt: null,
      updatedAt: "2026-01-01T00:00:00Z", editedAt: null, replies: []
    };
    const comments = [baseComment];
    const marksSpy = vi.spyOn(sourceCommentDecorations, "sourceCommentMarksForFile");
    try {
      await render(false, { comments });
      await act(async () => vi.dynamicImportSettled());
      expect(marksSpy).toHaveBeenCalledTimes(1);
      expect(view().contentDOM.querySelector('[data-source-comment-id="c1"]')).not.toBeNull();

      await act(async () => {
        view().dispatch({ changes: { from: view().state.doc.length, insert: "More text" } });
      });
      await render(false, { comments, editorNotice: "Updated notice" });
      await render(false, { comments, editorNotice: "" });
      expect(marksSpy).toHaveBeenCalledTimes(1);
      expect(view().contentDOM.querySelector('[data-source-comment-id="c1"]')).not.toBeNull();

      await render(false, { comments: [{ ...baseComment, resolved: true }] });
      expect(marksSpy).toHaveBeenCalledTimes(2);
      expect(view().contentDOM.querySelector('[data-source-comment-id="c1"]')).toBeNull();
    } finally {
      marksSpy.mockRestore();
    }
  });

  it("updates environment pair accents on caret move without rescanning comment tasks", async () => {
    const source = "Intro line.\n\\begin{equation}\nx + \\alpha % TODO check\n\\end{equation}\nPlain prose.";
    text.delete(0, text.length);
    text.insert(0, source);
    await render(false, { content: source });
    await act(async () => vi.dynamicImportSettled());
    const editor = view();
    expect(editor.contentDOM.querySelector(".cm-tl-comment-task")?.textContent).toBe("TODO");
    expect(editor.contentDOM.querySelector(".cm-tl-environment-match")).toBeNull();

    // Moving caret onto \begin{equation} highlights the matching pair without losing viewport marks.
    await act(async () => editor.dispatch({ selection: { anchor: source.indexOf("\\begin") + 2 } }));
    expect(editor.contentDOM.querySelectorAll(".cm-tl-environment-match")).toHaveLength(2);
    expect(editor.contentDOM.querySelector(".cm-tl-comment-task")?.textContent).toBe("TODO");

    // Moving caret through ordinary prose clears the pair accent and does not slice comments again.
    await act(async () => editor.dispatch({ selection: { anchor: source.indexOf("Plain") } }));
    expect(editor.contentDOM.querySelector(".cm-tl-environment-match")).toBeNull();
    const sliceSpy = vi.spyOn(editor.state, "sliceDoc");
    try {
      await act(async () => editor.dispatch({ selection: { anchor: source.indexOf("prose") } }));
      expect(sliceSpy).not.toHaveBeenCalled();
    } finally {
      sliceSpy.mockRestore();
    }
  });

  it("selects an exact multiline search hit even when the server returns CRLF", async () => {
    const source = "setup\ntext foo\n  bar suffix";
    text.delete(0, text.length);
    text.insert(0, source);
    const jump = { path: "main.tex", line: 2, column: 6, matchText: "foo\r\n  bar", nonce: 1 };
    await render(false, { sourceJump: jump });
    await act(async () => vi.dynamicImportSettled());
    expect(view().state.selection.main).toMatchObject({ from: 11, to: 20 });
    await render(false, { sourceJump: { ...jump, matchText: "foo\r\n different", nonce: 2 } });
    expect(view().state.selection.main).toMatchObject({ from: 11, to: 11 });
  });
});
