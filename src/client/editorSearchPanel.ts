import type { TFunction } from "i18next";
import { EditorView, runScopeHandlers, showPanel, type KeyBinding, type Panel, type ViewUpdate } from "@codemirror/view";
import { SearchQuery, gotoLine, selectNextOccurrence, selectSelectionMatches, setSearchQuery } from "@codemirror/search";
import { editorSearchHighlights, editorSearchState, displayedSearchMatches, isUnchangedSearchReplacement, navigateEditorSearch, replaceEditorSearchMatch, setEditorSearchOpen, setFlexibleSearchWhitespace } from "./editorSearch";

// Lucide's official SVG paths (ISC, see THIRD_PARTY_NOTICES.md). This native
// CodeMirror panel must expose its main field synchronously, without a React root.
const iconPaths = {
  down: ["m6 9 6 6 6-6"], up: ["m18 15-6-6-6 6"],
  foldVertical: ["M12 22v-6", "M12 8V2", "M4 12H2", "M10 12H8", "M16 12h-2", "M22 12h-2", "m15 19-3-3-3 3", "m15 5-3 3-3-3"],
  unfoldVertical: ["M12 22v-6", "M12 8V2", "M4 12H2", "M10 12H8", "M16 12h-2", "M22 12h-2", "m15 19-3 3-3-3", "m15 5-3-3-3 3"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  space: ["M22 17v1c0 .5-.5 1-1 1H3c-.5 0-1-.5-1-1v-1"],
  replace: ["M14 4a1 1 0 0 1 1-1", "M15 10a1 1 0 0 1-1-1", "M21 4a1 1 0 0 0-1-1", "M21 9a1 1 0 0 1-1 1", "m3 7 3 3 3-3", "M6 10V5a2 2 0 0 1 2-2h2"],
  replaceAll: ["M14 14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1", "M19 14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1"]
};

function icon(doc: Document, name: keyof typeof iconPaths): SVGSVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
  for (const d of name === "replaceAll" ? [...iconPaths.replace, ...iconPaths.replaceAll] : iconPaths[name]) {
    const path = doc.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  if (name === "replace" || name === "replaceAll") {
    const rect = doc.createElementNS(svg.namespaceURI, "rect");
    for (const [key, value] of Object.entries({ x: "3", y: "14", width: "7", height: "7", rx: "1" })) rect.setAttribute(key, value);
    svg.append(rect);
  }
  return svg;
}

export function editorSearch(t: TFunction) {
  const createPanel = (view: EditorView) => new CompactSearchPanel(view, t);
  return [
    editorSearchState,
    showPanel.from(editorSearchState, ({ open }) => open ? createPanel : null),
    editorSearchHighlights
  ];
}

export const editorSearchKeymap: readonly KeyBinding[] = [
  { key: "Mod-f", run: openEditorSearch, scope: "editor search-panel" },
  ...["F3", "Mod-g"].map((key): KeyBinding => ({
    key, run: view => searchShortcut(view, true), shift: view => searchShortcut(view, false),
    scope: "editor search-panel", preventDefault: true
  })),
  { key: "Escape", run: closeEditorSearch, scope: "editor search-panel" },
  { key: "Mod-Alt-g", run: gotoLine },
  { key: "Mod-Shift-l", run: selectSelectionMatches },
  { key: "Mod-d", run: selectNextOccurrence, preventDefault: true }
];

const searchFieldIn = (view: EditorView) => view.dom.querySelector<HTMLInputElement>(".cm-compact-search [main-field]");

export function openEditorSearch(view: EditorView): boolean {
  const { state } = view;
  const { open, query } = state.field(editorSearchState);
  if (open && view.root.activeElement === searchFieldIn(view)) return true;
  const { from, to } = state.selection.main;
  // Inspect the original selection before constructing a query. Neither a
  // literal newline nor its regexp escape belongs in an automatic prefill.
  const selected = to - from <= 100 ? state.sliceDoc(from, to) : "";
  const next = selected && !/[\r\n]/.test(selected) ? new SearchQuery({ ...query, search: selected }) : query;
  const effects = [];
  if (!open) effects.push(setEditorSearchOpen.of(true));
  if (next !== query && next.valid) effects.push(setSearchQuery.of(next));
  if (effects.length) view.dispatch({ effects });
  if (open) {
    const input = searchFieldIn(view);
    input?.focus();
    input?.select();
  }
  return true;
}

export function closeEditorSearch(view: EditorView): boolean {
  if (!view.state.field(editorSearchState).open) return false;
  const panel = searchFieldIn(view)?.closest(".cm-compact-search");
  if (panel?.contains(view.root.activeElement)) view.focus();
  view.dispatch({ effects: setEditorSearchOpen.of(false) });
  return true;
}

function searchShortcut(view: EditorView, forward: boolean): boolean {
  if (!view.state.field(editorSearchState).query.valid) return openEditorSearch(view);
  navigateEditorSearch(view, forward);
  return true;
}

class CompactSearchPanel implements Panel {
  readonly dom: HTMLDivElement;
  readonly top = true;
  readonly pos = 80;
  private readonly doc: Document;
  private readonly searchField: HTMLInputElement;
  private readonly replaceField: HTMLInputElement;
  private readonly searchBox: HTMLDivElement;
  private readonly status: HTMLSpanElement;
  private readonly replaceRow: HTMLDivElement;
  private readonly replaceHint: HTMLSpanElement;
  private readonly toggleReplace: HTMLButtonElement;
  private readonly whitespaceOption: HTMLButtonElement;
  private readonly options: HTMLButtonElement[];
  private readonly actions: HTMLButtonElement[];
  private readonly replaceActions: HTMLButtonElement[];
  private replaceExpanded = true;
  private query: SearchQuery;

  constructor(private readonly view: EditorView, private readonly t: TFunction) {
    this.doc = view.dom.ownerDocument;
    this.query = view.state.field(editorSearchState).query;
    this.dom = this.element("div", "cm-search cm-compact-search");
    const layout = this.element("div", "cm-search-layout");
    this.searchField = this.input("search", "find");
    this.searchField.setAttribute("main-field", "true");
    this.replaceField = this.input("replace", "replacePlaceholder");
    this.searchBox = this.element("div", "cm-search-box");
    const tools = this.element("div", "cm-search-tools");
    this.options = ([ ["caseSensitive", "Aa", "matchCase"], ["regexp", ".*", "regexp"], ["wholeWord", "ab", "wholeWord"] ] as const).map(([option, text, key]) => {
      const button = this.button(option, t(`editor.search.${key}`), () => {
        this.commit({ [option]: !this.query[option] });
      });
      button.textContent = text;
      tools.append(button);
      return button;
    });
    this.whitespaceOption = this.iconButton("flexibleWhitespace", t("editor.search.flexibleWhitespace"), "space", () => {
      const { flexibleWhitespace } = view.state.field(editorSearchState);
      view.dispatch({ effects: setFlexibleSearchWhitespace.of(!flexibleWhitespace) });
    });
    tools.append(this.whitespaceOption);
    this.status = this.element("span", "cm-search-count");
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    tools.append(this.status);
    this.searchBox.append(this.searchField, tools);
    this.toggleReplace = this.button("toggleReplace", "", () => {
      if (view.state.readOnly) return;
      this.replaceExpanded = !this.replaceExpanded;
      this.showReplace(this.replaceExpanded);
    });
    const navigation = this.element("div", "cm-search-actions");
    this.actions = [
      this.iconButton("prev", t("editor.search.previous"), "up", () => navigateEditorSearch(view, false), "Shift+Enter"),
      this.iconButton("next", t("editor.search.next"), "down", () => navigateEditorSearch(view, true), "Enter")
    ];
    navigation.append(...this.actions);
    const close = this.iconButton("close", t("common.close"), "close", () => closeEditorSearch(view), "Escape");
    this.replaceRow = this.element("div", "cm-search-replace-row");
    const replacement = this.element("div", "cm-search-box cm-replace-box");
    replacement.append(this.replaceField);
    const replacementActions = this.element("div", "cm-search-actions");
    const replaceButton = (name: "replace" | "replaceAll", label: string, shortcut?: string) => {
      const button = this.iconButton(name, label, name, () => replaceEditorSearchMatch(view, name === "replaceAll"));
      button.removeAttribute("title");
      button.setAttribute("data-tooltip", label);
      button.setAttribute("data-tooltip-prefer-above", "");
      button.setAttribute("data-texlite-tooltip-always", "");
      if (shortcut) button.setAttribute("data-shortcut", shortcut);
      return button;
    };
    this.replaceActions = [
      replaceButton("replace", t("editor.search.replaceNext"), "Enter"),
      replaceButton("replaceAll", t("editor.search.replaceAll"))
    ];
    replacementActions.append(...this.replaceActions);
    this.replaceHint = this.element("span", "cm-replace-hint");
    this.replaceHint.setAttribute("role", "status");
    this.replaceRow.append(replacement, replacementActions, this.replaceHint);
    layout.append(this.toggleReplace, this.searchBox, navigation, close, this.replaceRow);
    this.dom.append(layout);
    this.updateEditability();
    this.dom.addEventListener("keydown", this.keydown);
    this.refresh();
  }

  mount(): void { this.searchField.focus(); this.searchField.select(); }
  update(update: ViewUpdate): void {
    const editabilityChanged = update.startState.readOnly !== update.state.readOnly;
    if (editabilityChanged) this.updateEditability();
    if (editabilityChanged || update.state.field(editorSearchState) !== update.startState.field(editorSearchState) ||
        update.docChanged || update.selectionSet) this.refresh();
  }

  private element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
    const element = this.doc.createElement(tag);
    element.className = className;
    return element;
  }
  private input(name: string, key: string): HTMLInputElement {
    const field = this.element("input", "cm-textfield");
    field.name = name;
    field.placeholder = this.t(`editor.search.${key}`);
    field.setAttribute("aria-label", field.placeholder);
    field.setAttribute("form", "");
    field.autocomplete = "off";
    field.spellcheck = false;
    field.addEventListener("input", () => this.commit());
    return field;
  }
  private button(name: string, label: string, click: () => void): HTMLButtonElement {
    const button = this.element("button", "cm-search-icon");
    button.type = "button";
    button.name = name;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", click);
    return button;
  }
  private iconButton(name: string, label: string, glyph: keyof typeof iconPaths, click: () => void, shortcut?: string): HTMLButtonElement {
    const button = this.button(name, label, click);
    if (shortcut) button.title = `${label} (${shortcut})`;
    button.append(icon(this.doc, glyph));
    return button;
  }
  private commit(options: Partial<Pick<SearchQuery, "caseSensitive" | "regexp" | "wholeWord">> = {}): void {
    const { caseSensitive, regexp, wholeWord } = { ...this.query, ...options };
    // Regexp mode keeps CodeMirror's replacement escapes and capture groups.
    const query = new SearchQuery({ caseSensitive, regexp, wholeWord, literal: !regexp,
      search: this.searchField.value, replace: this.replaceField.value });
    if (!query.eq(this.query) || query.literal !== this.query.literal) this.view.dispatch({ effects: setSearchQuery.of(query) });
  }
  private refresh(): void {
    const { state } = this.view;
    const { query, flexibleWhitespace } = state.field(editorSearchState);
    this.query = query;
    if (this.searchField.value !== this.query.search) this.searchField.value = this.query.search;
    if (this.replaceField.value !== this.query.replace) this.replaceField.value = this.query.replace;
    this.options.forEach((button, index) => button.setAttribute("aria-pressed", String(this.query[(["caseSensitive", "regexp", "wholeWord"] as const)[index]!])));
    this.whitespaceOption.disabled = query.regexp;
    this.whitespaceOption.setAttribute("aria-pressed", String(flexibleWhitespace && !query.regexp));
    const matches = displayedSearchMatches(this.view);
    const count = matches?.length ?? 0;
    const pending = !matches && query.valid && !!query.search;
    const error = !pending && !!this.query.search && (!this.query.valid || !count);
    this.searchBox.classList.toggle("cm-search-error", error);
    this.searchField.setAttribute("aria-invalid", String(error));
    const current = matches ? matches.selected(state.selection.main) + 1 : 0;
    this.status.textContent = !this.query.search ? "" : !this.query.valid ? this.t("editor.search.invalidQuery")
      : pending ? "…" : !count ? this.t("editor.search.noMatches") : `${current} / ${count}`;
    this.status.setAttribute("aria-label", !count ? this.status.textContent
      : `${this.t("editor.search.currentMatch")} ${current}, ${this.t("editor.search.matchCount", { count })}`);
    this.actions.forEach(button => { button.disabled = !pending && !count; });
    const unchanged = isUnchangedSearchReplacement(query, flexibleWhitespace);
    this.replaceActions.forEach(button => { button.disabled = (!pending && !matches?.replaceable) || unchanged || state.readOnly; });
    const skipped = count - (matches?.replaceable ?? 0);
    this.replaceHint.hidden = !skipped;
    const message = skipped ? this.t("editor.search.partialMatches", { count: skipped }) : "";
    if (this.replaceHint.textContent !== message) this.replaceHint.textContent = message;
  }
  private updateEditability(): void {
    const readOnly = this.view.state.readOnly;
    const focused = this.view.root.activeElement;
    if (readOnly && (focused === this.toggleReplace || this.replaceRow.contains(focused))) this.searchField.focus();
    this.toggleReplace.hidden = readOnly;
    this.replaceField.disabled = readOnly;
    this.showReplace(!readOnly && this.replaceExpanded);
  }
  private showReplace(show: boolean): void {
    this.replaceRow.hidden = !show;
    this.toggleReplace.replaceChildren(icon(this.doc, show ? "foldVertical" : "unfoldVertical"));
    this.toggleReplace.setAttribute("aria-expanded", String(show));
    this.toggleReplace.title = this.t(show ? "editor.search.hideReplace" : "editor.search.showReplace");
    this.toggleReplace.setAttribute("aria-label", this.toggleReplace.title);
    this.view.requestMeasure();
  }
  private keydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (runScopeHandlers(this.view, event, "search-panel")) event.preventDefault();
    else if (event.key === "Enter" && event.target === this.searchField) {
      event.preventDefault(); navigateEditorSearch(this.view, !event.shiftKey);
    } else if (event.key === "Enter" && event.target === this.replaceField) {
      event.preventDefault(); if (!this.replaceActions[0]!.disabled) replaceEditorSearchMatch(this.view);
    }
  };
}
