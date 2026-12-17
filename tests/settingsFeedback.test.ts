// @vitest-environment happy-dom
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectSettings } from "../src/client/workspace/ProjectSettings";
import { HistoryDialog } from "../src/client/HistoryDialog";
import { TagManagementDialog } from "../src/client/pages/TagManagementDialog";
import { defaultEditorPreferences } from "../src/client/editorPreferences";
import { defaultTerminalPreferences, saveTerminalPreferences } from "../src/client/terminalPreferences";
import { api } from "../src/client/api";
import type { HistoryVersion, Project, SiteConfig } from "../src/client/types";

vi.mock("react-i18next", async (original) => ({ ...await original<typeof import("react-i18next")>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: "en" } }) }));
vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/latexFormatter", () => ({ preloadTexFmt: vi.fn(async () => undefined), reloadTexFmt: vi.fn(async () => undefined) }));
vi.mock("../src/client/Dialog", () => ({
  Modal: ({ open, children, footer }: { open: boolean; children: ReactNode; footer?: ReactNode }) => open ? createElement("div", null, children, footer) : null,
  ConfirmDialog: () => null
}));

const project: Project = { id: "paper", ownerId: "owner", lastModifiedBy: null, name: "Paper", mainFile: "main.tex", latexmkrc: null,
  engine: "xelatex", icon: null, chktexEnabled: false, permission: "owner", tags: [], createdAt: "2026-10-26", updatedAt: "2026-10-26" };
