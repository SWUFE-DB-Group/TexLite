// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "../src/client/pages/Dashboard";
import type { DashboardData, Project, ProjectOwnershipScope, SiteConfig, User } from "../src/client/types";
import { scopedStorageKey } from "../src/client/basePath";
import i18n from "../src/client/i18n";
import { GlobalTooltip } from "../src/client/GlobalTooltip";
import { deferred } from "./helpers/deferred";

const apiMock = vi.hoisted(() => vi.fn());
vi.mock("../src/client/api", async (original) => ({ ...await original<object>(), api: apiMock }));
vi.mock("../src/client/agents/useAgentAccess", () => ({ useAgentAccess: () => ({ visible: false, activeCount: 0 }) }));

const user: User = { id: "me", username: "alice", displayName: "Alice", role: "user", disabled: false,
  mustChangePassword: false, canCreateProjects: true, createdAt: "2026-01-01" };
const site: SiteConfig = { siteName: "TexLite", adminEmail: "", basePath: "", minPasswordLength: 8,
  maxCitationBibtexBytes: 102400, maxUploadSizeMB: 100, maxCollaborativeFileSizeMB: 10 };
const tag = { id: "research", name: "Research", color: "blue" as const };
const makeProject = (owned: boolean, index: number): Project => ({ id: `${owned ? "owned" : "shared"}-${index}`,
  ownerId: owned ? "me" : "other", ownerDisplayName: owned ? "Alice" : "Bob", name: `${owned ? "Owned" : "Shared"} Paper ${index}`,
  mainFile: "main.tex", lastModifiedBy: "me", latexmkrc: null, engine: "pdflatex", icon: null, chktexEnabled: false,
  permission: owned ? "owner" : index % 2 ? "edit" : "read", tags: index % 2 ? [] : [tag],
  createdAt: "2026-01-01", updatedAt: "2026-01-01" });
let host: HTMLDivElement, root: Root;
let projects: Project[];
let archived: Set<string>;
const onDataChange = vi.fn<(data: DashboardData) => void>();
const onOpenProject = vi.fn();
const onOpenIntegrations = vi.fn();

function response(url: string) {
  const params = new URL(url, "http://localhost").searchParams;
  const search = (params.get("search") ?? "").toLowerCase();
  const matching = projects.filter((project) => project.name.toLowerCase().includes(search)
    && (!params.get("tag") || project.tags.some((tag) => tag.id === params.get("tag"))));
  const counts = { all: matching.length, owned: matching.filter((project) => project.ownerId === user.id).length,
    shared: matching.filter((project) => project.ownerId !== user.id).length };
  const archivedProjects = projects.filter((project) => archived.has(project.id));
  const archivedCounts = { all: archivedProjects.length, owned: archivedProjects.filter((project) => project.ownerId === user.id).length,
    shared: archivedProjects.filter((project) => project.ownerId !== user.id).length };
  const activeProjects = projects.filter((project) => !archived.has(project.id));
  const activeCounts = { all: activeProjects.length, owned: activeProjects.filter((project) => project.ownerId === user.id).length,
    shared: activeProjects.filter((project) => project.ownerId !== user.id).length };
  const activity = params.get("activity");
  const scoped = matching.filter((project) => activity === "all" || archived.has(project.id) === (activity === "archived"))
    .filter((project) => params.get("scope") === "owned" ? project.ownerId === user.id
      : params.get("scope") === "shared" ? project.ownerId !== user.id : true);
  const pageSize = Number(params.get("pageSize") ?? 32);
  const totalPages = Math.ceil(scoped.length / pageSize);
  const page = Math.max(1, Math.min(Number(params.get("page") ?? 1), totalPages));
  return { projects: scoped.slice((page - 1) * pageSize, page * pageSize).map((project) => ({ ...project, archived: archived.has(project.id) })), counts, activeCounts, archivedCounts,
    pagination: { page, pageSize, total: scoped.length, totalPages } };
}
const projectCalls = () => apiMock.mock.calls.filter(([url]) => String(url).startsWith("/api/projects?"));
const lastParams = () => new URL(String(projectCalls().at(-1)![0]), "http://localhost").searchParams;
const tab = (scope: ProjectOwnershipScope) => host.querySelector<HTMLButtonElement>(`#project-tab-${scope}`)!;
const names = () => Array.from(host.querySelectorAll(".project-card-title, .project-list-title"), (node) => node.textContent);
const statusBadges = () => Array.from(host.querySelectorAll(".project-scope button"), (node) => node.querySelector("sup")?.textContent);
const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
const render = (initialData: DashboardData | null = null, currentUser: User = user, onProjectCountsChange = vi.fn<(show: boolean) => void>()) => act(async () => root.render(createElement(Fragment, null,
  createElement(Dashboard, { site, user: currentUser, initialData, onDataChange, onUser: vi.fn(), onProjectCountsChange, onOpenProject, onOpenIntegrations }), createElement(GlobalTooltip))));
