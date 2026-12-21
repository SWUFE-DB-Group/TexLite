// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/client/api";
import type { FileEntry, SiteConfig } from "../src/client/types";
import { useProjectFiles } from "../src/client/workspace/useProjectFiles";
import { NewFileDialog } from "../src/client/workspace/NewFileDialog";
import { createSourceCursorMemory, type SourceCursorMemory } from "../src/client/workspace/sourceCursorMemory";
import { prepareDrawioEditor } from "../src/client/workspace/drawioLoader";
import { DRAWIO_LOCK_HEADER, EMPTY_DRAWIO } from "../src/shared/drawio";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/workspace/drawioLoader", () => ({ prepareDrawioEditor: vi.fn() }));

const site = { maxUploadSizeMB: 50, maxCollaborativeFileSizeMB: 5 } as SiteConfig;
const text: FileEntry = { path: "notes.txt", type: "file", size: 100 };
let files: ReturnType<typeof useProjectFiles>;
let root: Root;
let host: HTMLDivElement;
let unmounted: boolean;
let cursorMemory: SourceCursorMemory;
const onError = vi.fn();
const onActiveFile = vi.fn();
const onDrawioOpen = vi.fn();
const beforeOpenFile = vi.fn(async () => true);
const getDrawioLockToken = vi.fn<() => string | undefined>();

const save = vi.fn(async () => true);
function Harness({ initial = "main.tex", openTabs, dirty = false }: { initial?: string; openTabs?: string[]; dirty?: boolean }) {
  const [activeFile, setActiveFile] = useState(initial);
  files = useProjectFiles({ projectId: "project", site, activeFile, openTabs, dirty, save,
    onPathMoved: cursorMemory.move, onPathDeleted: cursorMemory.remove,
    onError, onProject: vi.fn(), beforeOpenFile, getDrawioLockToken, onDrawioOpen, onActiveFile: (value) => { onActiveFile(value); setActiveFile(value); }, onActiveMainFile: vi.fn() });
  return files.newFileKind ? createElement(NewFileDialog, {
    kind: files.newFileKind, path: files.newFilePath, error: files.fileDialogError,
    onPathChange: files.setNewFilePath, onClose: files.closeNewFile, onCreate: files.createFile
  }) : null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  cursorMemory = createSourceCursorMemory("file-tests", "project");
  vi.mocked(api).mockReset(); onError.mockReset(); onActiveFile.mockReset(); onDrawioOpen.mockReset();
  save.mockReset().mockResolvedValue(true);
  beforeOpenFile.mockReset().mockResolvedValue(true);
  getDrawioLockToken.mockReset();
  vi.mocked(prepareDrawioEditor).mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); unmounted = false;
  await act(async () => root.render(createElement(Harness)));
});
afterEach(async () => {
  if (!unmounted) await act(async () => root.unmount());
  cursorMemory.flush();
  host.remove(); vi.unstubAllGlobals();
});

describe("creating project files", () => {
  it("applies a suggested suffix to the current name and submits a manually edited path", async () => {
    await i18n.changeLanguage("en");
    await act(async () => files.setSelectedFolder("chapters.v2"));
    await act(async () => files.openNewFile("text"));
    const input = document.querySelector<HTMLInputElement>(".new-file-fields input")!;
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".new-file-types button")];
    expect(buttons.map((button) => button.textContent)).toEqual([".tex", ".md", ".bib", ".json", ".txt"]);
    expect(input.value).toBe("chapters.v2/");
    await act(async () => buttons[0].click());
    expect(input.value).toBe("chapters.v2/file.tex");
    expect(document.activeElement).toBe(input);
    expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe("file");
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    await act(async () => buttons[3].click());
    expect(input.value).toBe("chapters.v2/file.json");
    expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe("file");

    async function edit(path: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, path);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await edit("chapters.v2/methods.final.tex");
    await act(async () => buttons[2].click());
    expect(input.value).toBe("chapters.v2/methods.final.bib");
    expect(buttons[2].getAttribute("aria-pressed")).toBe("true");
    await edit("chapters.v2/methods.final.sty");
    expect(document.querySelector('.new-file-types [aria-pressed="true"]')).toBeNull();

    vi.mocked(api).mockResolvedValueOnce({}).mockResolvedValueOnce({ files: [] });
    await act(async () => document.querySelector<HTMLButtonElement>(".dialog-footer .primary")!.click());
    expect(api).toHaveBeenCalledWith("/api/projects/project/file", {
      method: "POST", body: JSON.stringify({ path: "chapters.v2/methods.final.sty", content: "" })
    });
    expect(files.newFileKind).toBeNull();
  });

  it.each([null, "assets/diagrams"])("creates a diagram in %s (defaulting to figures/) without text presets", async (folder) => {
    await act(async () => files.setSelectedFolder(folder));
    await act(async () => files.openNewFile("drawio"));
    const path = `${folder ?? "figures"}/diagram.drawio`;
    expect(document.querySelector<HTMLInputElement>(".new-file-fields input")?.value).toBe(path);
    expect(document.querySelector(".new-file-types")).toBeNull();
    vi.mocked(api).mockResolvedValueOnce({}).mockResolvedValueOnce({ files: [] });
    await act(async () => document.querySelector<HTMLButtonElement>(".dialog-footer .primary")!.click());
    expect(api).toHaveBeenCalledWith("/api/projects/project/file", {
      method: "POST", body: JSON.stringify({ path, content: EMPTY_DRAWIO })
    });
  });
});

