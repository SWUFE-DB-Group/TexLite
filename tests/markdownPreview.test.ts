// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../src/client/i18n";
import MarkdownPreview, { type MarkdownPreviewHandle } from "../src/client/workspace/MarkdownPreview";
import { displayedPreviewSurface, headingSlugs, isMarkdownPath, resolveMarkdownTarget } from "../src/client/workspace/markdownPreviewUtils";
import { useMarkdownPreviewPreference } from "../src/client/workspace/useMarkdownPreviewPreference";

describe("Markdown preview helpers", () => {
  it("recognizes Markdown files by extension", () => {
    expect(["README.md", "docs/Guide.MARKDOWN", "notes.mdown", "a.mkdn"].every(isMarkdownPath)).toBe(true);
    expect(["main.tex", "README", "md", "notes.md.bak"].some(isMarkdownPath)).toBe(false);
  });

  it("shows the Markdown preview only for an active Markdown file that prefers it, and never over diagnostics", () => {
    expect(displayedPreviewSurface("pdf", true, true)).toBe("markdown");
    expect(displayedPreviewSurface("pdf", true, false)).toBe("pdf");
    expect(displayedPreviewSurface("pdf", false, true)).toBe("pdf");
    expect(displayedPreviewSurface("diagnostics", true, true)).toBe("diagnostics");
  });

  it("resolves links from the file's folder or the project root and rejects paths leaving the project", () => {
    expect(resolveMarkdownTarget("docs/guide.md", "images/plot%20one.png?raw=1#x")).toEqual({ kind: "project", path: "docs/images/plot one.png" });
    expect(resolveMarkdownTarget("docs/guide.md", "../main.tex")).toEqual({ kind: "project", path: "main.tex" });
    expect(resolveMarkdownTarget("docs/guide.md", "/figures/a.pdf")).toEqual({ kind: "project", path: "figures/a.pdf" });
    expect(resolveMarkdownTarget("README.md", "./")).toEqual({ kind: "invalid" });
    expect(resolveMarkdownTarget("docs/guide.md", "../../etc/passwd")).toEqual({ kind: "invalid" });
    expect(resolveMarkdownTarget("README.md", "#Getting-Started")).toEqual({ kind: "anchor", id: "Getting-Started" });
    for (const url of ["https://example.org", "mailto:a@example.org", "//cdn.example.org/x.png"]) {
      expect(resolveMarkdownTarget("README.md", url)).toEqual({ kind: "external" });
    }
  });

  it("builds GitHub-style heading ids with suffixes for repeats", () => {
    expect(headingSlugs(["Getting Started!", "API & CLI", "Getting Started", "中文 标题"]))
      .toEqual(["getting-started", "api--cli", "getting-started-1", "中文-标题"]);
  });
});

