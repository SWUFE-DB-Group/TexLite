// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../src/client/api";
import { HistoryDialog } from "../src/client/HistoryDialog";
import i18n from "../src/client/i18n";
import type { HistoryVersion, Project } from "../src/client/types";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

it("opens snapshot diffs in-app and returns to the same comparison with focus and scroll restored", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const project = { id: "paper", permission: "read" } as Project;
  const version: HistoryVersion = { id: "snapshot", snapshotHash: "hash", reason: "autosave", label: null,
    author: null, hasAgent: false, createdAt: "2026-01-01T12:00:00Z", changedPaths: ["main.tex"], fileCount: 1, totalSize: 3 };
  const onOpenChange = vi.fn();
  const browserFullscreen = vi.fn(async () => undefined);
  try {
    await i18n.changeLanguage("en");
    vi.mocked(api).mockImplementation(async (url) => {
      if (url.includes("/history?")) return { versions: [version], stats: null, nextCursor: null } as never;
      if (url.includes("/file?")) return { path: "main.tex", historical: "Saved", comparison: url.includes("against=") ? "Previous" : "Current",
        historicalExists: true, comparisonExists: true, against: url.includes("against=") ? "__previous__" : "current", previousVersion: null } as never;
      return { version, settings: { mainFile: "main.tex", engine: "pdflatex", latexmkrc: null }, files: [{ path: "main.tex", size: 3 }] } as never;
    });
    await act(async () => root.render(createElement(HistoryDialog, { open: true, project, onOpenChange, onBeforeMutation: async () => true })));
    const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
    const preview = () => document.querySelector<HTMLPreElement>(".history-git-diff")!;
    Object.assign(document.querySelector(".history-comparison")!, { requestFullscreen: browserFullscreen });
    const expand = button(".history-comparison .git-diff-fullscreen");
    preview().scrollTop = 28;
    await act(async () => expand.click());
    const reader = document.querySelector('.history-diff-reader.dialog-fullscreen[role="dialog"]')!;
    expect(reader.querySelector("h2")?.textContent).toBe("main.tex");
    expect(browserFullscreen).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".history-git-diff")).toHaveLength(1);
    expect(preview().scrollTop).toBe(28);
    await act(async () => button(`.history-diff-reader button[aria-label="${i18n.t("git.diffFontIncrease")}"]`).click());
    expect(preview().style.fontSize).toBe("12px");
    await act(async () => button(".history-diff-reader .history-mode-toggle button:last-child").click());
    expect(preview().textContent).toContain("+Current");
    preview().scrollTop = 45;
    await act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(reader.isConnected).toBe(false);
    expect(document.querySelector(".history-dialog-modal")).not.toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(expand);
    expect(preview().textContent).toContain("+Current");
    expect(preview().style.fontSize).toBe("12px");
    expect(preview().scrollTop).toBe(45);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
