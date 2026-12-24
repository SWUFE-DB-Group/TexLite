// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { GitDialog } from "../src/client/GitDialog";
import { ApiError, api, apiPdf } from "../src/client/api";
import i18n from "../src/client/i18n";
import type { Project } from "../src/client/types";
import { deferred } from "./helpers/deferred";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn(), apiPdf: vi.fn() }));
vi.mock("../src/client/workspacePreload", () => ({ loadPdfPreview: async () => ({ PdfPreview: () => null, evictPdfDocument: () => {} }) }));
vi.mock("../src/client/Dialog", () => ({
  Modal: ({ open, className, variant, description, children, footer }: { open: boolean; className?: string; variant?: string; description?: ReactNode; children: ReactNode; footer?: ReactNode }) =>
    open ? createElement("section", { className, "data-variant": variant }, description, children, footer) : null
}));
let root: Root, host: HTMLDivElement;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("opens GitHub settings separately and refreshes the connection without losing a commit draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  let tokenConfigured = false;
  vi.mocked(api).mockImplementation(async () => ({ status: {
    initialized: true, tokenConfigured, githubLogin: tokenConfigured ? "writer" : null, latestCommit: null,
    branch: "main", dirty: true, changedFiles: 1, commitIdentity: { name: "Writer", email: "writer@example.test" }
  } }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const onOpenChange = vi.fn();
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "p", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange })));
  await fillCommitMessage("Local draft");
  await act(async () => host.querySelector<HTMLButtonElement>(".git-section-toggle")!.click());
  const link = host.querySelector<HTMLAnchorElement>(".git-account-settings-link")!;
  expect(link.getAttribute("href")).toBe("/integrations/github");
  expect(link.target).toBe("_blank");
  link.addEventListener("click", event => event.preventDefault());
  await act(async () => link.click());
  tokenConfigured = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.querySelector(".git-account-guidance")?.textContent).toContain("@writer");
  expect(host.querySelector<HTMLTextAreaElement>(".git-commit-message textarea")?.value).toBe("Local draft");
  expect(onOpenChange).not.toHaveBeenCalled();
});

