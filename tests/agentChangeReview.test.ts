// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { EditorView } from "@codemirror/view";
import { api } from "../src/client/api";
import i18n from "../src/client/i18n";
import { LatexEditor } from "../src/client/LatexEditor";
import { defaultEditorPreferences } from "../src/client/editorPreferences";
import { agentChangeMarks } from "../src/client/agents/agentChangeMarks";
import { AgentChangesReview } from "../src/client/agents/AgentChangesReview";
import { useAgentChanges, type AgentChangeReview, type PendingAgentChange } from "../src/client/agents/useAgentChanges";
import type { ProjectCollaboration } from "../src/client/collaboration";
import { deferred } from "./helpers/deferred";
import { sourceHash } from "../src/client/sourceHash";
import type { AgentChange, AgentChangeFile } from "../src/shared/agentProtocol";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.mocked(api).mockReset();
  window.localStorage.clear();
  await i18n.changeLanguage("en");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const source = "Intro.\nA stronger claim.\nEnd.\n";
const change = (id: string, text: string, extra: Partial<AgentChange> = {}): AgentChange => {
  const from = source.indexOf(text);
  return { id, ids: [id], at: "2026-01-01T10:00:00.000Z", from, to: from + text.length, line: source.slice(0, from).split("\n").length,
    pieces: [{ from, to: from + text.length }], anchors: [], before: "Old claim.", beforePieces: [{ from: 0, to: 3 }], after: "A stronger claim.",
    afterFrom: source.lastIndexOf("\n", from - 1) + 1, ...extra };
};