const site: SiteConfig = { siteName: "TexLite", adminEmail: "", basePath: "/", minPasswordLength: 8, maxCitationBibtexBytes: 10000,
  maxUploadSizeMB: 50, maxCollaborativeFileSizeMB: 3 };
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saveTerminalPreferences(defaultTerminalPreferences);
  vi.mocked(api).mockReset();
  vi.mocked(api).mockResolvedValue({ available: false, mainFiles: ["main.tex"] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const status = () => host.querySelector(".operation-success")?.textContent;
const autosaveFeedback = () => host.querySelector(".settings-autosave-status")?.textContent;
const compilerSave = "#settings-panel-compiler .settings-save";
const saveFeedback = () => host.querySelector(compilerSave)?.textContent;
const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
function changeText(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function settings(onEditorPreferences = vi.fn(), settingsProject = project, settingsSite = site, overrides: Partial<ComponentProps<typeof ProjectSettings>> = {}) {
  const onProject = vi.fn();
  await act(async () => root.render(createElement(ProjectSettings, { project: settingsProject, projectId: settingsProject.id, site: settingsSite, files: [], dictionaryWords: [],
    editorPreferences: defaultEditorPreferences, onEditorPreferences, onDictionaryChange: vi.fn(), onProject, onClose: vi.fn(),
    harper: { status: "unavailable", recheck: vi.fn() }, ...overrides })));
  return { onProject, onEditorPreferences };
}

describe("settings save feedback", () => {
  it("defaults to available Harper or the browser and retains manual spelling choices", async () => {
    const save = vi.fn(), recheck = vi.fn();
    const browser = () => host.querySelector<HTMLInputElement>('.spelling-provider [value="browser"]')!;
    const harper = () => host.querySelector<HTMLInputElement>('.spelling-provider [value="harper"]')!;
    await settings(save, project, site, { harper: { status: "unavailable", recheck } });
    expect(browser().checked).toBe(true);
    expect(browser().disabled).toBe(false);
    expect(harper().disabled).toBe(true);
    expect(host.querySelector(".spelling-provider")?.textContent).not.toContain("projectSettings.harperUsingBrowser");
    await act(async () => harper().click());
    expect(save).not.toHaveBeenCalled();
    await click(".harper-cli-status button");
    expect(recheck).toHaveBeenCalledOnce();
    await settings(save, project, site, { harper: { status: "available", recheck } });
    expect(harper().checked).toBe(true);
    expect(browser().checked).toBe(false);
    expect(save).not.toHaveBeenCalled();
    await act(async () => browser().click());
    const browserPreference = { ...defaultEditorPreferences, spellCheckProvider: "browser" } as const;
    expect(save).toHaveBeenLastCalledWith(browserPreference);
    await settings(save, project, site, { harper: { status: "available", recheck }, editorPreferences: browserPreference });
    expect(browser().checked).toBe(true);
    await act(async () => harper().click());
    expect(harper().checked).toBe(true);
    expect(browser().checked).toBe(false);
    expect(save).toHaveBeenLastCalledWith({ ...defaultEditorPreferences, spellCheckProvider: "harper" });
    await settings(save, project, site, {
      harper: { status: "unavailable", recheck },
      editorPreferences: { ...defaultEditorPreferences, spellCheckProvider: "harper" }
    });
    expect(harper().disabled).toBe(true);
    expect(host.querySelector(".spelling-provider")?.textContent).toContain("projectSettings.harperUsingBrowser");
    await act(async () => browser().click());
    expect(save).toHaveBeenLastCalledWith(browserPreference);
  });
  it("offers only available engines without silently changing the saved engine", async () => {
    await settings(vi.fn(), { ...project, engine: "lualatex" }, { ...site, allowedEngines: ["xelatex"] });
    await click("#settings-tab-compiler");
    const engine = [...host.querySelectorAll<HTMLSelectElement>("#settings-panel-compiler select")].find(
      (select) => select.parentElement?.textContent?.includes("projectSettings.engine")
    )!;
    expect([...engine.options].filter((option) => !option.disabled).map((option) => option.value)).toEqual(["xelatex"]);
    expect(engine.selectedOptions[0]).toMatchObject({ disabled: true });
    expect(engine.selectedOptions[0].textContent).toContain("LuaLaTeX");
    await click(compilerSave);
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
  });

  it("updates the LaTeX settings when the toolbar changes an untouched engine selection", async () => {
    await settings(vi.fn(), { ...project, engine: "pdflatex" });
    await click("#settings-tab-compiler");
    await settings(vi.fn(), { ...project, engine: "xelatex" });
    const engine = [...host.querySelectorAll<HTMLSelectElement>("#settings-panel-compiler select")].find(
      (select) => select.parentElement?.textContent?.includes("projectSettings.engine")
    )!;
    expect(engine.value).toBe("xelatex");
    await click(compilerSave);
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
  });

  it("shows the current project name as read-only text for owners and collaborators", async () => {
    const name = "A long research project name with multiple sections\nand an extended subtitle";
    for (const permission of ["owner", "edit", "read"] as const) {
      await settings(vi.fn(), { ...project, name: `${name} (${permission})`, permission });
      await click("#settings-tab-compiler");
      expect(host.querySelector(".settings-project-name dt")?.textContent).toBe("projects.name");
      expect(host.querySelector(".settings-project-name dd")?.textContent).toBe(`${name} (${permission})`);
      expect(host.querySelector('#settings-panel-compiler input:not([type="checkbox"]), .settings-project-name [title], .settings-project-name [data-tooltip]')).toBeNull();
    }
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("groups editor settings by topic under labelled groups and keeps shared tex-fmt config in LaTeX settings", async () => {
    await settings();
    const groups = [...host.querySelectorAll<HTMLElement>('#settings-panel-appearance [role="group"]')];
    expect(groups.map((group) => host.querySelector(`#${group.getAttribute("aria-labelledby")}`)?.textContent)).toEqual([
      "projectSettings.groupAppearance", "projectSettings.groupEditing", "projectSettings.groupPreviews",
      "projectSettings.groupWriting"
    ]);
    const groupOf = (text: string) => groups.findIndex((group) => group.textContent?.includes(text));
    expect(groupOf("projectSettings.fontSize")).toBe(0);
    expect(groupOf("projectSettings.vimMode")).toBe(1);
    expect(groupOf("projectSettings.formatOnCompile")).toBe(1);
    expect(groupOf("projectSettings.joinParagraphLines")).toBe(1);
    expect(groupOf("projectSettings.citationHover")).toBe(2);
    expect(groupOf("projectSettings.dictionary")).toBe(3);
    expect(host.querySelector("#settings-panel-appearance .tex-fmt-options-editor")).toBeNull();

    await click("#settings-tab-compiler");
    const textarea = host.querySelector<HTMLTextAreaElement>("#settings-panel-compiler .tex-fmt-options-editor")!;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe("wrap = false");
    expect(textarea.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "wrap = true\nwraplen = 90");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    vi.mocked(api).mockResolvedValueOnce({ project: { ...project, texFmtConfig: "wrap = true\nwraplen = 90" } });
    await click(compilerSave);
    const patchCall = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "PATCH")!;
    expect(JSON.parse(patchCall[1]!.body as string)).toEqual({
      texFmtConfig: "wrap = true\nwraplen = 90",
      expectedSettings: { texFmtConfig: "wrap = false" }
    });

    // Non-owner collaborators can inspect the shared tex-fmt config read-only.
    await settings(vi.fn(), { ...project, permission: "edit", texFmtConfig: "wrap = true\nwraplen = 90" });
    await click("#settings-tab-compiler");
    const collabTextarea = host.querySelector<HTMLTextAreaElement>("#settings-panel-compiler .tex-fmt-options-editor")!;
    expect(collabTextarea.value).toBe("wrap = true\nwraplen = 90");
    expect(collabTextarea.disabled).toBe(true);
  });

  it("auto-applies local editor and terminal preferences immediately and keeps explicit save for compiler settings", async () => {
    const onEditorPreferences = vi.fn();
    await settings(onEditorPreferences);
    expect(host.querySelector(".settings-drawer-title .save-button")).toBeNull();
    expect(host.querySelector("#settings-panel-appearance .settings-save")).toBeNull();
    await click('#settings-panel-appearance input[type="checkbox"]');
    expect(onEditorPreferences).toHaveBeenCalledOnce();
    expect(autosaveFeedback()).toBe("editor.saved");
    expect(status()).toBeUndefined();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(autosaveFeedback()).toBeUndefined();

    await click("#settings-tab-terminal");
    expect(host.querySelector(".settings-drawer-title .save-button")).toBeNull();
    expect(host.querySelector("#settings-panel-terminal .settings-save")).toBeNull();
    await click('#settings-panel-terminal input[type="checkbox"]');
    expect(autosaveFeedback()).toBe("editor.saved");
    await act(async () => vi.advanceTimersByTime(2000));
    expect(autosaveFeedback()).toBeUndefined();

    await click("#settings-tab-compiler");
    expect(host.querySelector(".settings-drawer-title .save-button")).toBeNull();
    expect(host.querySelectorAll(".project-settings .save-button")).toHaveLength(1);
    expect(saveFeedback()).toBe("projectSettings.saveCompiler");
  });

  it("allows a read-only collaborator to hide the PDF outline as a local preference", async () => {
    const { onEditorPreferences } = await settings(vi.fn(), { ...project, permission: "read" });
    const outline = [...host.querySelectorAll<HTMLLabelElement>("#settings-panel-appearance label")]
      .find((label) => label.textContent === "projectSettings.showPdfOutline")!.querySelector("input")!;
    expect(outline.checked).toBe(true);
    const hint = document.getElementById(outline.getAttribute("aria-describedby")!);
    expect(hint?.querySelector("code")?.textContent).toBe(String.raw`\usepackage[hidelinks]{hyperref}`);
    await act(async () => outline.click());
    expect(outline.checked).toBe(false);
    expect(onEditorPreferences).toHaveBeenCalledExactlyOnceWith({ ...defaultEditorPreferences, showPdfOutline: false });
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("reports local-storage failures without claiming that terminal preferences were saved", async () => {
    await settings(); await click("#settings-tab-terminal");
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
    await click('#settings-panel-terminal input[type="checkbox"]');
    expect(autosaveFeedback()).toBeUndefined();
    expect(status()).toBeUndefined();
    expect(host.querySelector(".error")?.textContent).toBe("projectSettings.appearanceSaveFailed");
  });

  it("clears stale success when saving editor preferences fails", async () => {
    const save = vi.fn(); await settings(save);
    await click('#settings-panel-appearance input[type="checkbox"]'); expect(autosaveFeedback()).toBe("editor.saved");
    save.mockImplementationOnce(() => { throw new Error("Storage disabled"); });
    await click('#settings-panel-appearance input[type="checkbox"]');
    expect(autosaveFeedback()).toBeUndefined(); expect(host.querySelector(".error")?.textContent).toBe("projectSettings.appearanceSaveFailed");
  });

  it("confirms compiler settings only after the server accepts them and blocks duplicate saves", async () => {
    const { onProject } = await settings(); await click("#settings-tab-compiler");
    await click('#settings-panel-compiler input[type="checkbox"]');
    let resolve!: (value: { project: Project }) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    await click(compilerSave);
    expect(saveFeedback()).toBe("projectSettings.saveCompiler"); expect(host.querySelector<HTMLButtonElement>(compilerSave)!.disabled).toBe(true);
    await click(compilerSave);
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "PATCH")).toHaveLength(1);
    const request = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "PATCH")!;
    expect(JSON.parse(request[1]!.body as string)).toEqual({ chktexEnabled: true, expectedSettings: { chktexEnabled: false } });
    await act(async () => resolve({ project: { ...project, chktexEnabled: true } }));
    expect(onProject).toHaveBeenCalledOnce(); expect(saveFeedback()).toBe("editor.saved");
    expect(autosaveFeedback()).toBeUndefined();
    expect(status()).toBeUndefined();
  });

  it("distinguishes unchanged settings from an unsuccessful server save", async () => {
    await settings(); await click("#settings-tab-compiler");
    await click(compilerSave); expect(saveFeedback()).toBe("common.noChangesToSave");
    expect(status()).toBeUndefined();
    await click('#settings-panel-compiler input[type="checkbox"]');
    vi.mocked(api).mockRejectedValueOnce(new Error("Server rejected save"));
    await click(compilerSave);
    expect(saveFeedback()).toBe("projectSettings.saveCompiler"); expect(host.querySelector(".error")).not.toBeNull();
  });

  it("does not show another tab's success, including a compiler response arriving after switching tabs", async () => {
    await settings();
    await click('#settings-panel-appearance input[type="checkbox"]');
    await click("#settings-tab-terminal");
    expect(autosaveFeedback()).toBeUndefined();
    await click("#settings-tab-compiler");
    await click('#settings-panel-compiler input[type="checkbox"]');
    let resolve!: (value: { project: Project }) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    await click(compilerSave);
    await click("#settings-tab-terminal");
    await act(async () => resolve({ project: { ...project, chktexEnabled: true } }));
    expect(autosaveFeedback()).toBeUndefined();
    await click("#settings-tab-compiler");
    expect(saveFeedback()).toBe("editor.saved");
    await act(async () => vi.advanceTimersByTime(2000));
    expect(saveFeedback()).toBe("projectSettings.saveCompiler");
  });

  it("restarts feedback for consecutive changes instead of clearing at the first deadline", async () => {
    await settings(); await click('#settings-panel-appearance input[type="checkbox"]');
    await act(async () => vi.advanceTimersByTime(1500));
    await click('#settings-panel-appearance input[type="checkbox"]');
    await act(async () => vi.advanceTimersByTime(500));
    expect(autosaveFeedback()).toBe("editor.saved");
    await act(async () => vi.advanceTimersByTime(1500));
    expect(autosaveFeedback()).toBeUndefined();
  });

  it("confirms a project tag edit inside its management dialog", async () => {
    const tag = { id: "tag", name: "Paper", color: "blue" as const, projectCount: 1 };
    vi.mocked(api).mockResolvedValueOnce({ tags: [tag] });
    await act(async () => root.render(createElement(TagManagementDialog, { open: true, onOpenChange: vi.fn(),
      onTagCreated: vi.fn(), onTagUpdated: vi.fn(), onTagDeleted: vi.fn() })));
    await click('[aria-label="tags.edit"]');
    expect(host.querySelector('[aria-label="tags.edit"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".tag-management-item-actions [title], .tag-management-item-actions [data-tooltip]")).toBeNull();
    await act(async () => changeText(host.querySelector<HTMLInputElement>(".tag-management-edit input")!, "Unsaved"));
    await click('[aria-label="tags.edit"]');
    expect(host.querySelector(".tag-management-edit")).toBeNull();
    expect(host.querySelector('[aria-label="tags.edit"]')?.getAttribute("aria-expanded")).toBe("false");
    await click('[aria-label="tags.edit"]');
    expect(host.querySelector<HTMLInputElement>(".tag-management-edit input")?.value).toBe("Paper");
    await act(async () => changeText(host.querySelector<HTMLInputElement>(".tag-management-edit input")!, "Renamed"));
    vi.mocked(api).mockResolvedValueOnce({ tag: { ...tag, name: "Renamed" } });
    await click(".tag-management-edit-actions .save-button");
    expect(status()).toBeUndefined();
    expect(host.querySelector(".tag-management-edit-actions .save-button")?.textContent).toBe("editor.saved");
  });

  it("confirms a saved snapshot name inside the snapshot dialog", async () => {
    const version: HistoryVersion = { id: "v", snapshotHash: "a".repeat(64), reason: "file", label: null,
      createdAt: "2026-10-26T00:00:00Z", author: null, hasAgent: false, changedPaths: [], fileCount: 0, totalSize: 0 };
    vi.mocked(api).mockResolvedValueOnce({ versions: [version], stats: null, nextCursor: null })
      .mockResolvedValueOnce({ version, files: [], settings: { mainFile: "main.tex", engine: "xelatex", latexmkrc: null } });
    await act(async () => root.render(createElement(HistoryDialog, { open: true, project, onOpenChange: vi.fn(), onBeforeMutation: async () => true })));
    await act(async () => changeText(host.querySelector<HTMLInputElement>(".history-label input")!, "Before review"));
    vi.mocked(api).mockResolvedValueOnce({ version: { ...version, label: "Before review" }, stats: null, retentionScheduled: false });
    await click(".history-label-save");
    expect(status()).toBeUndefined();
    expect(host.querySelector(".history-label-save")?.textContent).toBe("editor.saved");
    expect(host.querySelector(".history-label-save .save-button-confirmation")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(host.querySelector(".history-label-save")?.textContent).toBe("history.saveLabel");
  });
});
