// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { feishuNotificationsPath, normalizeNotificationPreferences, notificationPaths, type CommentNotificationSettings } from "../src/shared/commentNotifications";
import { api, ApiError } from "../src/client/api";
import { NotificationSettings } from "../src/client/NotificationSettings";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async original => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

it("saves per-project notification levels, resets overrides, and tests the saved connection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let settings: CommentNotificationSettings = {
    configured: false, webhook: null, signsRequests: false, shareDetails: false,
    preferences: { defaultLevel: "mentions", projectLevels: {}, includeReplies: false, linkOrigin: "" },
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
        const { defaultLevel, projectLevels, includeReplies, shareDetails, linkOrigin, webhook } = JSON.parse(String(request.body));
        discord = { ...discord, configured: true, webhook: webhook ?? discord.webhook, shareDetails,
          preferences: normalizeNotificationPreferences({ defaultLevel, projectLevels, includeReplies, linkOrigin: linkOrigin ?? discord.preferences.linkOrigin }) };
      }
      return discord as never;
    }
    if (request?.method === "PUT") {
      const { defaultLevel, projectLevels, includeReplies, shareDetails, linkOrigin, webhook } = JSON.parse(String(request.body));
      settings = { ...settings, configured: true, webhook: webhook ?? settings.webhook, shareDetails,
        preferences: normalizeNotificationPreferences({ defaultLevel, projectLevels, includeReplies, linkOrigin: linkOrigin ?? settings.preferences.linkOrigin }) };
    }
    if (request?.method === "DELETE") settings = { ...settings, configured: false, webhook: null, shareDetails: false,
      preferences: { defaultLevel: "mentions", projectLevels: {}, includeReplies: false, linkOrigin: "" } };
    return settings as never;
  });
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(node => !node.closest("[hidden]") && node.textContent === name)!;
  const click = (item: HTMLElement) => act(async () => item.click());
  const choose = (element: HTMLSelectElement, value: string) => act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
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
    const projectSelects = () => activePanel().querySelectorAll<HTMLSelectElement>(".notification-project-row select");
    expect(activePanel().querySelector(".notification-default-row")).toBeNull();
    expect(projectSelects()).toHaveLength(3);
    expect(Array.from(projectSelects(), select => select.value)).toEqual(["mentions", "mentions", "mentions"]);
    expect(Array.from(projectSelects()[0].options, option => option.textContent)).toEqual(["Off", "Only @mentions me", "All comments"]);
    expect(activePanel().querySelector(".notification-replies")).toBeNull();
    expect(button("Reset to default").disabled).toBe(true);
    expect(button("Mute all").disabled).toBe(false);
    const projectIcons = activePanel().querySelectorAll<HTMLElement>(".notification-project-row .notification-project-icon");
    expect(projectIcons).toHaveLength(3);
    expect(projectIcons[0].querySelector(".lucide-book-open")).not.toBeNull();
    expect(projectIcons[2].textContent).toBe("P");
    for (const select of projectSelects()) await choose(select, "off");
    expect(button("Mute all").disabled).toBe(false);
    await click(button("Mute all"));
    for (const select of projectSelects()) await choose(select, "mentions");
    expect(button("Reset to default").disabled).toBe(false);
    await click(button("Reset to default"));
    expect(button("Reset to default").disabled).toBe(true);
    // Setting Paper one to All comments and Paper three to Off reveals Include replies and enables Reset to default.
    await choose(projectSelects()[0], "comments");
    await choose(projectSelects()[2], "off");
    expect(projectSelects()[0].getAttribute("data-level")).toBe("comments");
    expect(projectSelects()[1].getAttribute("data-level")).toBe("mentions");
    expect(projectSelects()[2].getAttribute("data-level")).toBe("off");
    expect(button("Reset to default").disabled).toBe(false);
    expect(activePanel().querySelector<HTMLInputElement>('.notification-replies input[type="checkbox"]')).not.toBeNull();
    await act(async () => button("Feishu").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(button("Discord").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(button("Discord"));
    expect(vi.mocked(api).mock.calls.some(([path]) => path === notificationPaths.discord)).toBe(true);
    expect(document.querySelector('[role="tabpanel"]:not([hidden]) input[type="url"]')?.getAttribute("placeholder")).toContain("discord.com");
    expect(activePanel().querySelector('.notification-status strong[data-configured="false"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("discord");
    // Discord: Mute all sets every active project to Off and disables Mute all; turning one project on to All comments reveals Include replies.
    await click(button("Mute all"));
    expect(Array.from(projectSelects(), select => select.value)).toEqual(["off", "off", "off"]);
    expect(button("Mute all").disabled).toBe(true);
    expect(activePanel().querySelector(".notification-replies")).toBeNull();
    await choose(projectSelects()[1], "comments");
    expect(button("Mute all").disabled).toBe(false);
    const discordReplies = activePanel().querySelector<HTMLInputElement>('.notification-replies input[type="checkbox"]')!;
    await click(discordReplies);
    const discordWebhook = activePanel().querySelector<HTMLInputElement>('input[type="url"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(discordWebhook, "https://discord.com/api/webhooks/123456789/test-token");
      discordWebhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(discord.preferences).toMatchObject({ defaultLevel: "off", projectLevels: { two: "comments" }, includeReplies: true });
    expect(activePanel().querySelector('.notification-status strong[data-configured="true"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("discord");
    expect(button("Discord").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(button("Feishu").querySelector(".notification-tab-connected")).toBeNull();
    await click(button("Feishu"));
    expect(Array.from(projectSelects(), select => select.value)).toEqual(["comments", "mentions", "off"]);
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(settings.preferences).toMatchObject({
      defaultLevel: "mentions", projectLevels: { one: "comments", three: "off" },
      linkOrigin: window.location.origin
    });
    expect(webhook.value).toBe(feishuUrl);
    expect(button("Saved").disabled).toBe(true);
    // Mute all sets defaultLevel to off and clears overrides; Reset to default restores mentions for all active projects.
    await click(button("Mute all"));
    expect(Array.from(projectSelects(), select => select.value)).toEqual(["off", "off", "off"]);
    expect(button("Mute all").disabled).toBe(true);
    expect(button("Reset to default").disabled).toBe(false);
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(settings.preferences).toMatchObject({ defaultLevel: "off", projectLevels: {}, includeReplies: false });
    await click(button("Reset to default"));
    expect(Array.from(projectSelects(), select => select.value)).toEqual(["mentions", "mentions", "mentions"]);
    expect(button("Reset to default").disabled).toBe(true);
    expect(button("Mute all").disabled).toBe(false);
    await act(async () => document.getElementById(button("Save").getAttribute("form")!)!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(settings.preferences).toMatchObject({ defaultLevel: "mentions", projectLevels: {}, includeReplies: false });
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
    const signing = activePanel().querySelector<HTMLInputElement>(".notification-connection-fields input[type=checkbox]")!;
    await click(signing);
    expect(button("Save").disabled).toBe(true);
    expect(button("Send test message").disabled).toBe(true);
    await click(signing);
    expect(button("Saved")).toBeUndefined();
    vi.mocked(api).mockResolvedValueOnce({ ...settings, preferences: { ...settings.preferences, defaultLevel: "off" } });
    vi.useFakeTimers();
    const send = button("Send test message");
    expect(send.getAttribute("aria-busy")).toBe("false");
    await click(send);
    expect(button("Save").disabled).toBe(true);
    expect(api).toHaveBeenLastCalledWith(feishuNotificationsPath + "/test", { method: "POST" });
    expect(button("Test sent").getAttribute("data-tested")).toBe("true");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(webhook, feishuUrl + "9");
      webhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Send test message").disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(webhook, feishuUrl);
      webhook.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Send test message").disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(button("Send test message").disabled).toBe(false);
    vi.useRealTimers();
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
    expect(document.activeElement).toBe(webhook);
    expect(api).toHaveBeenLastCalledWith(feishuNotificationsPath, { method: "DELETE" });
    expect(button("Remove connection")).toBeUndefined();
    expect(button("View or edit webhook")).toBeUndefined();
    expect(button("Feishu").querySelector(".notification-tab-connected")).toBeNull();
    expect(button("Discord").querySelector(".notification-tab-connected")).not.toBeNull();
    expect(webhookBox.hidden).toBe(false);
    expect(activePanel().querySelector('.notification-status strong[data-configured="false"] .notification-channel-icon')?.getAttribute("data-channel")).toBe("feishu");
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("discards an abandoned Feishu key and preserves the saved signature setting (%s)", async signed => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const settings = {
    configured: true, webhook: "https://example.org", signsRequests: signed, shareDetails: true,
    preferences: { defaultLevel: "comments", projectLevels: {}, includeReplies: true, linkOrigin: "https://example.org" },
    projects: []
  };
  vi.mocked(api).mockReset().mockResolvedValue(settings);
  try {
    await act(async () => root.render(createElement(NotificationSettings)));
    const panel = host.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
    const click = (node: HTMLElement) => act(async () => node.click());
    await click(panel.querySelector<HTMLButtonElement>(".notification-disclosure")!);
    const signature = panel.querySelector<HTMLInputElement>('.notification-connection-fields input[type="checkbox"]')!;
    const save = host.querySelector<HTMLButtonElement>(".integration-actions button")!;
    expect(save.disabled).toBe(true);
    if (!signed) await click(signature);
    const secret = () => panel.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(secret(), "discard-me");
      secret().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(panel.querySelector<HTMLButtonElement>(".notification-test-button")!.disabled).toBe(true);
    await click(signature);
    if (signed) {
      await click(signature);
      expect(secret().value).toBe("");
    }
    expect(save.disabled).toBe(true);
    const replies = panel.querySelector<HTMLInputElement>(".notification-replies input")!;
    expect(replies.checked).toBe(true);
    await click(replies);
    expect(panel.querySelector<HTMLButtonElement>(".notification-reset-default")!.disabled).toBe(false);
    await act(async () => panel.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const payload = JSON.parse(String(vi.mocked(api).mock.calls.at(-1)![1]?.body));
    expect(payload.includeReplies).toBe(false);
    expect(payload).not.toHaveProperty("secret");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each(["load", "save"])("retries failed loads and recovers from an unreadable connection on %s", async phase => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.mocked(api).mockReset().mockRejectedValue(new Error("offline"));
  const input = (field: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(NotificationSettings)));
    const panel = host.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
    expect(host.querySelector(".integration-actions")).toBeNull();
    vi.mocked(api).mockResolvedValueOnce({
      configured: true, webhook: phase === "load" ? null : "https://example.org", signsRequests: true, shareDetails: true, projects: [],
      preferences: { defaultLevel: "mentions", projectLevels: {}, includeReplies: false, linkOrigin: "" }
    });
    await act(async () => panel.querySelector<HTMLButtonElement>("button")!.click());
    if (phase === "save") {
      await act(async () => panel.querySelector<HTMLButtonElement>(".notification-mute-all")!.click());
      vi.mocked(api).mockRejectedValueOnce(new ApiError("Unavailable", 409, "FEISHU_WEBHOOK_INVALID"));
      await act(async () => panel.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(panel.querySelector<HTMLButtonElement>(".notification-mute-all")!.disabled).toBe(true);
    }
    expect(panel.querySelector<HTMLElement>(".notification-connection")!.hidden).toBe(false);
    expect(panel.querySelector('[role="alert"]')?.textContent).toBe(i18n.t("notification.reconnect"));
    expect(panel.querySelector<HTMLButtonElement>(".notification-test-button")!.disabled).toBe(true);
    const save = host.querySelector<HTMLButtonElement>(".integration-actions button")!;
    expect(save.disabled).toBe(true);
    const url = panel.querySelector<HTMLInputElement>("input[type=url]")!;
    expect(url.placeholder).not.toBe(i18n.t("notification.savedSecret"));
    await input(url, "https://open.feishu.cn/open-apis/bot/v2/hook/fixture-test-12345678");
    expect(save.disabled).toBe(true);
    await input(panel.querySelector<HTMLInputElement>("input[type=password]")!, "replacement");
    expect(save.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("filters projects without narrowing bulk actions and preserves drafts on version conflict", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const projects = Array.from({ length: 225 }, (_, i) => ({ id: String(i), name: "Paper " + i }));
  const settings = {
    revision: "original", configured: true, webhook: "https://example.org", signsRequests: false, shareDetails: true, projects,
    preferences: { defaultLevel: "mentions", projectLevels: Object.fromEntries(projects.map(p => [p.id, "comments"])),
      includeReplies: false, linkOrigin: "https://example.org" }
  };
  vi.mocked(api).mockReset().mockResolvedValue(settings);
  try {
    await act(async () => root.render(createElement(NotificationSettings)));
    const panel = host.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!;
    expect(panel.textContent).toContain("225 / 250");
    const search = panel.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "paper 224");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(panel.querySelectorAll("select")).toHaveLength(1);
    await act(async () => panel.querySelector<HTMLButtonElement>(".notification-mute-all")!.click());
    expect(panel.textContent).not.toContain("/ 250");
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Changed", 409, "NOTIFICATION_SETTINGS_CHANGED"));
    await act(async () => panel.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const request = vi.mocked(api).mock.calls.at(-1)![1]!;
    expect(request.headers).toEqual({ "If-Match": '"original"' });
    expect(JSON.parse(String(request.body))).toMatchObject({ defaultLevel: "off", projectLevels: {} });
    expect(panel.querySelector("select")?.value).toBe("off");
    expect(host.querySelector<HTMLButtonElement>(".integration-actions button")!.disabled).toBe(true);
    const reload = [...panel.querySelectorAll("button")].find(b => b.textContent === i18n.t("notification.reloadSettings"))!;
    await act(async () => reload.click());
    expect(panel.querySelector("select")?.value).toBe("comments");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