it.each([0, 1, 2])("disables the difference PDF entry with %i tags for the same commit", async (count) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const tags = Array.from({ length: count }, (_, index) => ({ name: `v${index}`, sha: "a".repeat(40), committedAt: "2026-12-01T00:00:00Z" }));
  vi.mocked(api).mockImplementation(async (url) => url.endsWith("/tags") ? { tags } : {
    status: { initialized: true, tokenConfigured: false, latestCommit: null, branch: "main",
      commitIdentity: { name: "Owner", email: "owner@example.test" } }
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "p", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
  const trigger = host.querySelector<HTMLButtonElement>(".git-history-header button")!;
  expect(trigger.disabled).toBe(true);
  await act(async () => trigger.click());
  expect(host.querySelector('[data-variant="drawer"]')).toBeNull();
});

it("opens a latexdiff PDF drawer from Git history and requires two different tagged commits", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const older = { name: "submission", sha: "a".repeat(40), committedAt: "2026-11-30T00:00:00Z" };
  const newer = { name: "revision", sha: "b".repeat(40), committedAt: "2026-12-01T00:00:00Z" };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/tags")) return { tags: [newer, older, { ...older, name: "alias" }] };
    return { status: { initialized: true, tokenConfigured: false, latestCommit: null, branch: "main",
      commitIdentity: { name: "Owner", email: "owner@example.test" } } };
  });
  vi.mocked(apiPdf).mockRejectedValue(new ApiError("Compilation failed", 422, "HISTORY_DIFF_COMPILE_FAILED", { log: "Example log" }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "p", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
  const trigger = host.querySelector<HTMLButtonElement>(".git-history-header button")!;
  expect(trigger.disabled).toBe(false);
  await act(async () => trigger.click());
  const drawer = host.querySelector('[data-variant="drawer"]')!;
  expect(drawer.querySelector("code.snapshot-diff-tool")?.textContent).toBe("latexdiff");
  expect(drawer.querySelector("code.snapshot-diff-tool")?.closest("a")?.getAttribute("href")).toBe("https://github.com/ftilmann/latexdiff/");
  const [tagA, tagB, style, graphics, math] = drawer.querySelectorAll<HTMLSelectElement>("select");
  expect(tagA.parentElement?.textContent).toMatch(/^Tag A/);
  expect(tagB.parentElement?.textContent).toMatch(/^Tag B/);
  const generate = [...drawer.querySelectorAll("button")].find((button) => button.textContent === "Generate PDF")!;
  const select = (node: HTMLSelectElement, value: string) => act(async () => { node.value = value; node.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(style.value).toBe("UNDERLINE");
  expect(graphics.value).toBe("auto");
  expect(math.value).toBe("coarse");
  const advanced = drawer.querySelector<HTMLDetailsElement>(".snapshot-diff-advanced")!;
  expect(advanced.open).toBe(false);
  expect(generate.disabled).toBe(true);
  await select(tagB, older.name);
  expect([...tagA.options].map(({ value }) => value)).toEqual(["", newer.name]);
  await select(tagA, newer.name);
  expect([...drawer.querySelectorAll(".snapshot-diff-version strong")].map((node) => node.textContent)).toEqual([older.name, newer.name]);
  await select(style, "FONTSTRIKE");
  await act(async () => advanced.querySelector("summary")!.click());
  await select(graphics, "both");
  await select(math, "fine");
  expect(vi.mocked(apiPdf)).not.toHaveBeenCalled();
  await act(async () => generate.click());
  expect(apiPdf).toHaveBeenCalledExactlyOnceWith("/api/projects/p/git/diff-pdf", expect.objectContaining({ method: "POST",
    body: JSON.stringify({ tagA: { name: newer.name, sha: newer.sha }, tagB: { name: older.name, sha: older.sha }, style: "FONTSTRIKE", graphicsMarkup: "both", mathMarkup: "fine" }) }));
  expect(drawer.querySelector(".snapshot-diff-error pre")?.textContent).toBe("Example log");
  const filename = "论文-latexdiff-2026-12-04-070000.pdf";
  vi.mocked(apiPdf).mockResolvedValueOnce({ blob: new Blob(["%PDF-1.7"], { type: "application/pdf" }), filename });
  await act(async () => generate.click());
  expect(drawer.querySelector<HTMLAnchorElement>(".snapshot-diff-download")?.download).toBe(filename);
});

it("toggles the current diff without refetching on close, refreshes on reopen and switches cleanly from a commit diff", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const commit = { sha: "abc", shortSha: "abc", message: "Earlier version", authorName: "Author", authoredAt: "2026-11-01" };
  let content = "+First change";
  let omittedUntrackedFiles = 0;
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/history")) return { commits: [commit] };
    if (url.includes("revision=")) return { title: "Changes", diff: "+Historical change", truncated: false, omittedUntrackedFiles: 0 };
    if (url.includes("/diff")) return { title: "Changes", diff: content, truncated: omittedUntrackedFiles > 0, omittedUntrackedFiles };
    return { status: { initialized: true, tokenConfigured: false, latestCommit: commit, branch: "main", dirty: true, changedFiles: 1, ahead: 0, restorable: true,
      commitIdentity: { name: "admin", email: "admin@texlite.com" } } };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const flush = vi.fn(async () => true);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: flush, onOpenChange: vi.fn() })));
  expect(host.querySelector(".git-identity-line")?.textContent).toBe("Commits use admin <admin@texlite.com>");
  expect(host.querySelector(".git-identity-name")?.textContent).toBe("admin");
  expect(host.querySelector(".git-identity-email")?.textContent).toBe("admin@texlite.com");
  const current = () => [...host.querySelectorAll<HTMLButtonElement>(".git-action-row button")].find(button => button.textContent === i18n.t("git.workingDiff"))!;
  const click = (button: HTMLButtonElement) => act(async () => button.click());
  const requests = () => vi.mocked(api).mock.calls.filter(([url]) => url.includes("/diff")).length;
  expect(host.querySelector(".git-discard-button")).toBeNull();
  expect(current().querySelector(".lucide-eye")).not.toBeNull();
  await click(current());
  expect(current().getAttribute("aria-pressed")).toBe("true");
  expect(current().querySelector(".lucide-eye-off")).not.toBeNull();
  expect(host.querySelector(".git-diff")?.textContent).toContain("First change");
  expect(host.querySelector<HTMLButtonElement>(".git-diff-section .git-discard-button")?.disabled).toBe(false);
  const beforeClose = requests(), beforeFlush = flush.mock.calls.length;
  await click(current());
  expect(host.querySelector(".git-diff-section")).toBeNull();
  expect(current().getAttribute("aria-pressed")).toBe("false");
  expect(requests()).toBe(beforeClose); expect(flush).toHaveBeenCalledTimes(beforeFlush);
  content = "+Updated change";
  omittedUntrackedFiles = 1;
  await click(current());
  expect(host.querySelector(".git-diff")?.textContent).toContain("Updated change");
  expect(host.querySelector(".git-diff-heading small")?.textContent).toContain("1 untracked file omitted");
  expect(vi.mocked(api).mock.calls.some(([url]) => url.endsWith("/history"))).toBe(false);
  const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  await click(tabs[1]);
  expect(host.querySelector(".git-action-row, .git-diff-section")).toBeNull();
  await click(host.querySelector<HTMLButtonElement>(".git-history button")!);
  expect(host.querySelector(".git-diff")?.textContent).toContain("Historical change");
  expect(host.querySelector(".git-discard-button")).toBeNull();
  await click(tabs[0]);
  expect(host.querySelector(".git-history, .git-diff-section")).toBeNull();
  expect(current().getAttribute("aria-pressed")).toBe("false");
  await click(current());
  expect(host.querySelector(".git-diff")?.textContent).toContain("Updated change");
  await click(host.querySelector<HTMLButtonElement>(".git-diff-fullscreen")!);
  expect(host.querySelector(".git-dialog-modal-fullscreen")).not.toBeNull();
  await click(current());
  expect(host.querySelector(".git-diff-section, .git-dialog-modal-fullscreen")).toBeNull();
  await click(current());
  await click(host.querySelector<HTMLButtonElement>(".git-discard-button")!);
  expect(host.textContent).toContain("Restore tracked files to the checked-out commit. Untracked files are kept.");
  expect(vi.mocked(api).mock.calls.some(([url]) => url.endsWith("/discard"))).toBe(false);
});