describe("opening suffix-classified project files", () => {
  it("moves and clears saved positions only after file operations succeed, including nested paths", async () => {
    const old = cursorMemory.track("draft/chapters/intro.tex");
    old.remember(80, 3, { top: 1500, left: 0 });
    cursorMemory.track("draft/draft.tex").remember(12, 4);
    cursorMemory.track("draft-other/main.tex").remember(7, 1);
    const entry: FileEntry = { path: "draft", type: "directory" };
    await act(async () => { files.setMoveEntry(entry); files.setMoveName("paper"); });
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 503));
    await act(async () => files.movePath());
    expect(cursorMemory.get("draft/chapters/intro.tex")?.line).toBe(80);
    vi.mocked(api).mockResolvedValueOnce({ path: "paper" }).mockResolvedValueOnce({ files: [] }).mockResolvedValueOnce({ project: {} });
    await act(async () => files.movePath());
    old.remember(99, 1); // A late update from the old editor must not restore the old entry.
    expect(cursorMemory.get("draft/chapters/intro.tex")).toBeUndefined();
    expect(cursorMemory.get("paper/chapters/intro.tex")).toEqual({ line: 80, column: 3, viewport: { top: 1500, left: 0 } });
    expect(cursorMemory.get("paper/draft.tex")?.line).toBe(12);

    const active = cursorMemory.track("paper/chapters/intro.tex");
    await act(async () => files.setDeleteEntry({ ...entry, path: "paper" }));
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 503));
    await act(async () => files.removePath());
    expect(cursorMemory.get("paper/chapters/intro.tex")?.line).toBe(80);
    vi.mocked(api).mockResolvedValueOnce({ ok: true });
    await act(async () => files.removePath());
    active.remember(91, 2);
    expect(cursorMemory.get("paper/chapters/intro.tex")).toBeUndefined();
    expect(cursorMemory.get("paper/draft.tex")).toBeUndefined();
    expect(cursorMemory.get("draft-other/main.tex")?.line).toBe(7);
  });

  it("deletes the active diagram with its lease, preserving the editor until deletion succeeds", async () => {
    const diagram: FileEntry = { path: "figures/diagram.drawio", type: "file", size: 100 };
    await act(async () => files.openFile(diagram));
    await act(async () => files.setDeleteEntry(diagram));
    beforeOpenFile.mockClear();
    getDrawioLockToken.mockReturnValue("current-lease");
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 503));
    await act(async () => files.removePath());
    expect(files.drawioPath).toBe(diagram.path);
    expect(files.deleteEntry).toBe(diagram);
    expect(files.fileDialogError).toBeTruthy();

    let finish!: (value: object) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { void files.removePath(); void files.removePath(); });
    expect(api).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenLastCalledWith("/api/projects/project/file?path=figures%2Fdiagram.drawio", {
      method: "DELETE", headers: { [DRAWIO_LOCK_HEADER]: "current-lease" }
    });
    expect(files.deletingPath).toBe(true);
    expect(files.drawioPath).toBe(diagram.path);
    await act(async () => finish({ ok: true }));
    expect(files.drawioPath).toBeNull();
    expect(files.selectedFile).toBe("main.tex");
    expect(files.deleteEntry).toBeNull();
    expect(beforeOpenFile).not.toHaveBeenCalled();
  });

  it("keeps the diagram and its close guard untouched while previewing resources", async () => {
    await act(async () => files.openFile({ path: "diagram.drawio", type: "file", size: 100 }));
    beforeOpenFile.mockClear();
    for (const path of ["figure.pdf", "image.png", "archive.zip", "custom.unknown", "large.txt"]) {
      await act(async () => files.openFile({ path, type: "file", size: path === "large.txt" ? 6 * 1024 * 1024 : 100 }));
      expect(files.drawioPath).toBe("diagram.drawio");
      expect(files.resourcePreview?.path).toBe(path);
      expect(files.selectedFile).toBe(path);
      await act(async () => files.setResourcePreview(null));
      expect(files.drawioPath).toBe("diagram.drawio");
      await act(async () => files.openFile({ path: "diagram.drawio", type: "file", size: 100 }));
      expect(files.selectedFile).toBe("diagram.drawio");
    }
    expect(beforeOpenFile).not.toHaveBeenCalled();
    expect(onActiveFile).not.toHaveBeenCalled();
  });

  it("retains the diagram when a candidate text file fails validation or turns out to be binary", async () => {
    await act(async () => files.openFile({ path: "diagram.drawio", type: "file", size: 100 }));
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Not text", 400, "FILE_CONTENT_INVALID"));
    await act(async () => files.openFile(text));
    expect(files.drawioPath).toBe("diagram.drawio");
    expect(files.resourcePreview?.kind).toBe("unsupported");
    expect(onActiveFile).not.toHaveBeenCalled();
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 503));
    await act(async () => files.openFile(text));
    expect(files.drawioPath).toBe("diagram.drawio");
    expect(onError).toHaveBeenCalled();
    vi.mocked(api).mockResolvedValueOnce({ path: text.path });
    await act(async () => files.openFile(text));
    expect(files.drawioPath).toBeNull();
    expect(files.resourcePreview).toBeNull();
    expect(onActiveFile).toHaveBeenCalledWith(text.path);
  });

  it("keeps an unsaved diagram selected until file navigation is confirmed", async () => {
    await act(async () => files.openFile({ path: "diagram.drawio", type: "file", size: 100 }));
    beforeOpenFile.mockResolvedValueOnce(false);
    await act(async () => files.openFile(text));
    expect(files.drawioPath).toBe("diagram.drawio"); expect(files.selectedFile).toBe("diagram.drawio");
    expect(onActiveFile).not.toHaveBeenCalled(); expect(api).not.toHaveBeenCalled();
    vi.mocked(api).mockResolvedValueOnce({ path: text.path });
    await act(async () => files.openFile(text));
    expect(files.drawioPath).toBeNull(); expect(onActiveFile).toHaveBeenCalledWith(text.path);
  });

  it("opens diagrams in the visual editor without switching the source file, and keeps size/binary restrictions", async () => {
    beforeOpenFile.mockResolvedValueOnce(false);
    await act(async () => files.openFile({ path: "figures/flow.drawio", type: "file", size: 100 }));
    expect(files.drawioPath).toBeNull(); expect(onDrawioOpen).not.toHaveBeenCalled();
    expect(prepareDrawioEditor).not.toHaveBeenCalled();
    await act(async () => files.openFile({ path: "figures/flow.drawio", type: "file", size: 100 }));
    expect(files.drawioPath).toBe("figures/flow.drawio");
    expect(onDrawioOpen).toHaveBeenCalledOnce();
    expect(prepareDrawioEditor).toHaveBeenCalledOnce();
    expect(onActiveFile).not.toHaveBeenCalled(); expect(api).not.toHaveBeenCalled();
    await act(async () => files.setDrawioPath(null));
    await act(async () => files.openFile({ path: "large.drawio", type: "file", size: 6 * 1024 * 1024 }));
    expect(files.drawioPath).toBeNull(); expect(files.resourcePreview?.kind).toBe("large");
    await act(async () => files.openFile({ path: "invalid.drawio", type: "file", size: 10, textContent: false }));
    expect(files.drawioPath).toBeNull(); expect(files.resourcePreview?.kind).toBe("unsupported");
    expect(onDrawioOpen).toHaveBeenCalledOnce();
    expect(prepareDrawioEditor).toHaveBeenCalledOnce();
  });

  it("switches open tabs offline, aborts obsolete validation and retains resource checks", async () => {
    await act(async () => root.render(createElement(Harness, { openTabs: ["main.tex", text.path] })));
    let finish!: () => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({}); }));
    let opening!: Promise<void>;
    await act(async () => { opening = files.openFile({ ...text, path: "new.tex" }); });
    await act(async () => files.openFile(text));
    expect(vi.mocked(api).mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => { finish(); await opening; });
    expect(onActiveFile).toHaveBeenCalledExactlyOnceWith(text.path);
    await act(async () => files.openFile({ ...text, textContent: false }));
    expect(files.resourcePreview?.kind).toBe("unsupported");
    await act(async () => files.openFile({ ...text, size: 6 * 1024 * 1024 }));
    expect(files.resourcePreview?.kind).toBe("large");
    expect(api).toHaveBeenCalledOnce();
  });

  it("renames without an active editor but refuses to move unsaved edits if saving fails", async () => {
    await act(async () => root.render(createElement(Harness, { key: "empty", initial: "" })));
    save.mockResolvedValue(false);
    vi.mocked(api).mockResolvedValueOnce({ path: "other.txt" }).mockResolvedValueOnce({ files: [] }).mockResolvedValueOnce({ project: {} });
    await act(async () => { files.setMoveEntry(text); files.setMoveName("other.txt"); });
    await act(async () => files.movePath());
    expect(save).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledWith("/api/projects/project/path", expect.objectContaining({ method: "PATCH" }));
    vi.mocked(api).mockClear();
    await act(async () => root.render(createElement(Harness, { key: "dirty", dirty: true })));
    await act(async () => files.movePathToFolder(text, "chapters"));
    expect(save).toHaveBeenCalledOnce();
    expect(api).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  it("validates only the selected text file before activating its shared editor", async () => {
    expect(api).not.toHaveBeenCalled();
    vi.mocked(api).mockResolvedValueOnce({ path: text.path });
    await act(async () => files.openFile(text));
    expect(api).toHaveBeenCalledExactlyOnceWith("/api/projects/project/file?path=notes.txt&validate=1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(onActiveFile).toHaveBeenCalledExactlyOnceWith(text.path);
    expect(files.resourcePreview).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps unknown types, known binaries and oversized text downloadable without a content request", async () => {
    for (const entry of [
      { ...text, path: "custom.unknown" }, { ...text, path: "archive.zip" }, { ...text, size: 6 * 1024 * 1024 }
    ]) {
      await act(async () => files.openFile(entry));
      expect(files.resourcePreview).toMatchObject({ path: entry.path,
        kind: entry.path === text.path ? "large" : "unsupported" });
    }
    expect(api).not.toHaveBeenCalled();
    expect(onActiveFile).not.toHaveBeenCalled();
  });

  it("does not activate an empty Yjs editor for a binary file disguised as text", async () => {
    await act(async () => files.setFiles([text]));
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Invalid text", 400, "FILE_CONTENT_INVALID"));
    await act(async () => files.openFile(text));
    expect(onActiveFile).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(files.resourcePreview).toMatchObject({ path: text.path, kind: "unsupported" });
    expect(files.files[0].textContent).toBe(false);
    await act(async () => files.openFile(files.files[0]));
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("ignores stale validation when a different resource is selected", async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    let opening!: Promise<void>;
    await act(async () => { opening = files.openFile(text); });
    const signal = vi.mocked(api).mock.calls[0][1]?.signal;
    await act(async () => files.openFile({ ...text, path: "figure.png" }));
    expect(signal?.aborted).toBe(true);
    await act(async () => { finish({ path: text.path }); await opening; });
    expect(onActiveFile).not.toHaveBeenCalled();
    expect(files.selectedFile).toBe("figure.png");
    expect(files.resourcePreview).toMatchObject({ path: "figure.png", kind: "image" });
  });

  it.each(["folder", "unmount"])("cancels validation after %s without reporting an error", async (departure) => {
    let fail!: (error: Error) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    let opening!: Promise<void>;
    await act(async () => { opening = files.openFile(text); });
    const signal = vi.mocked(api).mock.calls[0][1]?.signal;
    await act(async () => {
      if (departure === "folder") files.setSelectedFolder("chapters");
      else { root.unmount(); unmounted = true; }
    });
    expect(signal?.aborted).toBe(true);
    await act(async () => { fail(new Error("Late network failure")); await opening; });
    expect(onError).not.toHaveBeenCalled();
    expect(onActiveFile).not.toHaveBeenCalled();
  });

  it("retains the current editor on a validation transport failure", async () => {
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Network unavailable", 0, "NETWORK_ERROR"));
    await act(async () => files.openFile(text));
    expect(onActiveFile).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith("Network unavailable");
  });

  it("also validates a newly uploaded text candidate before automatically opening it", async () => {
    vi.mocked(api).mockResolvedValueOnce({ path: text.path })
      .mockResolvedValueOnce({ files: [text] })
      .mockRejectedValueOnce(new ApiError("Invalid text", 400, "FILE_CONTENT_INVALID"));
    await act(async () => files.uploadFiles([new File([new Uint8Array([0, 255])], text.path)]));
    expect(api).toHaveBeenCalledTimes(3);
    expect(onActiveFile).not.toHaveBeenCalled();
    expect(files.resourcePreview).toMatchObject({ path: text.path, kind: "unsupported" });
    expect(files.uploadFeedback).toMatchObject({ kind: "success", count: 1 });
  });
});