describe("Markdown preview", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    await i18n.changeLanguage("en");
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const source = [
    "# Title",              // 1
    "",
    "See [setup](setup.md), [site](https://example.org) and [up](../../x.md).", // 3
    "",
    "![plot](figs/plot.png) ![remote](https://example.org/a.png)", // 5
    "",
    "<script>window.compromised = true</script>", // 7
    "",
    "- item $x^2$", // 9
    "",
    "$$", // 11
    "a = b",
    "$$"
  ].join("\n");

  async function render(props: Partial<Parameters<typeof MarkdownPreview>[0]> = {}) {
    const handlers = { onOpenPath: vi.fn(), onJumpToLine: vi.fn() };
    const ref = createRef<MarkdownPreviewHandle>();
    await act(async () => root.render(createElement(MarkdownPreview, { ref, projectId: "paper", path: "docs/README.md", source, ...handlers, ...props })));
    return { ...handlers, ref };
  }

  it("renders standard italic, bold, and combined Markdown emphasis", async () => {
    await render({ source: "Plain *斜体* and _italic_; **bold**, __粗体__, ***bold italic***, and `**literal**`." });
    const paragraph = host.querySelector(".workspace-markdown p")!;
    expect([...paragraph.querySelectorAll("em")].map((node) => node.textContent)).toEqual(["斜体", "italic", "bold italic"]);
    expect([...paragraph.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["bold", "粗体", "bold italic"]);
    expect(paragraph.querySelector("em > strong, strong > em")?.textContent).toBe("bold italic");
    expect(paragraph.querySelector("code")?.textContent).toBe("**literal**");
  });

  it("renders project images and links inside the project, external links in a new tab, and no raw HTML", async () => {
    const { onOpenPath } = await render();
    const images = [...host.querySelectorAll("img")].map((image) => image.getAttribute("src"));
    expect(images).toEqual(["/api/projects/paper/file/raw?path=docs%2Ffigs%2Fplot.png", "https://example.org/a.png"]);
    const setup = host.querySelector<HTMLAnchorElement>("a[href*='setup.md']")!;
    expect(setup.getAttribute("href")).toBe("/api/projects/paper/file/raw?path=docs%2Fsetup.md");
    await act(async () => setup.click());
    expect(onOpenPath).toHaveBeenCalledWith("docs/setup.md");
    expect(host.querySelector("a[href='https://example.org']")?.getAttribute("target")).toBe("_blank");
    expect([...host.querySelectorAll("a")].find((link) => link.textContent === "up")?.hasAttribute("href")).toBe(false);
    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector(".markdown-equation .katex-display")).not.toBeNull();
  });

  it("maps blocks to source lines for double-click, the visible position, and revealing the cursor", async () => {
    const { onJumpToLine, ref } = await render();
    const lines = [...host.querySelectorAll("[data-source-line]")].map((block) => [block.tagName, block.getAttribute("data-source-line")]);
    expect(lines).toEqual([["H1", "1"], ["P", "3"], ["P", "5"], ["LI", "9"], ["DIV", "11"]]);
    const item = host.querySelector("li")!;
    await act(async () => item.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onJumpToLine).toHaveBeenCalledWith(9);

    // The block at the top of the scrolled viewport is the visible position.
    const scroller = host.querySelector<HTMLElement>(".markdown-preview")!;
    const tops = new Map<Element, number>([[scroller, 100], ...[...host.querySelectorAll("[data-source-line]")].map((block, index) => [block, 40 + index * 50] as [Element, number])]);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: tops.get(this) ?? 0 } as DOMRect;
    });
    expect(ref.current?.visibleLine()).toBe(3);

    await render({ reveal: { line: 10, nonce: 1 } });
    expect(item.classList.contains("markdown-source-target")).toBe(true);
    expect(scroller.scrollTop).toBe(tops.get(item)! - 100 - 16);
  });

  it("reveals newly appended Markdown lines only after the updated source has rendered and keeps highlight cleanup intact", async () => {
    vi.useFakeTimers();
    try {
      const initial = "# Title\n\nIntro paragraph.";
      await render({ source: initial });
      const scroller = host.querySelector<HTMLElement>(".markdown-preview")!;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this === scroller) return { top: 100 } as DOMRect;
        const line = Number(this.getAttribute("data-source-line") ?? "0");
        return { top: 100 + line * 40 } as DOMRect;
      });

      const updated = `${initial}\n\n## Added heading\n\nNewly typed line.`;
      await render({ source: updated, reveal: { line: 7, nonce: 1 } });
      const addedParagraph = host.querySelector<HTMLElement>('[data-source-line="7"]')!;
      expect(addedParagraph.textContent).toBe("Newly typed line.");
      expect(addedParagraph.classList.contains("markdown-source-target")).toBe(true);
      expect(scroller.scrollTop).toBe(100 + 7 * 40 - 100 - 16);

      // Subsequent typing must neither re-scroll nor drop the highlight cleanup timer.
      scroller.scrollTop = 42;
      await render({ source: `${updated}\n\nMore typing.`, reveal: { line: 7, nonce: 1 } });
      expect(scroller.scrollTop).toBe(42);
      await act(async () => { vi.advanceTimersByTime(1_600); });
      expect(host.querySelector('[data-source-line="7"]')?.classList.contains("markdown-source-target")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders five GitHub alerts without losing Markdown or source navigation", async () => {
    const { onJumpToLine } = await render({ source: [
      "> [!NOTE]", "> See **this** [file](setup.md).", ">", "> - One item", "",
      "> [!TIP]  ", "> **Tip body**", "",
      "> [!IMPORTANT]", "> Important body", "",
      "> [!WARNING]", "> Warning body", "",
      "> [!CAUTION]", ">", "> Caution body"
    ].join("\r\n") });
    const alerts = [...host.querySelectorAll(".markdown-alert")];
    expect(alerts.map((alert) => alert.querySelector(".markdown-alert-title")?.textContent))
      .toEqual(["Note", "Tip", "Important", "Warning", "Caution"]);
    expect(alerts.map((alert) => alert.getAttribute("data-source-line"))).toEqual(["1", "6", "9", "12", "15"]);
    expect(alerts[0].querySelector("a")?.getAttribute("href")).toBe("/api/projects/paper/file/raw?path=docs%2Fsetup.md");
    expect(alerts[0].querySelector("li")?.textContent).toBe("One item");
    expect(alerts[1].querySelector("br")).toBeNull();
    expect(alerts[4].querySelector("p[data-source-line='17']")?.textContent).toBe("Caution body");
    expect(host.textContent).not.toContain("[!NOTE]");
    await act(async () => alerts[0].querySelector("strong")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onJumpToLine).toHaveBeenCalledWith(2);
  });

  it("leaves unknown, inline, escaped and nested markers as plain Markdown", async () => {
    await render({ source: [
      "> [!OTHER]", "> Plain quote", "", "> [!NOTE] Not a marker line", "",
      "> \\[!TIP]", "> Escaped marker", "", "> &#91;!CAUTION]", "> Encoded marker", "",
      "> > [!WARNING]", "> > Nested quote", "", "```md", "> [!IMPORTANT]", "```"
    ].join("\n") });
    expect(host.querySelector(".markdown-alert")).toBeNull();
    expect(host.querySelectorAll("blockquote")).toHaveLength(6);
    expect(host.querySelector("pre code")?.textContent).toBe("> [!IMPORTANT]\n");
  });

  it("renders Mermaid diagrams and keeps the fence's source navigation", async () => {
    const { onJumpToLine } = await render({ source: "# Workflow\n\n```mermaid\nflowchart LR\n  A[Draft] --> B[Review]\n```" });
    await act(async () => vi.dynamicImportSettled());
    const svg = host.querySelector(".markdown-mermaid svg")!;
    expect(svg.textContent).toContain("Draft");
    expect(svg.closest("[data-source-line]")?.getAttribute("data-source-line")).toBe("3");
    await act(async () => svg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onJumpToLine).toHaveBeenCalledWith(3);
  });

  it("shows an empty state for a blank file", async () => {
    await render({ source: "  \n" });
    expect(host.textContent).toContain("This Markdown file is empty.");
    expect(host.querySelector(".markdown-outline-trigger")).toBeNull();
  });

  it("follows rendered headings, highlights the section while scrolling, and jumps to the exact repeated heading", async () => {
    const { onJumpToLine } = await render({ source: "Title\n=====\n\n## Part **one**\n\n```md\n## Not a heading\n```\n\n## Part one" });
    const scroller = host.querySelector<HTMLElement>(".markdown-preview")!;
    const trigger = host.querySelector<HTMLButtonElement>(".markdown-outline-trigger")!;
    const headings = [...scroller.querySelectorAll("h1, h2")];
    const positions = [124, 250, 500];
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { top: this === scroller ? 100 : (positions[headings.indexOf(this)] ?? 100) - scroller.scrollTop } as DOMRect;
    });
    let frame: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { frame = callback; return 1; });
    const items = () => [...host.querySelectorAll<HTMLButtonElement>(".markdown-outline-item")];
    await act(async () => {
      scroller.scrollTop = 130;
      scroller.dispatchEvent(new Event("scroll"));
      frame?.(0);
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => trigger.click());
    expect(items().map((item) => item.textContent)).toEqual(["Title", "Part one", "Part one"]);
    expect(items()[1].getAttribute("aria-current")).toBe("location");
    expect(document.activeElement).toBe(items()[1]);
    await act(async () => items()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(items()[2]);
    await act(async () => items()[2].click());
    expect(scroller.scrollTop).toBe(500 - 100 - 16);
    expect(items()).toHaveLength(0);
    expect(document.activeElement).toBe(trigger);
    expect(onJumpToLine).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    expect(items()[2].getAttribute("aria-current")).toBe("location");

    await render({ source: "An edit removed all headings." });
    expect(host.querySelector(".markdown-outline-trigger")).toBeNull();
    expect(host.querySelector(".markdown-outline-panel")).toBeNull();
  });

  it("opens on mouse hover without moving focus and can pin or dismiss with click and Escape", async () => {
    await render();
    const trigger = host.querySelector<HTMLButtonElement>(".markdown-outline-trigger")!;
    const preview = host.querySelector<HTMLElement>(".markdown-preview")!;
    const panel = () => host.querySelector<HTMLElement>(".markdown-outline-panel");
    preview.focus();
    vi.useFakeTimers();
    try {
      const pointer = (node: Element, type: string, options: PointerEventInit = {}) => node.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", ...options }));
      await act(async () => { pointer(trigger, "pointerover", { pointerType: "touch" }); await vi.advanceTimersByTimeAsync(200); });
      expect(panel()).toBeNull();
      await act(async () => { pointer(trigger, "pointerover"); await vi.advanceTimersByTimeAsync(125); });
      expect(panel()).not.toBeNull();
      expect(document.activeElement).toBe(preview);

      // Crossing the gap from the trigger to the card does not close it.
      await act(async () => { pointer(trigger, "pointerout", { relatedTarget: preview }); await vi.advanceTimersByTimeAsync(80); });
      await act(async () => { pointer(preview, "pointerout", { relatedTarget: panel()! }); await vi.advanceTimersByTimeAsync(200); });
      expect(panel()).not.toBeNull();
      await act(async () => trigger.click());
      expect(panel()!.contains(document.activeElement)).toBe(true);
      await act(async () => { pointer(panel()!, "pointerout", { relatedTarget: preview }); await vi.advanceTimersByTimeAsync(200); });
      expect(panel()).not.toBeNull();
      await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(trigger);

      await act(async () => trigger.click());
      await act(async () => pointer(preview, "pointerdown"));
      expect(panel()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("remembers per project in this browser whether Markdown files open in the preview", async () => {
    let current: ReturnType<typeof useMarkdownPreviewPreference>;
    function Probe({ projectId }: { projectId: string }) { current = useMarkdownPreviewPreference("alice", projectId); return null; }
    await act(async () => root.render(createElement(Probe, { projectId: "a" })));
    expect(current![0]).toBe(true);
    await act(async () => current[1](false));
    await act(async () => root.render(createElement(Probe, { projectId: "b" })));
    expect(current![0]).toBe(true);
    await act(async () => root.render(createElement(Probe, { projectId: "a" })));
    expect(current![0]).toBe(false);
  });
});
