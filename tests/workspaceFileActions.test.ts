// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceFilePanel, type WorkspaceFilePanelProps } from "../src/client/workspace/WorkspaceFilePanel";
import { createSourceCursorStore } from "../src/client/workspace/sourceCursorStore";
import i18n from "../src/client/i18n";
import { api } from "../src/client/api";
import { prepareDrawioEditor } from "../src/client/workspace/drawioLoader";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/workspace/drawioLoader", () => ({ prepareDrawioEditor: vi.fn() }));

vi.mock("react-resizable-panels", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-resizable-panels")>(),
  Group: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Separator: () => null,
  Panel: ({ children }: { children: ReactNode }) => createElement("section", null, children)
}));

const copyPath = vi.fn(async () => {});
const setDeleteEntry = vi.fn();

function panelProps(readOnly: boolean): WorkspaceFilePanelProps {
  const noop = () => {};
  const asyncNoop = async () => {};
  const props: WorkspaceFilePanelProps = {
    project: { id: "paper", ownerId: "owner", name: "Paper", mainFile: "main.tex", lastModifiedBy: null,
      latexmkrc: null, engine: "pdflatex", icon: null, chktexEnabled: false, permission: readOnly ? "read" : "owner",
      tags: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" },
    filesPanel: { current: null }, visibleEntries: [
      { path: "data", type: "directory" }, { path: "main.tex", type: "file" }, { path: "data/论文 & notes.txt", type: "file" }
    ], activeFile: "main.tex", activeMainFile: "main.tex", selectedFile: "main.tex", selectedFolder: null,
    expandedFolders: new Set(["data"]), fileDragActive: false, uploadingFiles: false, uploadFeedback: null,
    readOnly,
    editorFontSize: 14, outline: [], sourceCursorStore: createSourceCursorStore(), wordCountBusy: false,
    hasSelection: false, uploadInput: { current: null },
    setSelectedFolder: noop, setExpandedFolders: noop, setMoveEntry: noop, setMoveName: noop,
    setMoveDestination: noop, setDeleteEntry, setFileDialogError: noop, setNewFolderName: noop,
    setNewFolderOpen: noop, setNewFilePath: noop, setNewFileOpen: noop, tikzGalleryEnabled: true, setTikzGalleryOpen: noop, setQuickOpen: noop,
    setFileDragActive: noop, dismissUploadFeedback: noop, setFilesCollapsed: noop, onError: noop,
    uploadFiles: asyncNoop, refreshFiles: noop, upload: asyncNoop, openFile: noop, movePathToFolder: asyncNoop, copyPath,
    jumpToSource: noop, syncSourceToPdf: asyncNoop, onWordCount: noop
  };
  return props;
}

function render(readOnly = false): string {
  return renderToStaticMarkup(createElement(WorkspaceFilePanel, panelProps(readOnly)));
}

async function openMenu(readOnly: boolean, fileName: string, pdf = false, phone = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = panelProps(readOnly);
  if (pdf) props.visibleEntries.push({ path: `data/${fileName}`, type: "file" });
  if (phone) props.phoneDrawer = { open: true, onClose: vi.fn() };
  await act(async () => root.render(createElement(WorkspaceFilePanel, props)));
  const trigger = document.querySelector<HTMLButtonElement>(`[aria-label="${i18n.t("editor.fileActions", { name: fileName })}"]`)!;
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
  return items;
}
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  copyPath.mockClear();
  vi.mocked(prepareDrawioEditor).mockClear();
  setDeleteEntry.mockClear();
  vi.mocked(api).mockReset();
  vi.unstubAllGlobals();
});

