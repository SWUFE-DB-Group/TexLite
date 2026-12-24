// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/client/api";
import { App } from "../src/client/App";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async original => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/workspacePreload", () => ({
  loadProjectWorkspace: vi.fn(), preloadWorkspace: vi.fn(),
  loadPdfPreview: vi.fn(async () => ({ preloadPdfRuntime: vi.fn() }))
}));
vi.mock("../src/client/pages/Dashboard", () => ({
  Dashboard: ({ initialSection, onOpenIntegrations }: { initialSection?: string; onOpenIntegrations: () => void }) =>
    createElement("button", { id: "open-integrations", "data-section": initialSection, onClick: onOpenIntegrations }, "Integrations")
}));

let host: HTMLDivElement;
let root: Root;
let authenticated: boolean;
let role: "admin" | "user";
const click = (element: HTMLElement) => act(async () => element.click());
const loaded = (selector: string) => vi.waitFor(async () => {
  await act(async () => {});
  expect(host.querySelector(selector)).not.toBeNull();
});

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  authenticated = true;
  role = "user";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const user = () => ({ id: "u", username: "writer", role, mustChangePassword: false });
  vi.mocked(api).mockReset().mockImplementation(async (url) => {
    if (url === "/api/config") return { siteName: "TexLite", minPasswordLength: 8 } as never;
    if (url === "/api/auth/login") { authenticated = true; return { user: user() } as never; }
    if (!authenticated) throw new ApiError("Not signed in", 401);
    if (url === "/api/me") return { user: user() } as never;
    if (url === "/api/agents/access") return { visible: true, activeCount: 2 } as never;
    if (url === "/api/account/github") {
      return { status: { tokenConfigured: false, githubLogin: null, gitUsername: "", gitEmail: "" } } as never;
    }
    if (url === "/api/me/mcp-tokens") return { status: { enabled: true, endpointPath: "/mcp" }, tokens: [], projects: [] } as never;
    if (url === "/api/me/feishu-notifications" || url === "/api/me/discord-notifications") return {
      configured: false, webhook: null, shareDetails: false, signsRequests: false, projects: [],
      preferences: { mentions: { mode: "off", projectIds: [] }, comments: { mode: "off", projectIds: [] }, includeReplies: false, linkOrigin: "" }
    } as never;
    throw new Error("Unexpected request " + url);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

it("keeps a directly linked section behind sign-in without losing the intended destination", async () => {
  authenticated = false;
  window.history.replaceState(null, "", "/integrations/mcp");
  await act(async () => root.render(createElement(App)));
  await loaded(".login-card");
  expect(vi.mocked(api).mock.calls.map(([url]) => url).sort()).toEqual(["/api/config", "/api/me"]);
  await act(async () => host.querySelector(".login-card")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await loaded(".integration-panel .mcp-form");
  expect(window.location.pathname).toBe("/integrations/mcp");
  expect(host.querySelector(".integration-tabs [aria-current=page]")?.textContent).toBe("MCP tokens");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("opens a separate page, keeps drafts across its sections, and returns to the dashboard", async () => {
  window.history.replaceState(null, "", "/");
  await act(async () => root.render(createElement(App)));
  await loaded("#open-integrations");
  await click(host.querySelector("#open-integrations")!);
  await loaded(".git-token-form input");
  expect(window.location.pathname).toBe("/integrations/github");
  const input = host.querySelector<HTMLInputElement>(".git-token-form input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "unsaved test token");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(host.querySelector('.integration-tabs a[href="/integrations/notifications"]')!);
  await loaded(".notification-settings");
  expect(window.location.pathname).toBe("/integrations/notifications");
  expect(input.closest(".integration-panel")?.hasAttribute("hidden")).toBe(true);
  await click(host.querySelector('.integration-tabs a[href="/integrations/github"]')!);
  expect(input.value).toBe("unsaved test token");
  expect(input.closest(".integration-panel")?.hasAttribute("hidden")).toBe(false);
  await click(host.querySelector(".dashboard-back-button")!);
  await loaded("#open-integrations");
  expect(window.location.pathname).toBe("/");
  expect(host.querySelector(".integration-panel")).toBeNull();
});

it.each(["user", "admin"] as const)("uses the shared topbar in integrations for a signed-in %s", async (accountRole) => {
  role = accountRole;
  window.history.replaceState(null, "", "/integrations/github");
  await act(async () => root.render(createElement(App)));
  await loaded(".topbar .agent-active-count");
  const action = (key: string) => host.querySelector<HTMLButtonElement>(`.topbar button[data-tooltip="${i18n.t(key)}"]`);
  expect(host.querySelector(".topbar .user-menu-trigger")).not.toBeNull();
  expect(host.querySelector(".topbar .agent-active-count")?.textContent).toBe("2");
  expect(Boolean(action("metrics.title"))).toBe(accountRole === "admin");
  expect(Boolean(action("users.manage"))).toBe(accountRole === "admin");
  expect(action(accountRole === "admin" ? "agents.title" : "agents.tasks")).not.toBeNull();

  if (accountRole === "admin") {
    await click(action("metrics.title")!);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector(".system-metrics-dialog")).not.toBeNull();
    });
    expect(window.location.pathname).toBe("/integrations/github");
    await click(document.querySelector(".system-metrics-dialog .dialog-close")!);
  }
  await click(action("citationLibrary.title")!);
  await loaded('#open-integrations[data-section="citations"]');
  expect(window.location.pathname).toBe("/");
  await act(async () => window.history.back());
  await loaded(".integration-panel");
  expect(window.location.pathname).toBe("/integrations/github");
});
