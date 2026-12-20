// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { SearchQuery, setSearchQuery } from "@codemirror/search";
import { createInstance } from "i18next";
import en from "../src/client/locales/en.json";
import { editorSearchState } from "../src/client/editorSearch";
import { editorSearch, editorSearchKeymap, closeEditorSearch as closeSearchPanel, openEditorSearch as openSearchPanel } from "../src/client/editorSearchPanel";
import { tooltipIsDisabled } from "../src/client/GlobalTooltip";

const searchPanelOpen = (state: EditorState) => state.field(editorSearchState).open;

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } } });
const views: EditorView[] = [];
// Happy DOM fires selectionchange synchronously, unlike browsers. Do not let
// its incomplete native selection model overwrite CodeMirror's real state.
const ignoreNativeSelection = (event: Event) => event.stopImmediatePropagation();
beforeEach(() => document.addEventListener("selectionchange", ignoreNativeSelection, true));
afterEach(() => {
  views.splice(0).forEach(view => view.destroy()); document.body.replaceChildren();
  document.removeEventListener("selectionchange", ignoreNativeSelection, true);
});

function fixture(readOnly = false, doc = "model Model model models") {
  const parent = document.createElement("div");
  document.body.append(parent);
  const editability = new Compartment();
  const view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [
    editorSearch(i18n.t), keymap.of(editorSearchKeymap), history(), EditorState.allowMultipleSelections.of(true), editability.of(EditorState.readOnly.of(readOnly))
  ] }) });
  views.push(view);
  openSearchPanel(view);
  const field = (name: string) => view.dom.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const button = (name: string) => view.dom.querySelector<HTMLButtonElement>(`button[name="${name}"]`)!;
  const type = (name: string, text: string) => { field(name).value = text; field(name).dispatchEvent(new Event("input", { bubbles: true })); };
  const key = (target: HTMLElement, key: string, shiftKey = false) => target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  const status = () => view.dom.querySelector(".cm-search-count")!.textContent;
  const setReadOnly = (next: boolean) => view.dispatch({ effects: editability.reconfigure(EditorState.readOnly.of(next)) });
  return { view, field, button, type, key, status, setReadOnly };
}