const changeSearch = (value: string) => act(async () => {
  const field = host.querySelector<HTMLInputElement>('.project-toolbar input[type="search"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  localStorage.clear(); onDataChange.mockClear(); onOpenProject.mockClear(); onOpenIntegrations.mockClear(); archived = new Set();
  projects = [...Array.from({ length: 23 }, (_, index) => makeProject(true, index)), ...Array.from({ length: 24 }, (_, index) => makeProject(false, index))];
  apiMock.mockReset().mockImplementation(async (url: string) => url === "/api/tags" ? { tags: [tag] } : response(url));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

describe("project ownership tabs", () => {
  it("shows source metadata even with tags, keeps empty paper blank and separates card/menu actions", async () => {
    projects = [
      { ...makeProject(true, 0), ownerDisplayName: "Administrator", unresolvedCommentCount: 5, unreadMentionCount: 1,
        lastModifiedDisplayName: "Grace", updatedAt: new Date(Date.now() - (16 * 60 + 31.5) * 60_000).toISOString(),
        preview: { title: "Real source title", abstract: "A readable research summary." } },
      { ...makeProject(true, 1), preview: { title: "Title without an abstract", abstract: "" } },
      { ...makeProject(true, 2), tags: [], preview: { title: "", abstract: "" } },
      { ...makeProject(true, 3), preview: null }
    ];
    await render();
    expect(lastParams().get("previews")).toBe("1");
    const cards = [...host.querySelectorAll<HTMLElement>(".project-grid-card")];
    expect(cards).toHaveLength(4);
    const badges = cards[0].querySelector(".project-card-badges")!;
    expect(badges.querySelector(".project-mentions-badge")?.textContent).toBe("1");
    expect(badges.querySelector(".project-comments-badge")?.textContent).toBe("5");
    expect(badges.querySelector(".project-comments-badge")?.closest("button")?.dataset.tooltip).toBe("5 unresolved");
    expect(badges.querySelector(".project-mentions-badge")?.closest("button")).toBe(badges.firstElementChild);
    expect(cards[0].querySelector(".project-card-tags")?.textContent).toBe("Research");
    expect(cards[0].querySelector(".project-card-permission")).toBeNull();
    expect(cards[0].querySelector('.project-card-tags .tag-blue > .tag-dot[aria-hidden="true"]')).not.toBeNull();
    expect(cards[0].querySelector(".project-paper-title")?.textContent).toBe("Real source title");
    expect(cards[0].querySelector(".project-paper-summary")?.textContent).toBe("A readable research summary.");
    expect(cards[0].querySelector(".project-paper-summary")?.nextElementSibling?.className).toBe("project-paper-lines");
    expect(cards[1].querySelector(".project-paper-lines")).not.toBeNull();
    expect(cards[2].querySelector(".project-paper")?.childElementCount).toBe(0);
    expect(cards[3].querySelector(".project-paper-heading")).not.toBeNull();
    expect(cards[0].querySelector(".project-card-modifier")?.textContent).toBe("by Grace");
    expect(cards[0].querySelector(".project-card-metadata time")?.textContent).toBe("16h ago");
    expect(cards[0].querySelector(".project-paper-abstract-label")?.textContent).toBe("Abstract");
    await act(async () => cards[0].querySelector(".project-card-title")!.dispatchEvent(new Event("pointerover", { bubbles: true })));
    const nameTooltip = host.querySelector('[role="tooltip"]')!;
    expect(nameTooltip.querySelector("strong")?.textContent).toBe(projects[0].name);
    expect(nameTooltip.textContent).toBe(`${projects[0].name} (owned by Administrator)`);
    expect([...nameTooltip.querySelectorAll("strong")].map((name) => name.textContent)).toEqual([projects[0].name, "Administrator"]);
    expect(nameTooltip.querySelector("time")).toBeNull();
    expect(nameTooltip.textContent).not.toContain("Grace");
    await act(async () => cards[0].querySelector(".project-card-metadata time")!.dispatchEvent(new Event("pointerover", { bubbles: true })));
    const timeTooltip = host.querySelector('[role="tooltip"]')!;
    const details = [...timeTooltip.querySelectorAll("li")];
    expect(details).toHaveLength(2);
    expect(details[0].textContent).toContain("Created at");
    expect(details[1].textContent).toContain("Last modified at");
    expect(details[1].textContent).toContain("(by Grace)");
    expect(timeTooltip.querySelectorAll("li > svg")).toHaveLength(2);
    expect(timeTooltip.textContent).not.toContain("owned by");
    expect(timeTooltip.querySelector("strong")?.textContent).toBe("Grace");
    expect(host.querySelector(".project-icon-avatar, .owner-badge, .project-meta")).toBeNull();
    expect(host.querySelector("button button")).toBeNull();
    await click(".project-action-menu-trigger");
    expect(onOpenProject).not.toHaveBeenCalled();
    await click(".project-card-open");
    expect(onOpenProject).toHaveBeenCalledWith(projects[0].id);
    await click(".view-toggle button:last-child");
    expect(lastParams().has("previews")).toBe(false);
    expect(host.querySelector(".project-card-preview")).toBeNull();
    expect(host.querySelector(".project-list-title-line .project-list-unresolved-label")?.textContent).toBe("5 unresolved");
    expect(host.querySelector(".project-list-header")?.children).toHaveLength(6);
    expect(host.querySelector(".project-list-modified time")?.textContent).toBe("16h 31m ago");
  });

  it.each(["en", "zh", "zh-Hant"])("emphasizes only attribution names without treating %s user text as markup", async (language) => {
    await i18n.changeLanguage(language);
    const owner = "Owner <img src=x> & team", editor = "Editor <em>name</em>";
    projects = [{ ...makeProject(true, 0), ownerDisplayName: owner, lastModifiedDisplayName: editor }];
    await render();
    expect(host.querySelector(".project-card-modifier")?.textContent).toBe(language === "en" ? `by ${editor}` : `由 ${editor} 修改`);
    await act(async () => host.querySelector(".project-card-title")!.dispatchEvent(new Event("pointerover", { bubbles: true })));
    let tooltip = host.querySelector('[role="tooltip"]')!;
    expect([...tooltip.querySelectorAll("strong")].map((name) => name.textContent)).toEqual([projects[0].name, owner]);
    expect(tooltip.querySelector("img, em")).toBeNull();
    await act(async () => host.querySelector(".project-card-metadata time")!.dispatchEvent(new Event("pointerover", { bubbles: true })));
    tooltip = host.querySelector('[role="tooltip"]')!;
    expect([...tooltip.querySelectorAll("strong")].map((name) => name.textContent)).toEqual([editor]);
    expect(tooltip.querySelector("img, em")).toBeNull();
  });

  it.each(["grid", "list"])("keeps the %s UI, counts all pages and resets pagination when changing ownership", async (view) => {
    projects = [...Array.from({ length: 33 }, (_, index) => makeProject(true, index)), ...Array.from({ length: 34 }, (_, index) => makeProject(false, index))];
    localStorage.setItem(scopedStorageKey("texlite-project-view"), view);
    await render();
    expect(host.querySelector(".section-title")!.nextElementSibling).toBe(host.querySelector(".project-ownership-tabs"));
    expect(tab("all").getAttribute("aria-selected")).toBe("true");
    expect([tab("all"), tab("owned"), tab("shared")].map((button) => button.querySelector("sup")?.textContent)).toEqual(["67", "33", "34"]);
    expect(lastParams().get("pageSize")).toBe("32");
    expect(names()).toHaveLength(32);
    await click('#project-tab-owned');
    await click('.project-pagination button:last-child');
    expect(lastParams().get("scope")).toBe("owned"); expect(lastParams().get("page")).toBe("2");
    expect(names()).toHaveLength(1); expect(names().every((name) => name!.startsWith("Owned"))).toBe(true);
    await click('#project-tab-owned'); expect(lastParams().get("page")).toBe("2");
    await click('#project-tab-shared');
    expect(lastParams().get("scope")).toBe("shared"); expect(lastParams().get("page")).toBe("1");
    expect(names()).toHaveLength(32); expect(names().every((name) => name!.startsWith("Shared"))).toBe(true);
    expect(host.querySelector(".project-grid")!.classList.contains("list-view")).toBe(view === "list");
    const permissionBadges = [...host.querySelectorAll(".project-permission-badge")];
    expect(permissionBadges).toHaveLength(16);
    expect(permissionBadges.every((badge) => badge.textContent === "Read only")).toBe(true);
  });

  it("keeps search, private tags and archive filtering inside every category and hides zero badges", async () => {
    archived.add("shared-0");
    await render(); await click('#project-tab-shared');
    await changeSearch("Shared");
    await click('.project-tag-toggle'); await click('.project-tag-filters button:last-child');
    expect(lastParams().get("tag")).toBe(tag.id); expect(lastParams().get("scope")).toBe("shared");
    expect(names()).toHaveLength(12); expect(tab("owned").querySelector("sup")).toBeNull();
    expect(tab("all").querySelector("sup")?.textContent).toBe("12");
    await click('#project-tab-owned');
    expect(lastParams().get("search")).toBe("Shared"); expect(lastParams().get("tag")).toBe(tag.id);
    expect(names()).toEqual([]); expect(host.textContent).toContain(i18n.t("projects.noMatches"));
    await click('#project-tab-shared'); await click('.project-scope button:last-child');
    expect(lastParams().get("activity")).toBe("archived"); expect(names()).toEqual(["Shared Paper 0"]);
    expect(tab("all").querySelector("sup")?.textContent).toBe("12");
    await changeSearch("Not found");
    expect(host.querySelectorAll('.project-ownership-tabs sup')).toHaveLength(0);
    expect(host.querySelector('.project-empty-archived')).toBeNull();
  });

  it("identifies the selected tag on the filter button and clears it from the popover", async () => {
    await render();
    const trigger = host.querySelector<HTMLButtonElement>(".project-tag-toggle")!;
    expect(trigger.getAttribute("aria-label")).toBe(i18n.t("projects.filterTags"));
    await click(".project-tag-toggle");
    await click(".project-tag-filters button:last-child");
    expect(trigger.getAttribute("aria-label")).toContain(tag.name);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await click(".project-tag-toggle");
    expect(host.querySelector(".project-tag-filters button:last-child")?.getAttribute("aria-pressed")).toBe("true");
    await click(".project-tag-filters button:first-child");
    expect(lastParams().has("tag")).toBe(false);
    expect(trigger.getAttribute("aria-label")).toBe(i18n.t("projects.filterTags"));
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["grid", "list"])("clears search and tag filters from the empty %s without leaving the current scope", async (view) => {
    localStorage.setItem(scopedStorageKey("texlite-project-view"), view);
    archived.add("shared-0");
    await render();
    await click("#project-tab-shared");
    await click(".project-scope button:last-child");
    await click(".project-tag-toggle");
    await click(".project-tag-filters button:last-child");
    await changeSearch("Not found");

    expect(host.querySelector(".project-empty-no-matches h2")?.textContent).toBe(i18n.t("projects.noMatches"));
    expect(lastParams().get("tag")).toBe(tag.id);
    await click(".project-empty-no-matches .project-empty-action");
    expect(lastParams().has("search")).toBe(false);
    expect(lastParams().has("tag")).toBe(false);
    expect(lastParams().get("activity")).toBe("archived");
    expect(lastParams().get("scope")).toBe("shared");
    expect(document.activeElement).toBe(host.querySelector('.project-toolbar input[type="search"]'));
    expect(host.querySelector(".project-empty-no-matches")).toBeNull();
    expect(names()).toEqual(["Shared Paper 0"]);
  });

  it("searches both states by default and retains a manual search scope until the search is cleared", async () => {
    projects = [makeProject(true, 0), makeProject(true, 1)];
    archived.add("owned-1");
    await render();
    expect(names()).toEqual(["Owned Paper 0"]);
    await click(".project-scope button:first-child");
    expect(names()).toEqual(["Owned Paper 0", "Owned Paper 1"]);
    await click(".project-scope button:last-child");
    expect(names()).toEqual(["Owned Paper 1"]);
    await changeSearch("Owned");
    expect(names()).toEqual(["Owned Paper 0", "Owned Paper 1"]);
    expect(host.querySelector(".project-scope button[aria-pressed=true]")?.textContent).toBe("All");
    await click(".project-scope button:nth-child(2)");
    await changeSearch("Owned Paper");
    expect(names()).toEqual(["Owned Paper 0"]);
    const cached = onDataChange.mock.lastCall![0];
    await act(async () => root.render(null));
    await render(cached);
    expect(lastParams().get("activity")).toBe("active");
    await changeSearch("");
    expect(names()).toEqual(["Owned Paper 1"]);
    await changeSearch("Owned");
    expect(names()).toEqual(["Owned Paper 0", "Owned Paper 1"]);
  });

  it("uses the individual project's archive state and keeps it in All after restoring", async () => {
    projects = [makeProject(true, 0), makeProject(true, 1)];
    archived.add("owned-1");
    const normal = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === "DELETE" && url.endsWith("/archive")) {
        archived.delete(url.split("/")[3]);
        return { ok: true };
      }
      return normal(url, options);
    });
    await render();
    await changeSearch("Owned");
    await click('.project-action-menu-trigger[aria-controls="project-actions-owned-1"]');
    const restore = [...host.querySelectorAll<HTMLButtonElement>(".project-action-menu button")]
      .find((button) => button.textContent === i18n.t("projects.unarchive"))!;
    await act(async () => restore.click());
    expect(apiMock).toHaveBeenCalledWith("/api/projects/owned-1/archive", { method: "DELETE" });
    expect(names()).toEqual(["Owned Paper 0", "Owned Paper 1"]);
    expect(statusBadges()).toEqual([undefined, "2", undefined]);
    expect(onDataChange.mock.calls.filter(([data]) => data.filters.activity === "all")
      .every(([data]) => data.pagination.total === 2)).toBe(true);
  });

  it("counts active and archived projects across pages and filters within each ownership category, including cached data", async () => {
    projects = [...Array.from({ length: 70 }, (_, index) => makeProject(true, index)), makeProject(false, 0), makeProject(false, 1)];
    projects.slice(0, 35).forEach((project) => archived.add(project.id));
    archived.add("shared-0");
    await render();
    expect(statusBadges()).toEqual([undefined, "36", "36"]);
    await click('.project-pagination button:last-child');
    expect(statusBadges()).toEqual([undefined, "36", "36"]);
    await click('#project-tab-owned');
    expect(statusBadges()).toEqual([undefined, "35", "35"]);
    await click('.project-scope button:last-child');
    await click('.project-pagination button:last-child');
    expect(names()).toHaveLength(3);
    expect(statusBadges()).toEqual([undefined, "35", "35"]);
    await changeSearch("Not found");
    await click('.project-tag-toggle'); await click('.project-tag-filters button:last-child');
    expect(names()).toEqual([]);
    expect(statusBadges()).toEqual([undefined, "35", "35"]);
    await click('#project-tab-shared');
    expect(statusBadges()).toEqual([undefined, "1", "1"]);
    const cached = onDataChange.mock.lastCall![0];
    await act(async () => root.render(null));
    // Retain the badges even before the refresh returns when reopening the dashboard.
    let finish!: (result: ReturnType<typeof response>) => void;
    apiMock.mockImplementation((url: string) => url === "/api/tags" ? Promise.resolve({ tags: [tag] })
      : new Promise((resolve) => { finish = resolve; }));
    await render(cached);
    expect(statusBadges()).toEqual([undefined, "1", "1"]);
    expect(lastParams().get("activity")).toBe("all");
    await act(async () => finish(response("/api/projects?scope=shared&activity=all&search=Not+found")));
    expect(statusBadges()).toEqual([undefined, "1", "1"]);
  });

  it("opens one integrations page from the avatar menu instead of separate service controls", async () => {
    await render(null, { ...user, githubTokenConfigured: true });
    await click(".user-menu-trigger");
    const menu = document.querySelector(".user-menu-content")!;
    const links = [...menu.querySelectorAll("a")];
    expect(links.map(link => [link.textContent, link.getAttribute("href")])).toEqual([["Integrations", "/integrations/github"]]);
    expect(menu.querySelector(".user-menu-github")).toBeNull();
    expect(menu.textContent).not.toMatch(/MCP tokens|Notification/);
    await act(async () => links[0].click());
    expect(onOpenIntegrations).toHaveBeenCalledOnce();
    expect(host.querySelector(".user-menu-trigger")?.getAttribute("aria-expanded")).toBe("false");
    expect(apiMock.mock.calls.some(([url]) => /^\/api\/(?:account\/github|me\/(?:mcp-tokens|feishu-notifications|discord-notifications))/.test(String(url)))).toBe(false);
  });

  it("saves the display checkbox through the account API and hides only project filter badges", async () => {
    projects = [makeProject(true, 0), { ...makeProject(true, 1), unreadMentionCount: 3 }];
    archived.add("owned-0");
    const normal = apiMock.getMockImplementation()!;
    const save = vi.fn()
      .mockRejectedValueOnce(new Error("Could not save preference"))
      .mockImplementation(async ({ body }: RequestInit) => JSON.parse(body as string));
    apiMock.mockImplementation((url: string, options?: RequestInit) => url === "/api/me/preferences" ? save(options) : normal(url, options));
    const onChanged = vi.fn<(show: boolean) => void>();
    await render(null, user, onChanged);
    expect(statusBadges()).toEqual([undefined, "1", "1"]);
    expect(tab("owned").querySelector("sup")?.textContent).toBe("2");
    await click(".user-menu-trigger");
    const checkbox = document.querySelector<HTMLInputElement>(".user-menu-project-counts input")!;
    expect(checkbox.checked).toBe(true);
    await act(async () => checkbox.click());
    expect(document.querySelector(".user-menu-error")?.textContent).toBe("Could not save preference");
    expect(checkbox.checked).toBe(true);
    expect(onChanged).not.toHaveBeenCalled();
    const callsBefore = projectCalls().length;
    await act(async () => checkbox.click());
    expect(save).toHaveBeenLastCalledWith({ method: "PATCH", body: JSON.stringify({ showProjectCounts: false }) });
    expect(onChanged).toHaveBeenLastCalledWith(false);
    await render(null, { ...user, showProjectCounts: false }, onChanged);
    expect(checkbox.checked).toBe(false);
    expect(host.querySelector(".project-scope sup, .project-ownership-tabs sup")).toBeNull();
    expect(names()).toEqual(["Owned Paper 1"]);
    expect(host.querySelector(".project-mentions-badge")?.textContent).toBe("3");
    expect(projectCalls()).toHaveLength(callsBefore);
    await act(async () => checkbox.click());
    expect(onChanged).toHaveBeenLastCalledWith(true);
    await render(null, { ...user, showProjectCounts: true }, onChanged);
    expect(statusBadges()).toEqual([undefined, "1", "1"]);
  });

  it.each(["active", "archived"])("removes the status badge when the last %s project is deleted", async (activity) => {
    projects = [makeProject(true, 0)];
    if (activity === "archived") archived.add(projects[0].id);
    const normal = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === "DELETE") { projects = []; return { ok: true }; }
      return normal(url, options);
    });
    await render();
    if (activity === "archived") await click('.project-scope button:last-child');
    expect(statusBadges()).toEqual([undefined, activity === "active" ? "1" : undefined, activity === "archived" ? "1" : undefined]);
    await click('.project-action-menu-trigger'); await click('.project-action-menu .danger');
    await act(async () => document.querySelector<HTMLButtonElement>('.dialog-footer .danger')!.click());
    expect(statusBadges()).toEqual([undefined, undefined, undefined]);
    expect(onDataChange.mock.lastCall![0][activity === "active" ? "activeCounts" : "archivedCounts"]).toEqual({ all: 0, owned: 0, shared: 0 });
  });

  it("rejects obsolete responses and never displays the previous category's rows while loading", async () => {
    await render();
    const pending = new Map<string, { resolve: (result: ReturnType<typeof response>) => void; signal: AbortSignal }>();
    apiMock.mockImplementation((url: string, options: RequestInit) => url === "/api/tags" ? Promise.resolve({ tags: [tag] })
      : new Promise((resolve) => pending.set(new URL(url, "http://localhost").searchParams.get("scope")!, { resolve, signal: options.signal! })));
    await click('#project-tab-owned'); expect(names()).toEqual([]);
    expect(host.querySelectorAll(".project-skeleton-card")).toHaveLength(6);
    await click('#project-tab-shared');
    expect(pending.get("owned")!.signal.aborted).toBe(true);
    expect(host.querySelector('[role="tabpanel"]')!.getAttribute("aria-busy")).toBe("true");
    await act(async () => pending.get("shared")!.resolve(response("/api/projects?scope=shared")));
    await act(async () => pending.get("owned")!.resolve(response("/api/projects?scope=owned")));
    expect(host.querySelectorAll(".project-skeleton-card")).toHaveLength(0);
    expect(names().every((name) => name!.startsWith("Shared"))).toBe(true);
    expect(tab("shared").getAttribute("aria-selected")).toBe("true");
    expect(onDataChange.mock.lastCall![0].filters.ownership).toBe("shared");
  });

  it("restores the category, filters and page together when returning from a project", async () => {
    projects.push(...Array.from({ length: 10 }, (_, index) => makeProject(false, index + 24)));
    await render(); await click('#project-tab-shared'); await changeSearch("Paper");
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('.project-sort select')!;
      select.value = "created"; select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click('.project-pagination button:last-child');
    const cached = onDataChange.mock.lastCall![0];
    expect(cached.pagination.page).toBe(2);
    await act(async () => root.render(null));
    await render(cached);
    expect(tab("shared").getAttribute("aria-selected")).toBe("true");
    expect(lastParams().get("page")).toBe("2"); expect(lastParams().get("search")).toBe("Paper");
    expect(lastParams().get("sort")).toBe("created");
    expect(names()).toHaveLength(2); expect(names().every((name) => name!.startsWith("Shared"))).toBe(true);
  });

  it("supports arrow-key category changes and preserves counts when archiving or unarchiving", async () => {
    await render();
    expect(statusBadges()).toEqual([undefined, "47", undefined]);
    await act(async () => {
      tab("all").focus(); tab("all").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(tab("owned").getAttribute("aria-selected")).toBe("true"); expect(document.activeElement).toBe(tab("owned"));
    const normal = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === "PUT") { archived.add(url.split("/")[3]); return { ok: true }; }
      if (options?.method === "DELETE") { archived.delete(url.split("/")[3]); return { ok: true }; }
      return normal(url, options);
    });
    await click('.project-action-menu-trigger');
    const archiveButton = Array.from(host.querySelectorAll<HTMLButtonElement>('.project-action-menu button')).find((button) => button.textContent?.trim() === i18n.t("projects.archive"))!;
    await act(async () => archiveButton.click());
    expect(tab("all").querySelector("sup")?.textContent).toBe("47");
    expect(tab("owned").querySelector("sup")?.textContent).toBe("23");
    expect(tab("shared").querySelector("sup")?.textContent).toBe("24");
    expect(onDataChange.mock.lastCall![0].pagination.total).toBe(22);
    expect(statusBadges()).toEqual([undefined, "22", "1"]);
    expect(onDataChange.mock.lastCall![0].archivedCounts).toEqual({ all: 1, owned: 1, shared: 0 });
    await click('.project-scope button:last-child');
    expect(names()).toHaveLength(1);
    await click('.project-action-menu-trigger');
    const unarchiveButton = Array.from(host.querySelectorAll<HTMLButtonElement>('.project-action-menu button')).find((button) => button.textContent?.trim() === i18n.t("projects.unarchive"))!;
    await act(async () => unarchiveButton.click());
    expect(names()).toHaveLength(0);
    expect(onDataChange.mock.lastCall![0].pagination.total).toBe(0);
    expect(statusBadges()).toEqual([undefined, "23", undefined]);
    expect(onDataChange.mock.lastCall![0].archivedCounts).toEqual({ all: 0, owned: 0, shared: 0 });
    // Includes optimistic updates, not just the final server response.
    expect(onDataChange.mock.calls.every(([data]) => data.counts.all === 47 && data.counts.owned === 23 && data.counts.shared === 24)).toBe(true);
  });

  it("shows all-project counts even when the current archive state has no results", async () => {
    projects = [makeProject(true, 0), makeProject(false, 0)];
    projects.forEach((project) => archived.add(project.id));
    await render();
    expect(names()).toEqual([]);
    const badges = () => [tab("all"), tab("owned"), tab("shared")].map((button) => button.querySelector("sup")?.textContent);
    expect(badges()).toEqual(["2", "1", "1"]);
    expect(onDataChange.mock.lastCall![0].pagination.total).toBe(0);
    await click('.project-scope button:last-child');
    expect(names()).toHaveLength(2);
    expect(badges()).toEqual(["2", "1", "1"]);
    await click('.project-scope button:nth-child(2)');
    expect(names()).toEqual([]);
    expect(badges()).toEqual(["2", "1", "1"]);
  });

  it("shows an accurate empty state on Owned by me for users without project creation permission", async () => {
    projects = [];
    const restrictedUser: User = { ...user, canCreateProjects: false };
    await render(null, restrictedUser);
    expect(host.querySelector(".project-empty h2")?.textContent).toBe(i18n.t("projects.emptyTitle"));
    expect(host.querySelector(".project-empty p")?.textContent).toBe(i18n.t("projects.emptyRestricted"));

    await click("#project-tab-owned");
    expect(host.querySelector(".project-empty h2")?.textContent).toBe(i18n.t("projects.noOwned"));
    expect(host.querySelector(".project-empty p")?.textContent).toBe(i18n.t("projects.emptyOwnedRestricted"));
    expect(host.querySelector(".project-empty-action")?.textContent).toContain(i18n.t("projects.viewShared"));

    await click(".project-empty-action");
    expect(tab("shared").getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector(".project-empty h2")?.textContent).toBe(i18n.t("projects.noShared"));
    expect(host.querySelector(".project-empty p")?.textContent).toBe(i18n.t("projects.emptyRestricted"));
  });

  it("refreshes personal badges when returning to the dashboard without reloading the project list", async () => {
    projects = [makeProject(true, 1)];
    await render();
    expect(host.querySelector(".project-mentions-badge")).toBeNull();
    const listRequests = projectCalls().length;
    apiMock.mockResolvedValueOnce({ counts: { [projects[0].id]: 2 } });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(apiMock.mock.calls.filter(([url]) => String(url).startsWith("/api/projects/mention-counts?")).map(([url]) => url))
      .toEqual([`/api/projects/mention-counts?ids=${projects[0].id}`]);
    expect(host.querySelector(".project-mentions-badge")?.textContent).toBe("2");
    expect(projectCalls()).toHaveLength(listRequests);
  });

  it("does not navigate for a stale notification request after opening another project", async () => {
    projects = [{ ...makeProject(true, 1), unreadMentionCount: 1 }, makeProject(true, 2)];
    await render();
    const pending = deferred<{ mentions: Array<{ id: string }> }>();
    apiMock.mockReturnValueOnce(pending.promise);
    await click("button:has(> .project-mentions-badge)");
    const signal = apiMock.mock.calls.at(-1)?.[1]?.signal as AbortSignal;
    const title = [...host.querySelectorAll(".project-card-title")].find((item) => item.textContent === projects[1].name)!;
    await act(async () => title.closest("button")!.click());
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ mentions: [{ id: "older-intent" }] }));
    expect(onOpenProject.mock.calls).toEqual([[projects[1].id]]);
  });

  it("cancels a notification jump when switching from projects to the library", async () => {
    projects = [{ ...makeProject(true, 1), unreadMentionCount: 1 }];
    await render();
    const pending = deferred<{ mentions: Array<{ id: string }> }>();
    apiMock.mockReturnValueOnce(pending.promise);
    await click("button:has(> .project-mentions-badge)");
    const signal = apiMock.mock.calls.at(-1)?.[1]?.signal as AbortSignal;
    const library = [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === i18n.t("citationLibrary.title"))!;
    await act(async () => library.click());
    expect(host.querySelector(".project-mentions-badge")).toBeNull();
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve({ mentions: [{ id: "older-intent" }] }));
    expect(onOpenProject).not.toHaveBeenCalled();
  });
});
