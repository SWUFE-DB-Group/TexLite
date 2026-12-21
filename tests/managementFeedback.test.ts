// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/client/api";
import { AdminUsers } from "../src/client/pages/AdminUsers";
import { CitationLibraryDialog } from "../src/client/CitationLibraryDialog";
import { CitationTagManagementDialog } from "../src/client/CitationTagManagementDialog";
import { GitHubAccountDialog } from "../src/client/GitHubAccountDialog";
import type { CitationLibraryEntry, User } from "../src/client/types";
import i18n from "../src/client/i18n";
import { citationEditor, replaceCitationBibtex } from "./helpers/citationEditor";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/Dialog", () => ({
  Modal: ({ open, title, children, footer, className }: { open: boolean; title: string; children: ReactNode; footer?: ReactNode; className?: string }) =>
    open ? createElement("section", { "data-test-modal": true, "aria-label": title, className }, children, footer) : null,
  ConfirmDialog: () => null
}));
const admin: User = { id: "admin", username: "admin", displayName: "Administrator", role: "admin", disabled: false,
  mustChangePassword: false, canCreateProjects: true, createdAt: "2026-10-28" };
const reader: User = { ...admin, id: "reader", username: "reader", displayName: "Reader", role: "user" };
const pagination = { page: 1, pageSize: 20, total: 2, totalPages: 1 };
const summary = { totalUsers: 25, administrators: 2, projectCreators: 8, totalProjects: 14, projectOwners: 7 };
let entry: CitationLibraryEntry;
let root: Root, host: HTMLDivElement;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1)); vi.stubGlobal("cancelAnimationFrame", vi.fn());
  await import("../src/client/CitationBibtexEditor");
  await i18n.changeLanguage("en");
  entry = { id: "entry", ownerId: admin.id, ownerUsername: admin.username, ownerDisplayName: admin.displayName, citationKey: "sample", entryType: "article", title: "Paper", authors: "Ada", year: "2026", venue: null,
    bibtex: "@article{sample, title={Paper}, author={Ada}, year={2026}}", notes: "", tags: [], collectionIds: [], revision: 1, createdAt: "2026-10-28", updatedAt: "2026-10-28" };
  vi.mocked(api).mockReset().mockImplementation(async (url) => {
    if (url.startsWith("/api/admin/users?")) return { users: [admin, reader], pagination, summary } as never;
    if (url.startsWith("/api/citations?")) return { entries: [entry], pagination: { ...pagination, total: 1 } } as never;
    if (url === "/api/citations/tags") return { tags: [] } as never;
    if (url === "/api/citations/collections") return { collections: [], total: 1, unfiled: 1 } as never;
    throw new Error(`Unexpected request: ${url}`);
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function render(element: ReactNode) {
  await act(async () => root.render(element));
  await act(async () => vi.advanceTimersByTime(0));
}
function changeText(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const click = (element: HTMLElement) => act(async () => element.click());
const assertNoBanner = () => expect(document.querySelector(".operation-success, .citation-library-notice, .admin-user-notice, .agent-inline-notice")).toBeNull();

describe("management action feedback", () => {
  it("shows global summary values, shared avatars, explicit administrator permission and muted zero project counts", async () => {
    vi.mocked(api).mockResolvedValueOnce({ users: [admin, { ...reader, avatarStyle: "bottts", ownedProjects: 0 }], pagination, summary });
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    expect([...host.querySelectorAll(".admin-user-summary dd strong")].map((node) => node.textContent)).toEqual(["25", "8", "14"]);
    expect([...host.querySelectorAll(".admin-user-summary dd span")].map((node) => node.textContent)).toEqual(["2 admins", "of 25 users", "owned by 7 users"]);
    expect(host.querySelector(".admin-user-locked")?.textContent).toBe("Always allowed");
    expect(host.querySelectorAll(".admin-user-avatar")).toHaveLength(2);
    expect(host.querySelector('.admin-user-avatar img')?.getAttribute("src")).toContain("/api/users/reader/avatar.svg");
    expect(host.querySelector("tbody tr:last-child td.admin-user-zero")?.textContent).toBe("0");
    await act(async () => changeText(host.querySelector<HTMLInputElement>('[role="searchbox"]')!, "nobody"));
    vi.mocked(api).mockResolvedValueOnce({ users: [], pagination: { ...pagination, total: 0, totalPages: 0 }, summary });
    await act(async () => vi.advanceTimersByTime(200));
    expect(host.querySelector("tbody")?.textContent).toContain("No users match your search.");
    expect([...host.querySelectorAll(".admin-user-summary dd strong")].map((node) => node.textContent)).toEqual(["25", "8", "14"]);
  });

  it.each([0, 1, 2])("uses correct plural forms and keeps zero values visible in the compact summary (count=%s)", async (count) => {
    const singular = count === 1;
    vi.mocked(api).mockResolvedValueOnce({ users: [], pagination: { ...pagination, total: 0, totalPages: 0 },
      summary: { totalUsers: count, administrators: count, projectCreators: count, totalProjects: count, projectOwners: count } });
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    expect([...host.querySelectorAll(".admin-user-summary dd span")].map((node) => node.textContent)).toEqual([
      `${count} ${singular ? "admin" : "admins"}`, `of ${count} ${singular ? "user" : "users"}`, `owned by ${count} ${singular ? "user" : "users"}`
    ]);
    expect(host.querySelectorAll(".admin-user-summary .admin-user-zero")).toHaveLength(count === 0 ? 3 : 0);
  });

  it("confirms a validated GitHub token on its save button and keeps validation failures visible", async () => {
    const onTokenConfiguredChange = vi.fn();
    vi.mocked(api).mockResolvedValueOnce({ status: { tokenConfigured: false, githubLogin: null, gitUsername: "admin", gitEmail: "admin@texlite.com" } });
    await render(createElement(GitHubAccountDialog, { open: true, onOpenChange: vi.fn(), onTokenConfiguredChange }));
    await act(async () => changeText(host.querySelector<HTMLInputElement>('input[type="password"]')!, "example-personal-access-token"));
    const save = host.querySelector<HTMLButtonElement>(".save-button")!;
    vi.mocked(api).mockRejectedValueOnce(new Error("Invalid token"));
    await click(save);
    expect(host.querySelector(".dialog-error")?.textContent).toBe("Invalid token");
    expect(save.querySelector(".save-button-confirmation")).toBeNull();
    expect(onTokenConfiguredChange).not.toHaveBeenCalled();
    let finish!: (value: unknown) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await click(save); await click(save);
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(2);
    expect(save.querySelector(".lucide-loader-circle")).not.toBeNull();
    await act(async () => finish({ status: { tokenConfigured: true, githubLogin: "researcher", gitUsername: "admin", gitEmail: "admin@texlite.com" } }));
    expect(save.textContent).toBe("Saved");
    expect(save.querySelector(".save-button-confirmation")).not.toBeNull();
    expect(host.querySelector(".git-account")?.textContent).toContain("researcher");
    expect(onTokenConfiguredChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(host.querySelector(".git-message.success")).toBeNull();
    assertNoBanner();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(save.textContent).toBe("Save and verify token");
  });

  it("collapses token replacement and guidance for connected accounts, but opens setup after disconnecting", async () => {
    const onTokenConfiguredChange = vi.fn();
    vi.mocked(api).mockResolvedValueOnce({ status: { tokenConfigured: true, githubLogin: "researcher", gitUsername: "admin", gitEmail: "admin@texlite.com" } });
    await render(createElement(GitHubAccountDialog, { open: true, onOpenChange: vi.fn(), onTokenConfiguredChange }));
    const form = () => host.querySelector<HTMLElement>(".git-token-form")!;
    const toggle = host.querySelector<HTMLButtonElement>(".git-token-disclosure")!;
    expect(host.querySelector(".git-account")?.textContent).toContain("researcher");
    expect(form().hidden).toBe(true);
    expect(form().querySelector(".git-token-guidance")).not.toBeNull();
    expect(form().querySelector(".account-github-encryption-note")).not.toBeNull();
    await click(toggle);
    expect(form().hidden).toBe(false); expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => changeText(form().querySelector<HTMLInputElement>("input")!, "replacement-personal-access-token"));
    await click(toggle);
    expect(form().hidden).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(".save-button")!.disabled).toBe(true);
    await click(toggle);
    expect(form().querySelector<HTMLInputElement>("input")!.value).toBe("replacement-personal-access-token");
    vi.mocked(api).mockResolvedValueOnce({ status: { tokenConfigured: false, githubLogin: null, gitUsername: "admin", gitEmail: "admin@texlite.com" } });
    await click(host.querySelector<HTMLButtonElement>(".git-account button")!);
    expect(onTokenConfiguredChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(form().hidden).toBe(false);
    expect(form().querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(host.querySelector(".git-token-disclosure")).toBeNull();
  });

  it("switches between token and identity tabs and saves the Git commit identity", async () => {
    vi.mocked(api).mockResolvedValueOnce({ status: { tokenConfigured: false, githubLogin: null, gitUsername: "admin", gitEmail: "admin@texlite.com" } });
    await render(createElement(GitHubAccountDialog, { open: true, onOpenChange: vi.fn() }));
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Token", "Identity"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    await click(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    const form = host.querySelector<HTMLElement>(".git-identity-form")!;
    expect(form.hidden).toBe(false);
    expect(host.querySelector<HTMLElement>(".account-github-panel")!.hidden).toBe(true);
    expect(form.querySelector(".info-popover-trigger")).not.toBeNull();
    const inputs = form.querySelectorAll<HTMLInputElement>("input");
    expect([...inputs].map((input) => input.value)).toEqual(["admin", "admin@texlite.com"]);
    const save = host.querySelector<HTMLButtonElement>(".save-button")!;
    expect(save.disabled).toBe(true);
    await act(async () => changeText(inputs[1], "backup\u0000@example.com"));
    expect(save.disabled).toBe(true);
    expect(form.querySelector(".git-identity-validation")?.textContent).toBe("Enter a valid email address.");
    await act(async () => changeText(inputs[0], "Backup Bot"));
    await act(async () => changeText(inputs[1], "backup@example.com"));
    expect(save.disabled).toBe(false);
    vi.mocked(api).mockResolvedValueOnce({ status: { tokenConfigured: false, githubLogin: null, gitUsername: "Backup Bot", gitEmail: "backup@example.com" } });
    expect(save.textContent).toBe("Save identity");
    await click(save);
    const call = vi.mocked(api).mock.calls.find(([url]) => url === "/api/account/github/identity")!;
    expect(call[1]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(call[1]!.body))).toEqual({ username: "Backup Bot", email: "backup@example.com" });
    expect(save.textContent).toBe("Saved");
    expect(save.disabled).toBe(true);
  });

  it("toggles inline user actions, opens only one row and protects self-deletion", async () => {
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    const rows = [...host.querySelectorAll("tbody tr")];
    const toggle = (row: Element) => row.querySelector<HTMLButtonElement>(".admin-user-action-toggle")!;
    const items = (row: Element) => row.querySelector<HTMLElement>(".admin-user-action-items")!;
    expect(rows.every((row) => items(row).hidden)).toBe(true);
    await click(toggle(rows[1]));
    expect(toggle(rows[1]).getAttribute("aria-expanded")).toBe("true");
    expect(toggle(rows[1]).getAttribute("aria-controls")).toBe(items(rows[1]).id);
    expect(items(rows[1]).hidden).toBe(false);
    expect(items(rows[1]).querySelector('[aria-label="Reset password"]')).not.toBeNull();
    expect(items(rows[1]).querySelector('[aria-label="Delete user"]')).not.toBeNull();
    await click(toggle(rows[1]));
    expect(items(rows[1]).hidden).toBe(true);
    expect(toggle(rows[1]).getAttribute("aria-expanded")).toBe("false");
    await click(toggle(rows[1]));
    await click(toggle(rows[0]));
    expect(items(rows[1]).hidden).toBe(true);
    expect(items(rows[0]).hidden).toBe(false);
    expect(items(rows[0]).querySelector('[aria-label="Delete user"]')).toBeNull();
    await click(items(rows[0]).querySelector<HTMLElement>('[aria-label="Reset password"]')!);
    expect(host.querySelector('[data-test-modal] input')).not.toBeNull();
    expect(vi.mocked(api).mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("keeps new sign-in details available until done, copying only on request", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    const add = host.querySelector<HTMLButtonElement>(".admin-user-add")!;
    const dialog = () => host.querySelector<HTMLElement>("[data-test-modal]")!;
    const button = (label: string) => [...dialog().querySelectorAll("button")].find((item) => item.textContent === label)!;
    await click(add);
    await act(async () => {
      changeText(dialog().querySelector("input")!, " reader ");
      changeText(dialog().querySelector<HTMLInputElement>("#new-user-password")!, "Test&Pass#42");
    });
    vi.mocked(api).mockRejectedValueOnce(new Error("Username already exists"));
    await click(button("Create user"));
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Username already exists");
    expect(dialog().querySelector<HTMLInputElement>("#new-user-password")?.value).toBe("Test&Pass#42");

    vi.mocked(api).mockResolvedValueOnce({ user: reader });
    await click(button("Create user"));
    expect(dialog().getAttribute("aria-label")).toBe("User created");
    expect(dialog().querySelector("input")?.value).toBe("reader");
    const password = dialog().querySelector<HTMLInputElement>("#created-user-password")!;
    expect(password.value).not.toContain("Test&Pass#42");
    expect(write).not.toHaveBeenCalled();
    await click(button("Show password"));
    expect(password.value).toBe("Test&Pass#42");
    await click(button("Hide password"));
    expect(password.value).not.toContain("Test&Pass#42");
    await click(button("Copy sign-in details"));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      `Sign in to TexLite: ${window.location.origin}/\nUsername: reader\nTemporary password: Test&Pass#42\n\nChange this password on your first sign-in.`
    );
    expect(button("Copied")).toBeDefined();
    await click(button("Done"));
    expect(dialog()).toBeNull();
    await click(add);
    expect(dialog().getAttribute("aria-label")).toBe("Add user");
    expect(dialog().querySelector("input")?.value).toBe("");
    expect(dialog().querySelector<HTMLInputElement>("#new-user-password")?.value).toBe("");
    assertNoBanner();
  });

  it("keeps the sign-in details open when the clipboard rejects copying", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Clipboard denied")).mockResolvedValue();
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    await click(host.querySelector<HTMLButtonElement>(".admin-user-add")!);
    const dialog = host.querySelector<HTMLElement>("[data-test-modal]")!;
    await act(async () => {
      changeText(dialog.querySelector("input")!, "reader");
      changeText(dialog.querySelector<HTMLInputElement>("#new-user-password")!, "temp-password");
    });
    vi.mocked(api).mockResolvedValueOnce({ user: reader });
    await click(dialog.querySelector<HTMLButtonElement>("button.primary")!);
    const copy = dialog.querySelector<HTMLButtonElement>("button.primary")!;
    await click(copy);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t copy");
    expect(copy.textContent).toBe("Copy sign-in details");
    await click(copy);
    expect(write).toHaveBeenCalledTimes(2);
    expect(copy.textContent).toBe("Copied");
    expect(dialog.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows password-reset success on the originating user's icon, retaining errors on failure", async () => {
    await render(createElement(AdminUsers, { currentUser: admin, minPasswordLength: 8, onBack: vi.fn() }));
    expect(host.querySelector(".dashboard-back-button")?.textContent).toBe("Back to projects");
    const row = [...host.querySelectorAll("tbody tr")].find((element) => element.textContent?.includes("@reader"))!;
    await click(row.querySelector<HTMLElement>(".admin-user-action-toggle")!);
    const reset = row.querySelector<HTMLButtonElement>('[aria-label="Reset password"]')!;
    await click(reset);
    await act(async () => changeText(host.querySelector<HTMLInputElement>(".password-generator input")!, "new-password"));
    vi.mocked(api).mockRejectedValueOnce(new Error("Reset rejected"));
    await click(host.querySelector<HTMLElement>('[data-test-modal] button.primary')!);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Reset rejected");
    expect(reset.querySelector(".admin-user-action-confirmation")).toBeNull();
    vi.mocked(api).mockResolvedValueOnce({ ok: true } as never);
    await click(host.querySelector<HTMLElement>('[data-test-modal] button.primary')!);
    expect(host.querySelector("[data-test-modal]")).toBeNull();
    expect(reset.textContent).toBe("Done");
    expect(reset.querySelector(".admin-user-action-confirmation")).not.toBeNull();
    expect(host.querySelector("tbody tr:first-child .admin-user-action-confirmation")).toBeNull();
    assertNoBanner();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(reset.querySelector(".admin-user-action-confirmation")).toBeNull();
    expect(reset.title).toBe("Reset password");
  });

  it.each([true, false])("keeps a citation edit open and uses the new revision for the next save (page=%s)", async (page) => {
    await render(createElement(CitationLibraryDialog, { open: true, page, currentUserId: admin.id, maxBibtexBytes: 100_000,
      onOpenChange: vi.fn(), onBack: vi.fn() }));
    if (page) expect(host.querySelector(".dashboard-back-button")?.textContent).toBe("Back to projects");
    await act(async () => host.querySelector('[aria-haspopup="menu"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit")!);
    const editor = citationEditor(host);
    const save = host.querySelector<HTMLButtonElement>(".citation-edit-panel .save-button")!;
    expect(save.disabled).toBe(true);
    await act(async () => replaceCitationBibtex(host, "@article{sample, title={New paper}}"));
    entry = { ...entry, revision: 2, title: "New paper", bibtex: editor.state.doc.toString() };
    vi.mocked(api).mockResolvedValueOnce({ entry });
    await click(save);
    expect(save.isConnected).toBe(true);
    expect(save.textContent).toBe("Saved");
    expect(save.disabled).toBe(true);
    expect(save.querySelector(".save-button-confirmation")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(0)); // Refresh the saved metadata without remounting the form.
    expect(citationEditor(host)).toBe(editor);
    assertNoBanner();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(save.textContent).toBe("Save");
    expect(save.disabled).toBe(true);
    await click([...host.querySelectorAll<HTMLButtonElement>('.citation-content-tabs [role="tab"]')].find((button) => button.textContent === "Notes")!);
    await act(async () => changeText(host.querySelector<HTMLTextAreaElement>(".citation-notes-input")!, "**New notes**"));
    expect(save.disabled).toBe(false);
    vi.mocked(api).mockRejectedValueOnce(new Error("Citation conflict"));
    await click(save);
    const patches = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "PATCH");
    expect(JSON.parse(patches.at(-1)![1]!.body as string).expectedRevision).toBe(2);
    expect(save.textContent).toBe("Save");
    expect(host.querySelector(".dialog-error")?.textContent).toBe("Citation conflict");
  });

  it("shows citation-tag save feedback in the still-open edit form rather than a banner", async () => {
    const tag = { id: "tag", ownerId: admin.id, name: "Old tag", color: "blue" as const };
    const updated = vi.fn();
    await render(createElement(CitationTagManagementDialog, { tags: [tag], onClose: vi.fn(), onUpdated: updated, onDeleted: vi.fn() }));
    const edit = host.querySelector<HTMLButtonElement>('[aria-label="Edit tag Old tag"]')!;
    await click(edit);
    expect(edit.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".tag-management-item-actions [title], .tag-management-item-actions [data-tooltip]")).toBeNull();
    await click(edit);
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".tag-management-edit")).toBeNull();
    await click(edit);
    await act(async () => changeText(host.querySelector<HTMLInputElement>(".tag-management-edit input")!, "New tag"));
    vi.mocked(api).mockResolvedValueOnce({ tag: { ...tag, name: "New tag" } });
    const save = host.querySelector<HTMLButtonElement>(".tag-management-edit .save-button")!;
    await click(save);
    expect(updated).toHaveBeenCalledWith({ ...tag, name: "New tag" });
    expect(save.textContent).toBe("Saved");
    assertNoBanner();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(save.textContent).toBe("Save");
  });

  it("does not reopen a citation editor closed while its save was pending", async () => {
    await render(createElement(CitationLibraryDialog, { open: true, page: true, currentUserId: admin.id, maxBibtexBytes: 100_000,
      onOpenChange: vi.fn() }));
    await act(async () => host.querySelector('[aria-haspopup="menu"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit")!);
    let finish!: (value: { entry: CitationLibraryEntry }) => void;
    await act(async () => replaceCitationBibtex(host, "@article{sample,title={Edited}}"));
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await click(host.querySelector<HTMLElement>(".citation-edit-panel .save-button")!);
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    expect(citationEditor(host).state.readOnly).toBe(true);
    await click(host.querySelector<HTMLElement>(".citation-edit-actions button")!);
    expect(host.querySelector("textarea")).toBeNull();
    await act(async () => finish({ entry: { ...entry, revision: 2 } }));
    expect(host.querySelector("textarea")).toBeNull();
    assertNoBanner();
  });

  it("does not overwrite a newly opened notes draft when a previous save completes", async () => {
    await render(createElement(CitationLibraryDialog, { open: true, page: true, currentUserId: admin.id, maxBibtexBytes: 100_000, onOpenChange: vi.fn() }));
    const edit = async () => {
      await act(async () => host.querySelector('[aria-haspopup="menu"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit")!);
    };
    await edit();
    await click([...host.querySelectorAll<HTMLButtonElement>('.citation-content-tabs [role="tab"]')].find((button) => button.textContent === "Notes")!);
    await act(async () => changeText(host.querySelector<HTMLTextAreaElement>(".citation-notes-input")!, "First draft"));
    let finish!: (value: { entry: CitationLibraryEntry }) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await click(host.querySelector<HTMLElement>(".citation-edit-panel .save-button")!);
    await click(host.querySelector<HTMLElement>(".citation-edit-actions button")!);
    await edit();
    await click([...host.querySelectorAll<HTMLButtonElement>('.citation-content-tabs [role="tab"]')].find((button) => button.textContent === "Notes")!);
    await act(async () => changeText(host.querySelector<HTMLTextAreaElement>(".citation-notes-input")!, "Second draft"));
    await act(async () => finish({ entry: { ...entry, notes: "First draft", revision: 2 } }));
    expect(host.querySelector<HTMLTextAreaElement>(".citation-notes-input")?.value).toBe("Second draft");
    expect(host.querySelector<HTMLButtonElement>(".citation-edit-panel .save-button")?.disabled).toBe(false);
  });
});