it("previews changes before the first commit and makes the local-only result explicit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const status = { initialized: true, tokenConfigured: true, branch: "main", dirty: true, changedFiles: 3, ahead: 0, restorable: true,
    remoteUrl: "https://github.com/owner/paper.git", repositoryName: "owner/paper",
    latestCommit: null, commitIdentity: { name: "Owner", email: "owner@example.test" } };
  const commit = { sha: "first", shortSha: "first", message: "First backup", authorName: "Owner", authoredAt: "2026-12-01" };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/diff")) return { title: "Working tree", diff: "+New source", truncated: false, omittedUntrackedFiles: 0 };
    if (url.endsWith("/commit")) return { commit, status: { ...status, latestCommit: commit, dirty: false, changedFiles: 0, ahead: 1 } };
    if (url.endsWith("/push")) return { status: { ...status, latestCommit: commit, dirty: false, changedFiles: 0, ahead: 0 } };
    if (url.endsWith("/history")) return { commits: [commit] };
    return { status };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  const summary = host.querySelector(".git-backup-status")!;
  expect(summary.textContent).toMatch(/main.*3 changed files.*No commits to push/);
  expect(host.querySelector(".git-repository-card")).toBeNull();
  const [view, commitButton, push] = host.querySelectorAll<HTMLButtonElement>(".git-action-row button");
  expect([view.textContent, commitButton.textContent, push.textContent]).toEqual(["View changes", "Commit", "Push"]);
  expect(view.disabled).toBe(false);
  expect(push.disabled).toBe(true);
  await act(async () => view.click());
  expect(host.querySelector(".git-diff")?.textContent).toContain("New source");
  expect(host.querySelector(".git-discard-button")).toBeNull();
  const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  await act(async () => tabs[1].click());
  expect(host.textContent).toContain("No commits yet.");
  await act(async () => tabs[0].click());
  await fillCommitMessage("First backup");
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".git-action-row button")[1].click());
  expect(host.querySelector(".git-message.success")?.textContent).toBe("Committed locally. 1 commit to push.");
  expect(host.querySelector(".git-backup-status")?.textContent).toMatch(/main.*Working tree clean.*1 commit to push/);
  expect(vi.mocked(api).mock.calls.some(([url]) => url.endsWith("/history") || url.endsWith("/push"))).toBe(false);
  const pushAfterCommit = host.querySelectorAll<HTMLButtonElement>(".git-action-row button")[2];
  expect(pushAfterCommit.disabled).toBe(false);
  await act(async () => pushAfterCommit.click());
  expect(host.querySelector(".git-backup-status")?.textContent).toContain("No commits to push");
  expect(pushAfterCommit.disabled).toBe(true);
  await act(async () => pushAfterCommit.click());
  expect(vi.mocked(api).mock.calls.filter(([url]) => url.endsWith("/push"))).toHaveLength(1);
  await act(async () => tabs[1].click());
  expect(host.querySelector(".git-history article")?.textContent).toContain("First backup");
});

