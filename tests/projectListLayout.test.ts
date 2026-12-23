// @vitest-environment happy-dom
import fs from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectListRow } from "../src/client/pages/ProjectListRow";
import type { Project, User } from "../src/client/types";
import i18n from "../src/client/i18n";

let root: Root, host: HTMLDivElement, sheet: HTMLStyleElement;
const user: User = { id: "owner", username: "author", displayName: "Author", role: "user", disabled: false,
  mustChangePassword: false, canCreateProjects: true, createdAt: "2026-10-29" };
const project: Project = { id: "paper", name: "A very long collaborative research project title that must leave room for unresolved comments",
  ownerId: "owner", ownerDisplayName: "Author", ownerUsername: "author", lastModifiedBy: null, mainFile: "main.tex", engine: "pdflatex", latexmkrc: null, icon: null,
  permission: "owner", chktexEnabled: false, createdAt: "2026-10-29", updatedAt: "2026-10-29",
  unreadMentionCount: 1, unresolvedCommentCount: 123, commentCount: 130, tags: [{ id: "year", name: "2027", color: "yellow" }, { id: "topic", name: "Research", color: "blue" }] };
const noop = () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sheet = document.createElement("style"); sheet.textContent = fs.readFileSync("src/client/styles.css", "utf8"); document.head.append(sheet);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); sheet.remove(); vi.unstubAllGlobals(); });

describe("project list title layout", () => {
  it.each(["en", "zh"])("puts tags below the title while protecting the %s unresolved badge", async (language) => {
    await i18n.changeLanguage(language);
    const open = vi.fn(), openMention = vi.fn();
    await act(async () => root.render(createElement("div", { className: "project-grid list-view" }, createElement(ProjectListRow, {
      project, currentUser: user, archiveBusy: false, menuOpen: false, t: i18n.t.bind(i18n),
      formatCreatedDate: () => "2026/10/29", formatUpdatedTime: () => "1 day ago", formatExactTime: () => "2026/10/29 12:00",
      onOpenProject: open, onOpenMention: openMention, onToggleMenu: noop, onCloseMenu: noop, onAssignTags: noop,
      onRename: noop, onDuplicate: noop, onArchive: noop, onTransfer: noop, onDelete: noop, onChooseIcon: noop
    }))));
    const heading = host.querySelector<HTMLElement>(".project-list-title-line")!;
    const tags = host.querySelector<HTMLElement>(".project-list-tags")!;
    const name = heading.querySelector<HTMLElement>(".project-list-title")!;
    const badge = heading.querySelector<HTMLElement>(".project-comments-badge")!;
    const mention = heading.querySelector<HTMLElement>(".project-mentions-badge")!;
    expect(mention.closest("button")?.nextElementSibling).toBe(badge.closest("button"));
    expect(mention.closest("button button")).toBeNull();
    expect(heading.contains(tags)).toBe(false); expect(heading.nextElementSibling).toBe(tags.parentElement);
    expect(heading.querySelector(".project-permission-badge")).toBeNull();
    const unresolvedLabel = i18n.t("projects.unresolvedCount", { count: 123 });
    expect(badge.querySelector(".project-list-unresolved-label")?.textContent).toBe(unresolvedLabel);
    expect(badge.querySelector(".project-list-unresolved-count")?.textContent).toBe("123");
    expect(badge.closest("button")?.getAttribute("aria-label")).toBe(unresolvedLabel);
    expect(name.getAttribute("title")).toBe(project.name);
    expect(getComputedStyle(name).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(name).whiteSpace).toBe("nowrap");
    const owner = host.querySelector<HTMLElement>(".project-list-owner")!;
    expect(owner.textContent).toContain("Author");
    expect(owner.getAttribute("title")).toBe("@author");
    expect(getComputedStyle(owner).justifyContent).toBe("center");
    const created = host.querySelector<HTMLElement>(".project-list-created")!;
    expect(getComputedStyle(created).alignItems).toBe("center");
    expect(getComputedStyle(created).textAlign).toBe("left");
    expect(Number.parseFloat(getComputedStyle(name).minWidth)).toBe(0);
    expect(getComputedStyle(name).flexShrink).toBe("1");
    expect(getComputedStyle(badge.parentElement!).flexShrink).toBe("0"); expect(getComputedStyle(badge).whiteSpace).toBe("nowrap");
    const tagFontSize = Number.parseFloat(getComputedStyle(tags.querySelector(".tag")!).fontSize);
    for (const pill of [mention, badge]) {
      expect(Number.parseFloat(getComputedStyle(pill).fontSize)).toBeLessThan(tagFontSize);
    }
    expect(getComputedStyle(heading.parentElement!).flexDirection).toBe("column");
    expect(tags.querySelector(".tag-yellow")?.textContent).toBe("2027");
    expect(tags.querySelector('.tag-yellow > .tag-dot[aria-hidden="true"]')).not.toBeNull();
    expect(tags.querySelector(".tag-blue .tag-label")?.textContent).toBe("Research");
    await act(async () => {
      host.querySelector<HTMLElement>(".project-list-avatar")!.click();
      host.querySelector<HTMLElement>(".project-action-menu-trigger")!.click();
      mention.click();
    });
    expect(openMention).toHaveBeenCalledOnce(); expect(open).not.toHaveBeenCalled();
    // The unused width after the title and the gap above the tags belong to
    // the layout spans, not the open button or the row itself.
    for (const target of [heading, heading.parentElement!, name, tags, badge, owner, created]) {
      open.mockClear();
      await act(async () => target.click());
      expect(open).toHaveBeenCalledOnce();
    }

    await act(async () => root.render(createElement("div", { className: "project-grid list-view" }, createElement(ProjectListRow, {
      project: { ...project, permission: "edit" }, currentUser: user, archiveBusy: false, menuOpen: false, t: i18n.t.bind(i18n),
      formatCreatedDate: () => "2026/10/29", formatUpdatedTime: () => "1 day ago", formatExactTime: () => "2026/10/29 12:00",
      onOpenProject: open, onOpenMention: noop, onToggleMenu: noop, onCloseMenu: noop, onAssignTags: noop,
      onRename: noop, onDuplicate: noop, onArchive: noop, onTransfer: noop, onDelete: noop, onChooseIcon: noop
    }))));
    expect(host.querySelector(".project-permission-badge")).toBeNull();

    await act(async () => root.render(createElement("div", { className: "project-grid list-view" }, createElement(ProjectListRow, {
      project: { ...project, permission: "read" }, currentUser: user, archiveBusy: false, menuOpen: false, t: i18n.t.bind(i18n),
      formatCreatedDate: () => "2026/10/29", formatUpdatedTime: () => "1 day ago", formatExactTime: () => "2026/10/29 12:00",
      onOpenProject: open, onOpenMention: noop, onToggleMenu: noop, onCloseMenu: noop, onAssignTags: noop,
      onRename: noop, onDuplicate: noop, onArchive: noop, onTransfer: noop, onDelete: noop, onChooseIcon: noop
    }))));
    const readOnlyBadge = host.querySelector<HTMLElement>(".project-permission-badge")!;
    expect(readOnlyBadge.textContent).toBe(i18n.t("common.readOnly"));
    expect(readOnlyBadge.classList.contains("is-readonly")).toBe(true);
    expect(Number.parseFloat(getComputedStyle(readOnlyBadge).fontSize)).toBeLessThan(tagFontSize);
    expect(getComputedStyle(readOnlyBadge).flexShrink).toBe("0");
    expect(getComputedStyle(readOnlyBadge).whiteSpace).toBe("nowrap");
  });
});