describe("compact editor search panel", () => {
  it("keeps pending search distinct from no matches and updates counts after editing a large file", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("Worker", undefined);
    const cursor = vi.spyOn(SearchQuery.prototype, "getCursor");
    try {
      const { view, type, field, status, button } = fixture(false, "foo\n  bar\n".repeat(3000));
      type("search", "foo bar");
      view.dispatch({ changes: { from: 0, to: 10 } });
      expect(status()).toBe("…");
      expect(field("search").getAttribute("aria-invalid")).toBe("false");
      expect(button("next").disabled).toBe(false);
      expect(cursor).not.toHaveBeenCalled();
      vi.advanceTimersByTime(150);
      expect(status()).toBe("0 / 2999");
      expect(cursor).toHaveBeenCalledOnce();
      button("next").click();
      expect(status()).toBe("1 / 2999");
      expect(cursor).toHaveBeenCalledOnce();
      type("search", "missing");
      vi.advanceTimersByTime(150);
      expect(field("search").getAttribute("aria-invalid")).toBe("true");
      expect(button("next").disabled).toBe(true);
    } finally {
      cursor.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("explains in the replacement field that leaving it empty deletes matches", () => {
    const { view, field, button, type } = fixture(false, "a DELETE b");
    expect(field("replace").placeholder).toBe("Replace with… (empty to delete)");
    expect(field("replace").value).toBe("");
    type("search", "DELETE ");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("a b");
  });

  it("prefers above-button replace tooltips even when workspace tooltips are disabled", () => {
    const { view, button } = fixture();
    view.dom.setAttribute("data-texlite-tooltips", "off");
    for (const [name, label] of [["replace", "Replace"], ["replaceAll", "Replace all"]]) {
      const action = button(name);
      expect(action.getAttribute("data-tooltip")).toBe(label);
      expect(action.hasAttribute("data-tooltip-prefer-above")).toBe(true);
      expect(action.hasAttribute("title")).toBe(false);
      expect(tooltipIsDisabled(action)).toBe(false);
    }
    expect(button("replace").getAttribute("data-shortcut")).toBe("Enter");
    expect(tooltipIsDisabled(button("next"))).toBe(true);
  });

  it("does not prefill a hidden newline when Find opens or refocuses on a multiline selection", () => {
    const { view, field, type, button } = fixture(false, "foo\nbar and foobar");
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 0, head: 7 } });
    openSearchPanel(view);
    expect(field("search").value).toBe("");
    expect(button("replaceAll").disabled).toBe(true);
    type("search", "foobar"); type("replace", "joined");
    view.focus();
    openSearchPanel(view);
    expect(field("search").value).toBe("foobar");
    expect(field("replace").value).toBe("joined");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("foo\nbar and joined");
  });

  it("preserves both fields on reopening with a multiline selection in regexp mode", () => {
    const { view, field, button, type } = fixture(false, "foo\nbar and item7");
    button("regexp").click();
    type("search", "item(\\d)");
    type("replace", "value$1");
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 0, head: 7 } });
    openSearchPanel(view);
    expect(field("search").value).toBe("item(\\d)");
    expect(field("replace").value).toBe("value$1");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("foo\nbar and value7");
  });

  it("uses the same non-overlapping matches for keyboard navigation and replacement", () => {
    const { view, field, button, type, key, status } = fixture(false, "aaa aa");
    type("search", "aa"); type("replace", "x");
    view.dispatch({ selection: { anchor: 1 } });
    key(field("search"), "F3");
    expect(view.state.selection.main.from).toBe(4);
    expect(status()).toBe("2 / 2");
    key(field("search"), "Enter", true);
    expect(view.state.selection.main.from).toBe(0);
    expect(status()).toBe("1 / 2");
    expect(view.dom.querySelector(".cm-searchMatch")).toBeNull();
    expect(view.dom.querySelector(".cm-tl-search-match-selected")?.textContent).toBe("aa");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("xa x");
  });

  it("finds and replaces a phrase across line breaks and indentation by default", () => {
    const { view, status, button, type } = fixture(false, "foo bar\nfoo\n  bar\nfoo\t   bar\nfoobar");
    type("search", "foo bar");
    expect(button("flexibleWhitespace").getAttribute("aria-pressed")).toBe("true");
    expect(status()).toBe("0 / 3");
    button("next").click();
    button("next").click();
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe("foo\n  bar");
    expect(status()).toBe("2 / 3");
    expect([...view.dom.querySelectorAll(".cm-tl-search-match-selected")].map(el => el.textContent)).toEqual(["foo", "  bar"]);
    button("caseSensitive").click();
    type("replace", "foo bar");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("foo bar\nfoo bar\nfoo bar\nfoobar");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("foo bar\nfoo\n  bar\nfoo\t   bar\nfoobar");
  });

  it("can require exact whitespace again and leaves whitespace to the pattern in regex mode", () => {
    const { view, field, status, button, type } = fixture(false, "foo bar\nfoo\n bar");
    const flexible = button("flexibleWhitespace");
    type("search", "foo bar");
    type("replace", "baz");
    expect(status()).toBe("0 / 2");
    flexible.click();
    expect(status()).toBe("0 / 1");
    closeSearchPanel(view);
    openSearchPanel(view);
    expect(button("flexibleWhitespace").getAttribute("aria-pressed")).toBe("false");
    button("flexibleWhitespace").click();
    button("regexp").click();
    expect(button("flexibleWhitespace").disabled).toBe(true);
    expect(status()).toBe("0 / 1");
    type("search", "foo\\s+bar");
    expect(status()).toBe("0 / 2");
    type("search", "foo bar");
    button("regexp").click();
    expect(button("flexibleWhitespace").getAttribute("aria-pressed")).toBe("true");
    expect(field("replace").value).toBe("baz");
    expect(status()).toBe("0 / 2");
  });

  it("keeps partial Unicode matches searchable but skips them during replacement", () => {
    const { view, button, type, status } = fixture(false, "café e");
    type("search", "e"); type("replace", "X");
    button("next").click();
    expect(status()).toBe("1 / 2");
    expect(view.dom.querySelector(".cm-replace-hint")?.textContent).toContain("1 partial character match");
    button("replace").click();
    expect(status()).toBe("2 / 2");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("café X");
    expect(button("replace").disabled).toBe(true);
    expect(button("replaceAll").disabled).toBe(true);
    expect(button("next").disabled).toBe(false);
  });

  it("keeps the regex context when replacing the selected match", () => {
    const { view, button, type } = fixture(false, "xy xz y");
    button("regexp").click();
    type("search", "(?<=x)(y|z)"); type("replace", "[$1]");
    button("next").click();
    button("replace").click();
    expect(view.state.doc.toString()).toBe("x[y] xz y");
    button("replace").click();
    expect(view.state.doc.toString()).toBe("x[y] x[z] y");
  });

  it("keeps search focus, counts the selected match, and navigates with Enter / Shift+Enter", () => {
    const { view, field, type, key, status } = fixture();
    expect(document.activeElement).toBe(field("search"));
    type("search", "model");
    expect(status()).toBe("0 / 4");
    key(field("search"), "Enter");
    expect(status()).toBe("1 / 4");
    key(field("search"), "Enter");
    expect(status()).toBe("2 / 4");
    key(field("search"), "Enter", true);
    expect(status()).toBe("1 / 4");
    view.dispatch({ selection: { anchor: 12, head: 17 } });
    expect(status()).toBe("3 / 4");
    key(field("search"), "Escape");
    expect(searchPanelOpen(view.state)).toBe(false);
    expect(view.hasFocus).toBe(true);
  });

  it("updates all three options, marks empty results, and accepts external query changes", () => {
    const { view, field, button, type, status } = fixture();
    type("search", "model");
    button("caseSensitive").click();
    expect(status()).toBe("0 / 3");
    button("wholeWord").click();
    expect(status()).toBe("0 / 2");
    button("regexp").click();
    type("search", "[");
    expect(status()).toBe(en.editor.search.invalidQuery);
    expect(field("search").getAttribute("aria-invalid")).toBe("true");
    expect(button("next").disabled).toBe(true);
    type("search", "missing");
    expect(status()).toBe(en.editor.search.noMatches);
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "Model", caseSensitive: true, replace: "test" })) });
    expect(field("search").value).toBe("Model");
    expect(field("replace").value).toBe("test");
    expect(button("regexp").getAttribute("aria-pressed")).toBe("false");
    expect(status()).toBe("0 / 1");
  });

  it("replaces with CodeMirror transactions, preserves capture groups and supports undo", () => {
    const { view, field, button, type, key, status } = fixture(false, "item1 item2");
    type("search", "item(\\d)"); button("regexp").click();
    type("replace", "value$1");
    key(field("search"), "Enter");
    key(field("replace"), "Enter");
    expect(view.state.doc.toString()).toBe("value1 item2");
    expect(status()).toBe("1 / 1");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("value1 value2");
    expect(status()).toBe(en.editor.search.noMatches);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("value1 item2");
  });

  it("preserves LaTeX commands and doubled backslashes in literal searches and replacements", () => {
    const command = String.raw`\newcommand`;
    const query = String.raw`\ref{x}`;
    const replacement = String.raw`\textbf{x}\\`;
    const { view, field, button, type, status } = fixture(false, `${command} ${query} ${query}`);
    closeSearchPanel(view);
    view.dispatch({ selection: { anchor: 0, head: command.length } });
    openSearchPanel(view);
    expect(field("search").value).toBe(command);
    expect(status()).toBe("1 / 1");

    type("search", query); type("replace", replacement);
    button("regexp").click();
    button("regexp").click();
    expect(status()).toBe("0 / 2");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe(`${command} ${replacement} ${replacement}`);
  });

  it("preserves the replacement when collapsed and exposes the current expand/collapse action without a menu", () => {
    const { view, field, button, type } = fixture();
    type("search", "model"); type("replace", "framework");
    expect(button("toggleReplace").getAttribute("aria-label")).toBe(en.editor.search.hideReplace);
    button("toggleReplace").click();
    expect(view.dom.querySelector<HTMLElement>(".cm-search-replace-row")!.hidden).toBe(true);
    expect(button("toggleReplace").getAttribute("aria-expanded")).toBe("false");
    expect(button("toggleReplace").getAttribute("aria-label")).toBe(en.editor.search.showReplace);
    button("toggleReplace").click();
    expect(field("replace").value).toBe("framework");
    expect(button("toggleReplace").getAttribute("aria-expanded")).toBe("true");
    expect(button("toggleReplace").getAttribute("aria-label")).toBe(en.editor.search.hideReplace);
    expect(searchPanelOpen(view.state)).toBe(true);
    expect(view.dom.querySelector('button[name="more"], button[name="select"], [role="menu"]')).toBeNull();
  });

  it("never exposes replacement in read-only views and ignores composition Enter", () => {
    const { view, field, button, type } = fixture(true);
    type("search", "model");
    expect(button("toggleReplace").hidden).toBe(true);
    expect(view.dom.querySelector<HTMLElement>(".cm-search-replace-row")!.hidden).toBe(true);
    field("search").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    expect(view.state.selection.main.empty).toBe(true);
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("model Model model models");
  });

  it("updates replacement and focus as editability changes without closing the panel or losing its values", () => {
    const { view, field, button, type, setReadOnly } = fixture(true);
    type("search", "model");
    const row = view.dom.querySelector<HTMLElement>(".cm-search-replace-row")!;
    setReadOnly(false);
    expect(button("toggleReplace").hidden).toBe(false);
    expect(row.hidden).toBe(false);
    expect(button("replaceAll").disabled).toBe(false);
    type("replace", "framework");
    field("replace").focus();

    setReadOnly(true);
    expect(row.hidden).toBe(true);
    expect(button("toggleReplace").hidden).toBe(true);
    expect(button("replaceAll").disabled).toBe(true);
    expect(document.activeElement).toBe(field("search"));
    expect(searchPanelOpen(view.state)).toBe(true);

    setReadOnly(false);
    expect(field("search").value).toBe("model");
    expect(field("replace").value).toBe("framework");
    expect(row.hidden).toBe(false);
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("framework framework framework frameworks");
  });

  it("disables identical case-sensitive replacements but permits case normalization and deletion", () => {
    const { view, button, type } = fixture();
    type("search", "model"); type("replace", "model");
    button("caseSensitive").click();
    expect(button("replaceAll").disabled).toBe(true);
    button("caseSensitive").click();
    expect(button("replaceAll").disabled).toBe(false);
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("model model model models");
    button("wholeWord").click(); type("replace", "");
    button("replaceAll").click();
    expect(view.state.doc.toString()).toBe("   models");
  });
});