it("ignores an obsolete history response without blocking commit and updates a loaded history list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const previous = { sha: "first", shortSha: "first", message: "Earlier backup", authorName: "Owner", authoredAt: "2026-12-01" };
  const status = { initialized: true, tokenConfigured: true, branch: "main", dirty: true, changedFiles: 1, ahead: 1,
    latestCommit: previous, commitIdentity: { name: "Owner", email: "owner@example.test" } };
  const fresh = (message: string) => ({ ...previous, sha: message, shortSha: message, message });
  const obsolete = deferred<{ commits: typeof previous[] }>();
  let historyLoads = 0;
  let firstSignal: AbortSignal | null | undefined;
  vi.mocked(api).mockImplementation(async (url, request) => {
    if (url.endsWith("/history")) {
      if (++historyLoads === 1) {
        firstSignal = request?.signal;
        return obsolete.promise;
      }
      if (historyLoads === 2) throw new Error("History unavailable");
      return { commits: [fresh("Second backup"), previous] };
    }
    if (url.endsWith("/commit")) {
      const commit = fresh(JSON.parse(String(request?.body)).message);
      return { commit, status: { ...status, ahead: 2, latestCommit: commit } };
    }
    return { status };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  expect(historyLoads).toBe(0);
  const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  await act(async () => tabs[1].click());
  expect(host.querySelector(".git-loading")).not.toBeNull();
  await act(async () => tabs[0].click());
  expect(firstSignal?.aborted).toBe(true);
  const commitMessage = async (message: string) => {
    await fillCommitMessage(message);
    const button = host.querySelectorAll<HTMLButtonElement>(".git-action-row button")[1];
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };
  await commitMessage("Second backup");
  await act(async () => obsolete.resolve({ commits: [previous] }));
  await act(async () => tabs[1].click());
  expect(host.querySelector(".git-history-error [role=alert]")?.textContent).toBe("History unavailable");
  await act(async () => host.querySelector<HTMLButtonElement>(".git-history-error button")!.click());
  expect(host.querySelector(".git-history article strong")?.textContent).toBe("Second backup");

  await act(async () => tabs[0].click());
  await commitMessage("Third backup");
  await act(async () => tabs[1].click());
  expect([...host.querySelectorAll(".git-history article strong")].map((item) => item.textContent))
    .toEqual(["Third backup", "Second backup", "Earlier backup"]);
  expect(historyLoads).toBe(3);
});

async function fillCommitMessage(message: string): Promise<void> {
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, message);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("initializes and commits locally without a GitHub token or remote", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const local = { initialized: true, tokenConfigured: false, remoteUrl: null, branch: "main", changedFiles: 2,
    dirty: true, latestCommit: null, ahead: 0, commitIdentity: { name: "Owner", email: "owner@example.test" } };
  const commit = { sha: "first", shortSha: "first", message: "Initial local version", tags: ["v1.0.0"],
    authorName: "Owner", authoredAt: "2026-12-01" };
  vi.mocked(api).mockImplementation(async (url) => {
    if (url.endsWith("/init")) return { status: local };
    if (url.endsWith("/commit")) return { commit, status: { ...local, dirty: false, changedFiles: 0, latestCommit: commit } };
    if (url.endsWith("/history")) return { commits: [commit] };
    return { status: { ...local, initialized: false } };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === name);
  expect(host.querySelector(".git-local-status")?.textContent).toBe("Not managed by Git");
  expect(button("Commit")).toBeUndefined();
  await act(async () => button("Initialize Git")!.click());
  expect(api).toHaveBeenCalledWith("/api/projects/project/git/init", { method: "POST" });
  expect(host.querySelector(".git-local-status")?.textContent).toBe("Managed by Git");
  expect(button("Push")).toBeUndefined();
  expect(host.querySelector(".git-backup-status")?.textContent).not.toContain("push");
  await fillCommitMessage(commit.message);
  const tagInput = host.querySelector<HTMLInputElement>(".git-commit-tag input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(tagInput, "v1.0.0");
    tagInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Commit")?.disabled).toBe(false);
  await act(async () => button("Commit")!.click());
  expect(api).toHaveBeenCalledWith("/api/projects/project/git/commit", { method: "POST", body: JSON.stringify({ message: commit.message, tag: "v1.0.0" }) });
  expect(host.querySelector(".git-message.success")?.textContent).toBe("Committed locally. Added tag “v1.0.0”.");
  expect(tagInput.value).toBe("");
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click());
  expect(host.querySelector(".git-history-tags li")?.textContent).toBe("v1.0.0");
  expect(vi.mocked(api).mock.calls.some(([url]) => url.endsWith("/repository") || url.endsWith("/push"))).toBe(false);
});

it("keeps private selected on open and requires explicit opt-in to resume a public repository", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const status = { initialized: true, tokenConfigured: true, latestCommit: null, branch: "main",
    pendingRepository: { name: "custom-backup", isPrivate: false }, commitIdentity: { name: "Owner", email: "owner@example.test" } };
  vi.mocked(api).mockImplementation(async (url, request) => {
    if (url.endsWith("/git/repository") && request?.method === "POST") {
      return { status: { ...status, repositoryName: "custom-backup", remoteUrl: "https://github.com/owner/custom-backup.git", pendingRepository: null } };
    }
    return { status };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  const retry = host.querySelector<HTMLButtonElement>("button.git-primary-action")!;
  const visibility = host.querySelector<HTMLInputElement>(".git-section-content input[type=checkbox]")!;
  expect(retry.textContent).toBe(i18n.t("git.retryRepositorySetup"));
  expect(host.querySelector<HTMLInputElement>(".git-section-content input:not([type=checkbox])")?.value).toBe("custom-backup");
  expect(visibility.checked).toBe(true);
  expect(retry.disabled).toBe(true);
  expect(host.textContent).toContain(i18n.t("git.pendingPublicRepository", { name: "custom-backup" }));
  await act(async () => visibility.click());
  expect(retry.disabled).toBe(false);
  await act(async () => retry.click());
  expect(api).toHaveBeenCalledWith("/api/projects/project/git/repository", {
    method: "POST", body: JSON.stringify({ name: "custom-backup", private: false })
  });
  expect(host.textContent).toContain(i18n.t("git.repositoryCreated"));
});

it("surfaces an older public attempt without changing a private selection or submitting again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const status = { initialized: true, tokenConfigured: true, latestCommit: null, branch: "main",
    pendingRepository: { name: "newer-backup", isPrivate: true }, commitIdentity: { name: "Owner", email: "owner@example.test" } };
  const posted: Array<{ name: string; private: boolean }> = [];
  vi.mocked(api).mockImplementation(async (url, request) => {
    if (url.endsWith("/git/repository") && request?.method === "POST") {
      const body = JSON.parse(String(request.body)) as { name: string; private: boolean };
      posted.push(body);
      if (body.name === "older-backup") throw new ApiError("Visibility differs", 409, "GIT_REPOSITORY_VISIBILITY_CONFLICT", {
        pendingRepository: { name: "older-backup", isPrivate: false }
      });
      return { status: { ...status, repositoryName: body.name, remoteUrl: `https://github.com/owner/${body.name}.git`,
        pendingRepository: null } };
    }
    return { status };
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(GitDialog, { open: true, project: { id: "project", name: "Paper" } as Project,
    onBeforeMutation: async () => true, onOpenChange: vi.fn() })));
  const name = host.querySelector<HTMLInputElement>(".git-section-content input:not([type=checkbox])")!;
  const visibility = host.querySelector<HTMLInputElement>(".git-section-content input[type=checkbox]")!;
  const submit = host.querySelector<HTMLButtonElement>("button.git-primary-action")!;
  const rename = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(name.value).toBe("newer-backup");
  await rename("older-backup");
  await act(async () => submit.click());
  expect(host.textContent).toContain(i18n.t("git.pendingPublicRepository", { name: "older-backup" }));
  expect(visibility.checked).toBe(true);
  expect(submit.disabled).toBe(true);
  expect(posted).toEqual([{ name: "older-backup", private: true }]);

  await rename("new-private-name");
  expect(submit.disabled).toBe(false);
  await act(async () => submit.click());
  expect(posted.at(-1)).toEqual({ name: "new-private-name", private: true });
});