describe("agent change marks in the editor", () => {
  let props: ComponentProps<typeof LatexEditor>;
  const editor = () => EditorView.findFromDOM(host.querySelector(".cm-editor")!)!;
  const marked = () => {
    const ranges: Array<[string, string]> = [];
    editor().state.field(agentChangeMarks).between(0, editor().state.doc.length, (from, to, value) => {
      ranges.push([editor().state.sliceDoc(from, to), String(value.spec.class ?? "widget")]);
    });
    return ranges;
  };
  const render = (updates: Partial<typeof props> = {}) => act(async () => {
    props = { ...props, ...updates };
    root.render(createElement(LatexEditor, props));
  });
  beforeEach(() => {
    props = {
      value: source, projectId: "project", filePath: "main.tex", mainFile: "main.tex", readOnly: false, comments: [], focusComment: null,
      preferences: defaultEditorPreferences, nativeSpellCheck: false, completionIndex: null, spellCheckIssues: [],
      spellCheckJump: null, jumpTo: null, searchRequest: 0,
      onChange: vi.fn(), onSelection: vi.fn(), onAddComment: vi.fn(), onSelectionHistory: vi.fn(),
      onCommentClick: vi.fn(), onSpellCheckReplace: vi.fn(), onReferenceNavigate: vi.fn(), onCursor: vi.fn(),
      onAgentChangesStale: vi.fn()
    };
  });

  it("reapplies unchanged review data when file, collaboration, undo or language rebuilds the editor", async () => {
    const doc = new Y.Doc();
    const text = doc.getText("source:other.tex");
    text.insert(0, source);
    const awareness = new Awareness(doc);
    const undoManager = new Y.UndoManager(text);
    const expected = [["A stronger", "cm-agent-change cm-agent-change-active"]];
    try {
      await render({ agentChanges: { sourceHash: sourceHash(source), changes: [change("a", "A stronger")] }, activeAgentChangeId: "a" });
      for (const update of [{ filePath: "other.tex" }, { collaboration: { text, awareness } }, { collaboration: { text, awareness, undoManager } }]) {
        const previous = editor();
        await render(update);
        expect(editor()).not.toBe(previous);
        expect(marked()).toEqual(expected);
      }
      const previous = editor();
      await act(async () => { await i18n.changeLanguage("zh"); });
      expect(editor()).not.toBe(previous);
      expect(marked()).toEqual(expected);
    } finally {
      await act(async () => root.render(null));
      undoManager.destroy();
      doc.destroy();
    }
  });

  it("splits an agent mark around multiple insertions and maps pure deletions", async () => {
    await render({ agentChanges: { sourceHash: sourceHash(source), changes: [change("a", "A stronger")] } });
    const from = source.indexOf("A stronger");
    await act(async () => editor().dispatch({ changes: [{ from: from + 2, insert: "X" }, { from: from + 5, insert: "Y" }] }));
    expect(marked().map(([text]) => text)).toEqual(["A ", "str", "onger"]);
    await act(async () => editor().dispatch({ changes: { from: 0, to: from } }));
    expect(marked().map(([text]) => text)).toEqual(["A ", "str", "onger"]);
  });

  it("marks agent text on the revision it was computed for and emphasizes the change shown in the panel", async () => {
    const changes = [change("a", "A stronger"), change("b", "", { pieces: [], anchors: [source.indexOf("End")], before: null })];
    await render({ agentChanges: { sourceHash: sourceHash(source), changes }, activeAgentChangeId: "a" });
    expect(marked()).toEqual([["A stronger", "cm-agent-change cm-agent-change-active"], ["", "widget"]]);
    expect(props.onAgentChangesStale).not.toHaveBeenCalled();
    // Marks follow local typing until the next result replaces them.
    await act(async () => editor().dispatch({ changes: { from: 0, insert: "New " } }));
    expect(marked()[0][0]).toBe("A stronger");
  });

  it("adds a review button after each change only when the agent review can be opened", async () => {
    const onOpenAgentChange = vi.fn();
    const changes = [change("a", "A stronger")];
    await render({ agentChanges: { sourceHash: sourceHash(source), changes } });
    expect(host.querySelector(".cm-agent-review-button")).toBeNull();
    await render({ onOpenAgentChange });
    const button = host.querySelector<HTMLButtonElement>('.cm-agent-review-button[data-agent-change-id="a"]')!;
    expect(button.getAttribute("aria-label")).toBe("Open in agent review");
    const selection = editor().state.selection;
    await act(async () => button.click());
    expect(onOpenAgentChange).toHaveBeenCalledWith("a");
    expect(editor().state.selection.eq(selection)).toBe(true);
  });

  it("places nothing and asks for a fresh result when the editor holds different text", async () => {
    await render({ agentChanges: { sourceHash: sourceHash(source + "unsaved"), changes: [change("a", "A stronger")] } });
    expect(marked()).toEqual([]);
    expect(props.onAgentChangesStale).toHaveBeenCalledOnce();
  });

  it("keeps marks on their text after an edit, while review clicks still apply", async () => {
    const changes = [change("a", "A stronger"), change("b", "End")];
    const agentChanges = { sourceHash: sourceHash(source), changes };
    await render({ agentChanges });
    await act(async () => editor().dispatch({ changes: { from: 0, insert: "Typed. " } }));

    await render({ agentChanges, activeAgentChangeId: "b" });
    expect(marked()).toEqual([["A stronger", "cm-agent-change"], ["End", "cm-agent-change cm-agent-change-active"]]);
    expect(props.onAgentChangesStale).toHaveBeenCalled();

    // Marking "a" reviewed takes it away without a fresh result.
    await render({ agentChanges: { ...agentChanges, changes: [changes[1]] } });
    expect(marked()).toEqual([["End", "cm-agent-change cm-agent-change-active"]]);

    // A result for text the editor no longer holds cannot move or add marks.
    await render({ agentChanges: { sourceHash: sourceHash("other"), changes: [changes[1], change("c", "Intro")] } });
    expect(marked()).toEqual([["End", "cm-agent-change cm-agent-change-active"]]);

    const scrolled = vi.spyOn(EditorView, "scrollIntoView");
    await render({ agentChangeReveal: { id: "b", nonce: 7 } });
    expect(scrolled.mock.calls[0]?.[0]).toBe(editor().state.doc.toString().indexOf("End"));
    scrolled.mockRestore();
  });

  it("keeps the same editor when it becomes read-only, as it does during a reconnect", async () => {
    await render();
    const before = editor();
    await act(async () => before.dispatch({ selection: { anchor: 5 } }));
    await render({ readOnly: true });
    expect(editor()).toBe(before);
    expect(before.state.readOnly).toBe(true);
    await render({ readOnly: false });
    expect(editor()).toBe(before);
    expect(before.state.readOnly).toBe(false);
    expect(before.state.selection.main.head).toBe(5);
  });

  it("does not count text typed inside a change as the agent's", async () => {
    await render({ agentChanges: { sourceHash: sourceHash(source), changes: [change("a", "A stronger")] } });
    await act(async () => editor().dispatch({ changes: { from: source.indexOf("stronger"), insert: "much " } }));
    expect(marked().map(([text]) => text)).toEqual(["A ", "stronger"]);
  });

  it("scrolls to a revealed change without moving the selection", async () => {
    const changes = [change("a", "A stronger")];
    await render({ agentChanges: { sourceHash: sourceHash(source), changes } });
    const selection = editor().state.selection;
    await render({ agentChangeReveal: { id: "a", nonce: 1 } });
    expect(editor().state.selection.eq(selection)).toBe(true);
  });
});

