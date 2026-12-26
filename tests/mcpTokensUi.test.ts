// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/client/api";
import { copyTextToClipboard } from "../src/client/clipboard";
import i18n from "../src/client/i18n";
import { McpTokenSettingsPanel } from "../src/client/McpTokenSettings";
import { MCP_GUIDE_URL, type McpTokenInfo, type McpTokenSettings } from "../src/shared/mcp";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/clipboard", () => ({ copyTextToClipboard: vi.fn(async () => {}) }));

const endpointPath = "/texlite/mcp";
const secret = "test-only-token";
const token: McpTokenInfo = { id: "one", name: "External client", scope: "project", projectName: "Paper", permission: "read",
  createdAt: "2026-01-01T10:00:00Z", expiresAt: "2027-01-01T10:00:00Z", state: "active" };
let config: McpTokenSettings;
let host: HTMLDivElement;
let root: Root;

const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter(node => !node.hidden && node.textContent === label);
const click = (control: HTMLElement) => act(async () => control.click());
const open = () => act(async () => root.render(createElement(McpTokenSettingsPanel)));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  config = { status: { enabled: true, endpointPath }, tokens: [],
    projects: [
      { id: "paper", name: "Paper", permission: "owner", icon: "book-open", iconColor: "#4158c6" },
      { id: "shared", name: "Shared", permission: "read", icon: null, iconColor: "teal" }
    ] };
  vi.mocked(api).mockReset().mockImplementation(async (url, options) => {
    if (options?.method === "POST") {
      config = { ...config, tokens: [token, ...config.tokens] };
      return { info: token, token: secret, endpointPath } as never;
    }
    if (options?.method === "DELETE") return { deleted: true } as never;
    return config as never;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("MCP token settings", () => {
  it("shows project eligibility and inherited permissions only when the info button is opened", async () => {
    config.projects = [];
    await open();
    const hint = i18n.t("mcp.inheritedAccess");
    expect(document.querySelector<HTMLButtonElement>(".mcp-project-select")?.disabled).toBe(true);
    expect(document.querySelector(".mcp-project-select")?.textContent).toContain(i18n.t("mcp.noProjects"));
    expect(document.body.textContent).not.toContain(hint);
    const info = document.querySelector<HTMLButtonElement>(".mcp-project-label .info-popover-trigger")!;
    await click(info);
    const help = document.querySelector(".info-popover-content");
    expect(help?.textContent).toContain(i18n.t("mcp.activeProjectsHint"));
    expect(help?.textContent).toContain(hint);
    await click(info);
    expect(document.querySelector(".info-popover-content")).toBeNull();
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  });

  it("refreshes on reactivation and browser focus without resetting the creation draft", async () => {
    await open();
    const field = host.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Draft");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(createElement(McpTokenSettingsPanel, { active: false })));
    config = { ...config, status: { ...config.status, enabled: false } };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(api).toHaveBeenCalledTimes(1);
    await open();
    expect(host.querySelector(".mcp-form")).toBeNull();
    config = { ...config, status: { ...config.status, enabled: true } };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")?.value).toBe("Draft");
  });

  it("shows usage only near the limit and updates it when a token expires", async () => {
    vi.useFakeTimers();
    try {
      config.tokens = Array.from({ length: 23 }, (_, i) => ({
        ...token, id: String(i), expiresAt: i === 0 ? new Date(Date.now() + 1000).toISOString() : null
      }));
      await open();
      expect(host.textContent).toContain("23 / 25");
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(host.querySelector(".mcp-token-row [data-state=expired]")).not.toBeNull();
      expect(host.textContent).not.toContain("/ 25");
    } finally { vi.useRealTimers(); }
  });

  it("retries loading and removes a token already deleted elsewhere", async () => {
    config.tokens = [token];
    vi.mocked(api).mockRejectedValueOnce(new Error("offline"));
    await open();
    await click(buttons("Retry")[0]);
    await click(buttons("Delete")[0]);
    vi.mocked(api).mockRejectedValueOnce(new ApiError("Missing", 404, "MCP_TOKEN_NOT_FOUND"));
    await click(buttons("Confirm deletion")[0]);
    expect(host.querySelector(".inline-delete-confirmation")).toBeNull();
    expect(host.querySelector(".mcp-token-row")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["MCP_PROJECT_ARCHIVED", "PROJECT_NOT_FOUND", "MCP_UNAVAILABLE"])("updates stale creation options for %s", async code => {
    await open();
    const field = document.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(field, "External client");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const error = new ApiError("Cannot create token.", code === "PROJECT_NOT_FOUND" ? 404 : 409, code);
    vi.mocked(api).mockRejectedValueOnce(error);
    const create = buttons("Create token")[0];
    await click(create);
    expect(document.querySelector(".dialog-error")?.textContent).toBe(error.message);
    if (code === "MCP_UNAVAILABLE") {
      expect(host.querySelector(".mcp-form")).toBeNull();
      expect(host.querySelector(".mcp-service [data-state=disabled]")).not.toBeNull();
      expect(host.querySelector(".mcp-endpoint")).toBeNull();
      return;
    }
    expect(create.disabled).toBe(true);
    expect(field.value).toBe("External client");
    const picker = document.querySelector<HTMLButtonElement>(".mcp-project-select")!;
    expect(picker.textContent).toBe(i18n.t("mcp.chooseProject"));
    await act(async () => picker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const options = [...document.querySelectorAll<HTMLElement>(".mcp-project-option")];
    expect(options.map(option => option.querySelector(".mcp-project-name")?.textContent)).toEqual(["Shared"]);
    await click(options[0]);
    expect(create.disabled).toBe(false);
    expect(picker.textContent).toContain("Shared");
  });

  it("reports pending creation and preserves focus moved outside the form", async () => {
    await open();
    const field = host.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "New");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    let finish!: () => void;
    vi.mocked(api).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { token: secret, info: token, endpointPath } as never;
    });
    const create = buttons("Create token")[0];
    await click(create);
    expect(create.getAttribute("aria-busy")).toBe("true");
    const guide = host.querySelector<HTMLAnchorElement>(".mcp-help-link")!;
    guide.focus();
    await act(async () => finish());
    expect(host.querySelector(".mcp-issued")).not.toBeNull();
    expect(document.activeElement).toBe(guide);
  });

  it("defaults to one project and 30 days, copies connection details, and hides the one-time secret on reopening", async () => {
    await open();
    expect(document.querySelector('.mcp-service-heading h3 > svg.mcp-icon[stroke="currentColor"][aria-hidden="true"]')).not.toBeNull();
    expect(document.querySelector(".mcp-service input")).toBeNull();
    const field = document.querySelector<HTMLInputElement>(".mcp-form input:not([type=checkbox])")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(field, "External client");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttons("Create token")[0]);
    const request = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "POST");
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({ name: "External client", projectId: "paper", expiresInDays: 30 });
    expect(document.querySelector(".mcp-secret")?.textContent).toBe(secret);
    const copyToken = buttons("Copy token")[0];
    expect(document.activeElement).toBe(copyToken);
    await click(copyToken);
    expect(vi.mocked(copyTextToClipboard)).toHaveBeenLastCalledWith(secret, expect.any(Function));
    expect(copyToken.querySelector('[role="status"]')?.textContent).toBe("Copied");
    const copyConfig = document.querySelector<HTMLButtonElement>('button[aria-label="Copy config"]')!;
    const openMenu = async () => {
      await act(async () => copyConfig.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      await vi.waitFor(() => expect(document.querySelector(".mcp-config-options")?.contains(document.activeElement)).toBe(true));
    };
    await openMenu();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => document.querySelector(".mcp-config-option")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".mcp-config-options")).toBeNull();
    expect(document.querySelector(".mcp-secret")?.textContent).toBe(secret);
    expect(copyTextToClipboard).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(document.activeElement).toBe(copyConfig));

    const url = window.location.origin + endpointPath;
    const templates = {
      "Claude Code": { mcpServers: { texlite: {
        type: "http", url, headers: { Authorization: "Bearer ${TEXLITE_MCP_TOKEN}" }
      } } },
      Codex: `[mcp_servers.texlite]\nurl = "${url}"\nbearer_token_env_var = "TEXLITE_MCP_TOKEN"\n`,
      "OpenCode 2.x": { mcp: { servers: { texlite: {
        type: "remote", url, oauth: false, protocol: "legacy",
        headers: { Authorization: "Bearer {env:TEXLITE_MCP_TOKEN}" }
      } } } },
      Antigravity: { mcpServers: { texlite: {
        serverUrl: url, headers: { Authorization: "Bearer YOUR_TEXLITE_MCP_TOKEN" }
      } } }
    };
    for (const [label, template] of Object.entries(templates)) {
      await openMenu();
      const options = [...document.querySelectorAll<HTMLElement>(".mcp-config-option")];
      expect(options.map(option => option.textContent)).toEqual(Object.keys(templates));
      await click(options.find(option => option.textContent === label)!);
      const [copied] = vi.mocked(copyTextToClipboard).mock.calls.at(-1)!;
      expect(typeof template === "string" ? copied : JSON.parse(copied)).toEqual(template);
      expect(copied).not.toContain(secret);
      expect(copyConfig.querySelector('[role="status"]')?.textContent).toBe("Copied");
      expect(document.querySelector(".mcp-config-options")).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(copyConfig));
    }
    vi.mocked(copyTextToClipboard).mockRejectedValueOnce(new Error("Denied"));
    await click(copyToken);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    buttons("Hide token")[0].focus();
    await click(buttons("Hide token")[0]);
    expect(document.activeElement).toBe(host.querySelector(".mcp-form input[maxlength]"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector(".mcp-secret")).toBeNull();
    expect(host.querySelector('.mcp-service button[aria-label="Copy config"]')).toBe(copyConfig);
    await openMenu();
    await click(document.querySelector<HTMLElement>(".mcp-config-option")!);
    expect(vi.mocked(copyTextToClipboard).mock.calls.at(-1)?.[0]).not.toContain(secret);
    expect(document.querySelector(".mcp-form")).not.toBeNull();
    await act(async () => root.unmount());
    root = createRoot(host);
    await open();
    expect(document.querySelector(".mcp-secret")).toBeNull();
    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.textContent).toContain("External client");
  });

  it("offers the four lifetimes and can issue a permanent token for all accessible projects", async () => {
    await open();
    const select = document.querySelector<HTMLSelectElement>(".mcp-form select")!;
    expect([...select.options].map(option => option.textContent)).toEqual(["30 days", "90 days", "180 days", "Never"]);
    const name = document.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(name, "External client");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      select.value = "never";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(document.querySelector<HTMLInputElement>('.mcp-scope-option input[value="all"]')!);
    expect(document.querySelector(".mcp-project-choice")).toBeNull();
    expect(document.querySelector(".mcp-help-link")?.getAttribute("href")).toBe(MCP_GUIDE_URL);
    await click(buttons("Create token")[0]);
    const request = vi.mocked(api).mock.calls.find(([, options]) => options?.method === "POST");
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({ name: "External client", projectId: null, expiresInDays: null });
  });

  it("shows the project's icon and falls back to its initial without hiding the full name", async () => {
    const longName = "VeryLongProjectName".repeat(8);
    config.projects[1].name = longName;
    config.tokens = [{ ...token, projectName: longName }];
    await open();
    const picker = document.querySelector<HTMLButtonElement>(".mcp-project-select")!;
    const avatar = (root: Element) => root.querySelector<HTMLElement>(".project-icon-avatar")!;
    expect(avatar(picker).getAttribute("aria-hidden")).toBe("true");
    expect(avatar(picker).querySelector("svg.lucide-book-open")).not.toBeNull();
    expect(avatar(picker).style.getPropertyValue("--project-icon-bg")).toBe("#4158c6");
    const projectRow = document.querySelector(".mcp-token-project .mcp-project-name")!;
    expect(projectRow.textContent).toBe(longName);
    expect(projectRow.getAttribute("title")).toBe(longName);
    await act(async () => picker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await act(async () => document.querySelector(".mcp-project-option")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".mcp-project-option")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(picker));
    await act(async () => picker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const [paperOption, option] = document.querySelectorAll<HTMLElement>(".mcp-project-option");
    expect(avatar(paperOption).querySelector("svg.lucide-book-open")).not.toBeNull();
    expect(avatar(option).textContent).toBe("V");
    expect(avatar(option).style.getPropertyValue("--project-icon-bg")).toBe("#17645e");
    expect(option.querySelector(".mcp-project-name")?.getAttribute("title")).toBe(longName);
    await click(option);
    expect(picker.getAttribute("aria-label")).toContain(longName);
    expect(picker.querySelector(".mcp-project-name")?.getAttribute("title")).toBe(longName);
    expect(avatar(picker).textContent).toBe("V");
    expect(avatar(picker).style.getPropertyValue("--project-icon-bg")).toBe("#17645e");
  });

  it("permits direct deletion while the service is off, without exposing admin controls", async () => {
    config.status = { ...config.status, enabled: false };
    config.tokens = [{ ...token, state: "disabled" }];
    await open();
    expect(document.querySelector(".mcp-service input")).toBeNull();
    expect(document.querySelector(".mcp-settings summary")).toBeNull();
    expect(buttons("Create token")).toHaveLength(0);
    await click(buttons("Delete")[0]);
    await click(buttons("Confirm deletion")[0]);
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/me/mcp-tokens/one", { method: "DELETE" });
    expect(vi.mocked(api).mock.calls.every(([url]) => url.startsWith("/api/me/mcp-tokens"))).toBe(true);
    expect(document.querySelector(".mcp-token-row")).toBeNull();
    expect(buttons("Delete")).toHaveLength(0);
  });

  it.each(["active", "expired", "revoked"] as const)("confirms deletion of a %s token inline without opening another dialog", async (state) => {
    config.tokens = [{ ...token, state }];
    await open();
    const trigger = buttons("Delete")[0];
    await click(trigger);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const prompt = document.querySelector(".mcp-token-row .inline-delete-confirmation")!;
    expect(prompt.textContent).toContain('Permanently delete “External client”?');
    expect(prompt.textContent).toContain("lose access immediately");
    expect(buttons("Revoke")).toHaveLength(0);
    expect(prompt.contains(buttons("Confirm deletion")[0])).toBe(true);
    expect(document.activeElement).toBe(buttons("Cancel")[0]);
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    await click(buttons("Cancel")[0]);
    expect(document.querySelector(".mcp-token-row")).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
    await click(trigger);
    await act(async () => buttons("Cancel")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".inline-delete-confirmation")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await click(trigger);
    await click(buttons("Confirm deletion")[0]);
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/me/mcp-tokens/one", { method: "DELETE" });
    expect(document.querySelector(".mcp-token-row")).toBeNull();
    expect(document.querySelector(".mcp-empty")?.textContent).toContain("No tokens to show.");
    expect(document.activeElement?.textContent).toBe("Your tokens");
  });

  it("keeps delete errors in the selected row and allows retrying", async () => {
    config.tokens = [{ ...token, state: "revoked" }, { ...token, id: "two", name: "Other client", state: "expired" }];
    let rejectDelete!: (reason: Error) => void;
    const pendingDelete = new Promise<never>((_resolve, reject) => { rejectDelete = reject; });
    const defaultApi = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation((...args) => args[1]?.method === "DELETE" ? pendingDelete : defaultApi(...args));
    await open();
    await click(buttons("Delete")[0]);
    await click(buttons("Delete")[0]);
    expect(document.querySelectorAll(".inline-delete-confirmation")).toHaveLength(1);
    expect(document.querySelector(".inline-delete-confirmation")?.textContent).toContain("Other client");
    const confirm = buttons("Confirm deletion")[0];
    await click(confirm);
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(buttons("Cancel")[0].disabled).toBe(true);
    await click(confirm);
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
    await act(async () => rejectDelete(new Error("Could not delete the token")));
    expect(document.querySelector('.inline-delete-confirmation [role="alert"]')?.textContent).toBe("Could not delete the token");
    expect(document.querySelectorAll(".mcp-token-row")).toHaveLength(2);
    vi.mocked(api).mockImplementation(defaultApi);
    await click(confirm);
    expect(vi.mocked(api)).toHaveBeenLastCalledWith("/api/me/mcp-tokens/two", { method: "DELETE" });
    expect([...document.querySelectorAll(".mcp-token-title strong")].map(element => element.textContent)).toEqual(["External client"]);
  });
});