describe("file tree row actions", () => {
  it("updates a new file's displayed byte count from a save without refreshing the tree", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), props = panelProps(false);
    const refresh = vi.fn();
    props.refreshFiles = refresh;
    props.visibleEntries = [{ path: "tab.tex", type: "file", size: 0, mtimeMs: 1 }];
    cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
    const show = () => act(async () => root.render(createElement(WorkspaceFilePanel, props)));
    await show();
    await act(async () => host.querySelector(".file-tools-more")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const sizes = document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')!;
    await act(async () => sizes.click());
    const size = () => host.querySelector(".file-entry-size")?.textContent;
    expect(size()).toBe("0 B");
    props.persistedSourceSizes = new Map([["tab.tex", { path: "tab.tex", size: 19, mtimeMs: 2 }]]);
    await show();
    expect(size()).toBe("19 B");
    props.visibleEntries = [{ path: "tab.tex", type: "file", size: 7, mtimeMs: 3 }];
    await show();
    expect(size()).toBe("7 B");
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([null, "assets/diagrams"])("creates diagrams in the selected folder (%s), defaulting to figures/", async (selectedFolder) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), props = panelProps(false);
    props.selectedFolder = selectedFolder;
    props.setNewFilePath = vi.fn(); props.setNewFileOpen = vi.fn();
    cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
    await act(async () => root.render(createElement(WorkspaceFilePanel, props)));
    await act(async () => host.querySelector<HTMLButtonElement>(".file-tools-more")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === i18n.t("drawio.new"))!;
    await act(async () => item.click());
    expect(props.setNewFilePath).toHaveBeenCalledWith(`${selectedFolder ?? "figures"}/diagram.drawio`);
    expect(props.setNewFileOpen).toHaveBeenCalledWith(true);
  });

  it("prepares diagrams on pointer, keyboard or touch intent, but not when merely listing files", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host), props = panelProps(false);
    props.visibleEntries.push({ path: "flow.drawio", type: "file", size: 100 });
    await act(async () => root.render(createElement(WorkspaceFilePanel, props)));
    cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
    expect(prepareDrawioEditor).not.toHaveBeenCalled();
    const row = (path: string) => [...host.querySelectorAll<HTMLButtonElement>(".file-entry-main")].find((button) => button.textContent?.includes(path))!;
    await act(async () => row("main.tex").dispatchEvent(new Event("pointerover", { bubbles: true })));
    expect(prepareDrawioEditor).not.toHaveBeenCalled();
    for (const type of ["pointerover", "focusin", "pointerdown"]) {
      await act(async () => row("flow.drawio").dispatchEvent(new Event(type, { bubbles: true })));
    }
    expect(prepareDrawioEditor).toHaveBeenCalledTimes(3);
  });

  it("lets file and folder move tooltips follow the workspace preference", () => {
    const moveButtons = [...render().matchAll(/<button\b[^>]*>.*?<\/button>/g)]
      .map(([button]) => button).filter((button) => button.includes("lucide-move"));
    expect(moveButtons).toHaveLength(3);
    for (const button of moveButtons) {
      expect(button).not.toContain("data-texlite-tooltip-always");
      expect(button).toContain(`title="${i18n.t("editor.move")}"`);
      expect(button).toContain(`aria-label="${i18n.t("editor.move")}"`);
    }
  });

  it("keeps move on the row and puts download, copy and delete in each file's menu", async () => {
    const rows = [...render().matchAll(/<div class="file-entry(?: [^"]*)?"[^>]*>(.*?)<\/div>/g)].map((match) => match[1]);
    expect(rows).toHaveLength(3);
    // Folders keep their own move and delete buttons and have no menu.
    expect(rows[0]).not.toContain("lucide-ellipsis");
    for (const row of rows.slice(1)) {
      expect(row.indexOf("lucide-move")).toBeLessThan(row.indexOf("lucide-ellipsis"));
      expect(row).not.toContain("lucide-download");
      expect(row).not.toContain("lucide-trash");
    }
    const items = await openMenu(false, "论文 & notes.txt");
    expect(items.map((item) => item.textContent)).toEqual([i18n.t("editor.downloadResource"), i18n.t("editor.copyFile"), i18n.t("editor.deleteFile")]);
    const download = items[0] as HTMLAnchorElement;
    expect(download.getAttribute("href")).toBe(`/api/projects/paper/file/raw?path=${encodeURIComponent("data/论文 & notes.txt")}&download=1`);
    expect(download.getAttribute("download")).toBe("论文 & notes.txt");
    await act(async () => items[1].click());
    expect(copyPath).toHaveBeenCalledExactlyOnceWith({ path: "data/论文 & notes.txt", type: "file" });
    const again = await openMenu(false, "论文 & notes.txt");
    await act(async () => again.at(-1)!.click());
    expect(setDeleteEntry).toHaveBeenCalledExactlyOnceWith({ path: "data/论文 & notes.txt", type: "file" });
  });

  it("offers the main document no delete and read-only members only a download", async () => {
    expect((await openMenu(false, "main.tex")).map((item) => item.textContent)).toEqual([i18n.t("editor.downloadResource"), i18n.t("editor.copyFile")]);
    await cleanups.pop()!();
    const html = render(true);
    expect(html).not.toContain("lucide-move");
    expect(html).not.toContain("lucide-trash");
    expect((await openMenu(true, "main.tex")).map((item) => item.textContent)).toEqual([i18n.t("editor.downloadResource")]);
  });

  it.each([false, true])("opens named PDF font diagnostics for read-only members (phone: %s)", async (phone) => {
    vi.mocked(api).mockResolvedValue({ fonts: [], hasWarnings: false });
    const items = await openMenu(true, "字体.PDF", true, phone);
    expect(items.map((item) => item.textContent)).toEqual([i18n.t("editor.downloadResource"), i18n.t("editor.pdfFonts.inspect")]);
    expect(api).not.toHaveBeenCalled();
    await act(async () => items[1].click());
    const dialog = document.querySelector(".pdf-fonts-dialog")!;
    expect(dialog.querySelector("h2")?.textContent).toBe(i18n.t("editor.pdfFonts.fileTitle", { file: "data/字体.PDF" }));
    expect(api).toHaveBeenCalledTimes(1);
    const signal = vi.mocked(api).mock.calls[0][1]!.signal!;
    await act(async () => dialog.querySelector<HTMLButtonElement>(".dialog-close")!.click());
    expect(document.querySelector(".pdf-fonts-dialog")).toBeNull();
    expect(signal.aborted).toBe(true);
  });
});