describe("agent change review bar", () => {
  const pending = (id: string, path: string, line: number, extra: Partial<PendingAgentChange> = {}): PendingAgentChange => ({
    ...change(id, "A stronger"), path, line, sourceHash: "h", ...extra
  });
  const review = (changes: PendingAgentChange[]): AgentChangeReview => ({
    pending: changes, forFile: () => null, loading: false, error: "", refresh: vi.fn(), refreshSoon: vi.fn(), forgetPath: vi.fn(),
    markReviewed: vi.fn(), markAllReviewed: vi.fn()
  });
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    ?? [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.includes(label))!;

  it("stays hidden without unreviewed changes", async () => {
    await act(async () => root.render(createElement(AgentChangesReview, { review: review([]), activeId: null, onShow: vi.fn() })));
    expect(host.querySelector(".agent-review")).toBeNull();
  });

  it("does not appear for a background refresh, which would resize the terminal", async () => {
    await act(async () => root.render(createElement(AgentChangesReview, { review: { ...review([]), loading: true }, activeId: null, onShow: vi.fn() })));
    expect(host.querySelector(".agent-review")).toBeNull();
  });

  it("selects a change requested from the editor and switches between new content and diff", async () => {
    const onShow = vi.fn();
    const changes = [pending("a", "main.tex", 2), pending("b", "main.tex", 2, { id: "b", ids: ["b"] })];
    await act(async () => root.render(createElement(AgentChangesReview, { review: review(changes), activeId: null, onShow, focus: { id: "b", nonce: 1 } })));
    // Opened from the editor: the details show that change, and the editor is not moved again.
    expect(host.querySelector(".agent-review-position")?.textContent).toBe("2 / 2");
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Diff");
    expect(onShow).not.toHaveBeenCalled();
    await act(async () => button("New content").click());
    expect(host.querySelector(".agent-review-content")?.textContent).toBe("A stronger claim.");
    expect(host.querySelector(".agent-review-content mark")?.textContent).toBe("A stronger");
    // The chosen tab stays while moving to another change.
    await act(async () => button("Previous change").click());
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("New content");
  });

  it("moves through changes across files, shows a diff, and marks the current one reviewed", async () => {
    const onShow = vi.fn();
    const changes = [pending("a", "main.tex", 2), pending("b", "intro.tex", 5, { before: null })];
    const state = review(changes);
    await act(async () => root.render(createElement(AgentChangesReview, { review: state, activeId: null, onShow })));
    expect(host.querySelector(".agent-review-count")?.textContent).toBe("2");
    await act(async () => button("Next change").click());
    // Navigation shows the change in the editor without taking keyboard focus.
    expect(onShow).toHaveBeenLastCalledWith(changes[1], false);
    expect(host.querySelector(".agent-review-file")?.textContent).toBe("intro.tex:5");
    expect(host.querySelector(".agent-review-unavailable")).not.toBeNull();
    await act(async () => button("Previous change").click());
    expect(host.querySelector(".agent-review-versions del")?.textContent).toBe("Old");
    await act(async () => button("Open in editor").click());
    expect(onShow).toHaveBeenLastCalledWith(changes[0], true);
    await act(async () => button("Mark reviewed").click());
    expect(state.markReviewed).toHaveBeenCalledWith(changes[0]);
    expect(onShow).toHaveBeenLastCalledWith(changes[1], false);
    await act(async () => button("Mark all reviewed").click());
    expect(state.markAllReviewed).toHaveBeenCalledOnce();
  });

  it("shows intact before/after blocks and matches the new-content highlight without colouring the rest of a cite key", async () => {
    const before = String.raw`See \cite{Smith2023,Lee2021}.`;
    const after = String.raw`See \cite{Smith2024,Lee2021}.`;
    const digit = before.indexOf("2023") + 3;
    const afterFrom = 30;
    const current = pending("a", "main.tex", 2, {
      before,
      beforePieces: [{ from: digit, to: digit + 1 }],
      after,
      afterFrom,
      pieces: [{ from: afterFrom + digit, to: afterFrom + digit + 1 }]
    });
    await act(async () => root.render(createElement(AgentChangesReview, {
      review: review([current]), activeId: null, onShow: vi.fn(), focus: { id: "a", nonce: 1 }
    })));
    const original = host.querySelector('pre[aria-label="Before"]');
    const updated = host.querySelector('pre[aria-label="After"]');
    expect(original?.textContent).toBe(before);
    expect(updated?.textContent).toBe(after);
    expect(original?.querySelector("del")?.textContent).toBe("3");
    expect(updated?.querySelector("ins")?.textContent).toBe("4");
    await act(async () => button("New content").click());
    expect(host.querySelector(".agent-review-content")?.textContent).toBe(after);
    expect(host.querySelector(".agent-review-content mark")?.textContent).toBe("4");
  });
});

