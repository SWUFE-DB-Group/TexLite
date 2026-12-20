import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { editorSearchState, displayedSearchMatches, type EditorSearchMatches } from "./editorSearch";

/** Native scrollbars cannot host markers consistently across browsers. Keep a
 * decorative overview immediately beside the scrollbar, outside scrolled text. */
export class SearchOverview {
  readonly dom: HTMLDivElement;
  private matches: EditorSearchMatches | null = null;
  private pending = false;
  private geometry = "";
  private destroyed = false;

  constructor(private readonly view: EditorView) {
    this.dom = view.dom.ownerDocument.createElement("div");
    this.dom.className = "cm-search-overview";
    this.dom.setAttribute("aria-hidden", "true");
    this.dom.hidden = true;
    view.dom.append(this.dom);
    this.refresh();
  }

  update(update: ViewUpdate): void {
    const changed = this.refresh();
    if (!changed && this.matches && update.geometryChanged) this.measure();
  }

  destroy(): void { this.destroyed = true; this.dom.remove(); }

  private refresh(): boolean {
    const state = this.view.state;
    const { open } = state.field(editorSearchState);
    const matches = open ? displayedSearchMatches(this.view) : null;
    const pending = open && !matches;
    if (matches === this.matches && pending === this.pending) return false;
    this.pending = pending;
    this.geometry = "";
    this.matches = matches;
    this.measure();
    return true;
  }

  private measure(): void {
    this.view.requestMeasure({
      key: this,
      read: () => {
        if (this.destroyed || !this.matches?.lineStarts.length) return null;
        const scroller = this.view.scrollDOM;
        const height = scroller.clientHeight;
        const scrollHeight = scroller.scrollHeight;
        if (!height || !scrollHeight) return null;
        const editor = this.view.dom.getBoundingClientRect();
        const rect = scroller.getBoundingClientRect();
        const padding = this.view.documentPadding.top;
        const geometry = [height, scrollHeight, scroller.clientWidth, padding, editor.top - rect.top, editor.right - rect.right, rect.width].join("/");
        if (geometry === this.geometry) return;
        const positions = new Set<number>();
        const starts = this.matches.lineStarts;
        for (let i = 0; i < starts.length;) {
          const y = this.view.lineBlockAt(starts[i++]).top + padding;
          const top = Math.max(0, Math.min(height - 2, Math.floor(y / scrollHeight * height / 2) * 2));
          positions.add(top);
          if (top >= height - 2) break;
          // Jump past every line in this two-pixel bin, including folded
          // blocks. Sparse queries only need the forward geometry lookup.
          if (starts.length > height / 2) {
            const boundary = (top + 2) * scrollHeight / height - padding;
            const last = this.view.lineBlockAtHeight(boundary - 0.0001).to;
            let hi = starts.length;
            while (i < hi) {
              const mid = (i + hi) >>> 1;
              if (starts[mid] <= last) i = mid + 1;
              else hi = mid;
            }
          }
        }
        // Overlay scrollbars (Safari/touch devices) do not reduce clientWidth.
        const scrollbar = Math.max(6, rect.width - scroller.clientWidth);
        return { geometry, top: rect.top - editor.top, right: Math.max(0, editor.right - rect.right + scrollbar), height, positions };
      },
      write: (layout) => {
        if (this.destroyed || layout === undefined) return;
        this.dom.hidden = !layout;
        if (!layout) {
          this.geometry = "";
          // Retain hidden markers across a burst of edits for the next index.
          if (!this.pending) this.dom.replaceChildren();
          return;
        }
        this.geometry = layout.geometry;
        Object.assign(this.dom.style, { top: `${layout.top}px`, right: `${layout.right}px`, height: `${layout.height}px` });
        let index = 0;
        for (const top of layout.positions) {
          let marker = this.dom.children[index++] as HTMLElement | undefined;
          if (!marker) {
            marker = this.dom.ownerDocument.createElement("span");
            marker.className = "cm-search-overview-mark";
            this.dom.append(marker);
          }
          if (marker.style.top !== `${top}px`) marker.style.top = `${top}px`;
        }
        while (this.dom.childElementCount > index) this.dom.lastElementChild!.remove();
      }
    });
  }
}

export const editorSearchOverview = ViewPlugin.fromClass(SearchOverview);
