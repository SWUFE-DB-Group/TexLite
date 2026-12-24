// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { feishuNotificationsPath, notificationPaths, type CommentNotificationSettings } from "../src/shared/commentNotifications";
import { api } from "../src/client/api";
import { NotificationSettings } from "../src/client/NotificationSettings";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async original => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

it("saves independent subscription scopes, multiple chosen projects, and tests the saved connection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let settings: CommentNotificationSettings = {
    configured: false, webhook: null, signsRequests: false, shareDetails: false,
    preferences: { mentions: { mode: "all", projectIds: [] }, comments: { mode: "off", projectIds: [] }, includeReplies: false, linkOrigin: "" },
    projects: [
      { id: "one", name: "Paper one", icon: "book-open", iconColor: "teal" },
      { id: "two", name: "Paper two", icon: "cpu", iconColor: "indigo" },
      { id: "three", name: "Paper three", icon: null, iconColor: "green" }
    ]
  };
  let discord = { ...settings };
  vi.mocked(api).mockImplementation(async (path, request) => {
    if (path === notificationPaths.discord) {
      if (request?.method === "PUT") {
        const { mentions, comments, includeReplies, shareDetails, linkOrigin, webhook } = JSON.parse(String(request.body));
        discord = { ...discord, configured: true, webhook: webhook ?? discord.webhook, shareDetails,
          preferences: { mentions, comments, includeReplies, linkOrigin: linkOrigin ?? discord.preferences.linkOrigin } };
      }
      return discord as never;
    }
    if (request?.method === "PUT") {
      const { mentions, comments, includeReplies, shareDetails, linkOrigin, webhook } = JSON.parse(String(request.body));
      settings = { ...settings, configured: true, webhook: webhook ?? settings.webhook, shareDetails,
        preferences: { mentions, comments, includeReplies, linkOrigin: linkOrigin ?? settings.preferences.linkOrigin } };
    }
    if (request?.method === "DELETE") settings = { ...settings, configured: false, webhook: null, shareDetails: false };
    return settings as never;
  });
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => !node.closest("[hidden]") && node.textContent === name)!;
  const click = (item: HTMLElement) => act(async () => item.click());
  try {
    await act(async () => root.render(createElement(NotificationSettings)));
    const activePanel = () => document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
    expect(button("Feishu").querySelector(".notification-tab-connected")).toBeNull();
    expect(button("Discord").querySelector(".notification-tab-connected")).toBeNull();
    expect(activePanel().querySelector('.notification-status strong[data-configured="false"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("feishu");
    const feishuUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/fixture-test-12345678";
    const webhook = activePanel().querySelector<HTMLInputElement>('.notification-settings input[type="url"]')!;
    expect(webhook).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(webhook, feishuUrl);
      webhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const scopes = activePanel().querySelectorAll<HTMLSelectElement>(".notification-scope select");
    expect(scopes[0].value).toBe("all");
    expect(scopes[1].value).toBe("off");
    const choose = (element: HTMLSelectElement, mode: string) => act(async () => {
      element.value = mode;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const commentsFieldset = scopes[1].closest("fieldset")!;
    expect(scopes[0].closest("fieldset")?.getAttribute("data-mode")).toBe("all");
    expect(commentsFieldset.getAttribute("data-mode")).toBe("off");
    const commentsHeader = commentsFieldset.querySelector(".notification-scope-header")!;
    expect(commentsHeader.querySelector(".notification-scope-title")?.textContent).toBe("New comment");
    expect(scopes[0].closest("fieldset")?.querySelector(".notification-scope-title")?.textContent).toBe("@mentions me");
    const includeReplies = commentsHeader.querySelector<HTMLInputElement>('.notification-replies input[type="checkbox"]')!;
    expect(includeReplies).not.toBeNull();
    expect(includeReplies.disabled).toBe(true);
    await choose(scopes[1], "selected");
    expect(commentsFieldset.getAttribute("data-mode")).toBe("selected");
    expect(includeReplies.disabled).toBe(false);
    const projectChoices = activePanel().querySelectorAll<HTMLInputElement>(".notification-projects input");
    const projectIcons = activePanel().querySelectorAll<HTMLElement>(".notification-projects .notification-project-icon");
    expect(projectIcons).toHaveLength(3);
    expect(projectIcons[0].querySelector(".lucide-book-open")).not.toBeNull();
    expect(projectIcons[2].textContent).toBe("P");
    await click(projectChoices[0]);
    await click(projectChoices[2]);
    const picker = button("Choose projects · 2 selected");
    expect(picker.getAttribute("aria-expanded")).toBe("true");
    await click(picker);
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button("Feishu").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(button("Discord").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(button("Discord"));
    expect(vi.mocked(api).mock.calls.some(([path]) => path === notificationPaths.discord)).toBe(true);
    expect(document.querySelector('[role="tabpanel"]:not([hidden]) input[type="url"]')?.getAttribute("placeholder")).toContain("discord.com");
    expect(activePanel().querySelector('.notification-status strong[data-configured="false"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("discord");
    const discordWebhook = activePanel().querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(discordWebhook, "https://discord.com/api/webhooks/123456789/test-token");
      discordWebhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(activePanel().querySelector('.notification-status strong[data-configured="true"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("discord");
    expect(button("Discord").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(button("Feishu").querySelector(".notification-tab-connected")).toBeNull();
    await click(button("Feishu"));
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    await click(picker);
    expect(Array.from(projectChoices, input => input.checked)).toEqual([true, false, true]);
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(settings.preferences).toMatchObject({
      mentions: { mode: "all", projectIds: [] }, comments: { mode: "selected", projectIds: ["one", "three"] },
      linkOrigin: window.location.origin
    });
    expect(webhook.value).toBe(feishuUrl);
    expect(button("Saved")).toBeDefined();
    const webhookBox = webhook.closest<HTMLElement>(".notification-connection")!;
    expect(webhookBox.hidden).toBe(true);
    const toggle = button("View or edit webhook");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(button("Send test message")).toBeUndefined();
    expect(button("Remove connection")).toBeUndefined();
    expect(button("Feishu").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(button("Discord").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(activePanel().querySelector('.notification-status strong[data-configured="true"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("feishu");
    // Expanding the saved webhook reveals the plain-text link, test button, and remove action.
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(webhookBox.hidden).toBe(false);
    await click(button("Send test message"));
    expect(api).toHaveBeenLastCalledWith(feishuNotificationsPath + "/test", { method: "POST" });
    expect(button("Test sent").getAttribute("data-tested")).toBe("true");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(webhook, feishuUrl + "9");
      webhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Test sent").disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(webhook, feishuUrl);
      webhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Test sent").disabled).toBe(false);
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(webhookBox.hidden).toBe(true);
    await click(toggle);
    const remove = button("Remove connection");
    expect(remove.classList.contains("danger-text")).toBe(true);
    expect(remove.classList.contains("danger-outline")).toBe(false);
    await click(remove);
    expect(document.querySelector(".inline-delete-confirmation")).not.toBeNull();
    expect(button(i18n.t("common.confirmDelete")).disabled).toBe(false);
    expect(vi.mocked(api).mock.calls.some(([, request]) => request?.method === "DELETE")).toBe(false);
    await click(button(i18n.t("common.confirmDelete")));
    expect(api).toHaveBeenLastCalledWith(feishuNotificationsPath, { method: "DELETE" });
    expect(button("Remove connection")).toBeUndefined();
    expect(button("View or edit webhook")).toBeUndefined();
    expect(button("Feishu").querySelector(".notification-tab-connected")).toBeNull();
    expect(button("Discord").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(webhookBox.hidden).toBe(false);
    expect(activePanel().querySelector('.notification-status strong[data-configured="false"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("feishu");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