describe("agent change review state", () => {
  let current: AgentChangeReview;
  type ReviewConnection = Pick<ProjectCollaboration, "provider" | "onAgentReview">;
  function Probe({ userId, collaboration }: { userId: string; collaboration?: ReviewConnection }) {
    current = useAgentChanges(userId, "paper", false, collaboration);
    return null;
  }
  const files = (changes: AgentChange[]): { files: AgentChangeFile[] } => ({ files: [{ path: "main.tex", sourceHash: "h", changes }] });

  it("keeps review marks in this browser per user, even when a result briefly omits their change", async () => {
    vi.mocked(api).mockResolvedValue(files([change("a", "A stronger"), change("b", "End")]) as never);
    await act(async () => root.render(createElement(Probe, { userId: "alice" })));
    expect(api).toHaveBeenCalledWith("/api/projects/paper/agent-changes", expect.anything());
    expect(current.pending.map((item) => [item.id, item.path])).toEqual([["a", "main.tex"], ["b", "main.tex"]]);
    await act(async () => current.markReviewed(current.pending[0]));
    expect(current.pending.map((item) => item.id)).toEqual(["b"]);
    expect(current.forFile("main.tex")?.changes.map((item) => item.id)).toEqual(["b"]);

    // Remounting keeps the mark; another user of this browser has their own.
    await act(async () => root.render(createElement(Probe, { userId: "bob" })));
    expect(current.pending.map((item) => item.id)).toEqual(["a", "b"]);
    await act(async () => root.render(createElement(Probe, { userId: "alice" })));
    expect(current.pending.map((item) => item.id)).toEqual(["b"]);

    vi.mocked(api).mockResolvedValue(files([change("b", "End")]) as never);
    await act(async () => current.refresh());
    vi.mocked(api).mockResolvedValue(files([change("a", "A stronger"), change("b", "End")]) as never);
    await act(async () => current.refresh());
    expect(current.pending.map((item) => item.id)).toEqual(["b"]);
    await act(async () => current.markAllReviewed());
    expect(current.pending).toEqual([]);
  });

  it("shares review marks with another tab of this browser", async () => {
    vi.mocked(api).mockResolvedValue(files([change("a", "A stronger"), change("b", "End")]) as never);
    await act(async () => root.render(createElement(Probe, { userId: "alice" })));
    const stored = () => Object.keys(window.localStorage).find((key) => key.includes("texlite-agent-review"));
    await act(async () => current.markReviewed(current.pending[0]));
    const key = stored()!;
    // The other tab's mark is kept when this tab next saves, and shown at once.
    window.localStorage.setItem(key, JSON.stringify(["a", "other-tab"]));
    await act(async () => current.markReviewed(current.pending[0]));
    expect(JSON.parse(window.localStorage.getItem(key)!).sort()).toEqual(["a", "b", "other-tab"]);
    window.localStorage.setItem(key, JSON.stringify([]));
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key, storageArea: window.localStorage })));
    expect(current.pending.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("does not re-notify a reviewed ID when a large result briefly omits it", async () => {
    const changes = Array.from({ length: 2_001 }, (_, i) => change(String(i), "End"));
    vi.mocked(api).mockResolvedValueOnce(files(changes)).mockResolvedValueOnce(files(changes.slice(1))).mockResolvedValue(files(changes));
    await act(async () => root.render(createElement(Probe, { userId: "alice" })));
    await act(async () => current.markAllReviewed());
    await act(async () => current.refresh());
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Probe, { userId: "alice" })));
    expect(current.pending).toEqual([]);
  });

  it("refreshes after persisted edits or reconnect even when there was never a locally active task", async () => {
    vi.useFakeTimers();
    try {
      const onAgentReview = vi.fn((_listener: () => void) => () => undefined);
      const on = vi.fn((_event: string, _listener: (status: boolean) => void) => undefined);
      const collaboration: ReviewConnection = { onAgentReview, provider: { on, off: vi.fn() } as unknown as ReviewConnection["provider"] };
      const first = deferred<{ files: AgentChangeFile[] }>();
      vi.mocked(api).mockResolvedValueOnce({ files: [] }).mockReturnValueOnce(first.promise).mockResolvedValueOnce(files([change("second", "End")]));
      await act(async () => root.render(createElement(Probe, { userId: "alice", collaboration })));
      const signal = onAgentReview.mock.calls[0][0];
      await act(async () => { signal(); signal(); await vi.advanceTimersByTimeAsync(250); });
      expect(api).toHaveBeenCalledTimes(2);
      await act(async () => { signal(); await vi.advanceTimersByTimeAsync(250); });
      expect(api).toHaveBeenCalledTimes(2);
      await act(async () => first.resolve(files([change("first", "End")])));
      expect(current.pending.map((item) => item.id)).toEqual(["second"]);
      expect(api).toHaveBeenCalledTimes(3);
      vi.mocked(api).mockResolvedValue(files([change("after-reconnect", "End")]));
      await act(async () => { on.mock.calls[0][1](true); await vi.advanceTimersByTimeAsync(250); });
      expect(current.pending.map((item) => item.id)).toEqual(["after-reconnect"]);
    } finally { vi.useRealTimers(); }
  });

  it("clears a deleted folder immediately and ignores an older in-flight response", async () => {
    vi.useFakeTimers();
    try {
      const removed = { path: "chapters/old.tex", sourceHash: "old", changes: [change("old", "End")] };
      const visible = files([change("keep", "End")]);
      const beforeDelete = { files: [...visible.files, removed] };
      const stale = deferred<{ files: AgentChangeFile[] }>();
      vi.mocked(api).mockResolvedValueOnce(beforeDelete).mockReturnValueOnce(stale.promise).mockResolvedValue(visible);
      await act(async () => root.render(createElement(Probe, { userId: "alice" })));
      await act(async () => current.refresh());
      await act(async () => current.forgetPath("chapters"));
      expect(current.pending.map((item) => item.id)).toEqual(["keep"]);
      await act(async () => stale.resolve(beforeDelete));
      expect(current.pending.map((item) => item.id)).toEqual(["keep"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(api).toHaveBeenCalledTimes(3);
      expect(current.forFile(removed.path)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("keeps asking for fresh results over time but not in a tight loop", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api).mockResolvedValue(files([change("a", "A stronger")]) as never);
      await act(async () => root.render(createElement(Probe, { userId: "alice" })));
      const requests = () => vi.mocked(api).mock.calls.length;
      const stale = () => act(async () => { current.refreshSoon(); await vi.advanceTimersByTimeAsync(2_100); });
      const first = requests();
      for (let round = 0; round < 5; round += 1) await stale();
      expect(requests() - first).toBe(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await stale();
      expect(requests() - first).toBe(4);
    } finally { vi.useRealTimers(); }
  });
});
