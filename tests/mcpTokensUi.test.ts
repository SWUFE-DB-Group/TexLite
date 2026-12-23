// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/client/api";
import { copyTextToClipboard } from "../src/client/clipboard";
import i18n from "../src/client/i18n";
import { McpTokensDialog } from "../src/client/McpTokensDialog";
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
const open = (onClose = () => {}) => act(async () => root.render(createElement(McpTokensDialog, { onClose })));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  config = { status: { enabled: true, endpointPath }, tokens: [],
    projects: [{ id: "paper", name: "Paper", permission: "owner" }, { id: "shared", name: "Shared", permission: "read" }] };
  vi.mocked(api).mockReset().mockImplementation(async (url, options) => {
    if (options?.method === "POST" && url.endsWith("/revoke")) return { revoked: true } as never;
    if (options?.method === "POST") {
      config.tokens = [token];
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

  it("requires a new explicit choice if the selected project was archived while the dialog was open", async () => {
    await open();
    const field = document.querySelector<HTMLInputElement>(".mcp-form input[maxlength]")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(field, "External client");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const error = new ApiError("This project is archived.", 409, "MCP_PROJECT_ARCHIVED");
    vi.mocked(api).mockRejectedValueOnce(error);
    const create = buttons("Create token")[0];
    await click(create);
    expect(document.querySelector(".dialog-error")?.textContent).toBe(error.message);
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
    await click(copyToken);
    expect(vi.mocked(copyTextToClipboard)).toHaveBeenLastCalledWith(secret, expect.any(Function));
    expect(copyToken.querySelector('[role="status"]')?.textContent).toBe("Copied");
    await click(buttons("Copy Claude Code config")[0]);
    const [copied] = vi.mocked(copyTextToClipboard).mock.calls.at(-1)!;
    expect(JSON.parse(copied).mcpServers.texlite).toMatchObject({
      url: window.location.origin + endpointPath, headers: { Authorization: "Bearer " + secret }
    });
    await click(buttons("Hide token")[0]);
    expect(document.querySelector(".mcp-secret")).toBeNull();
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

  it("keeps full names accessible in the width-constrained project picker and the saved-token list", async () => {
    const longName = "VeryLongProjectName".repeat(8);
    config.projects[1].name = longName;
    config.tokens = [{ ...token, projectName: longName }];
    const close = vi.fn();
    await open(close);
    const picker = document.querySelector<HTMLButtonElement>(".mcp-project-select")!;
    const projectRow = document.querySelector(".mcp-token-project .mcp-project-name")!;
    expect(projectRow.textContent).toBe(longName);
    expect(projectRow.getAttribute("title")).toBe(longName);
    await act(async () => picker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await act(async () => document.querySelector(".mcp-project-option")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".mcp-project-option")).toBeNull();
    expect(close).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(document.activeElement).toBe(picker));
    await act(async () => picker.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const option = [...document.querySelectorAll<HTMLElement>(".mcp-project-option")]
      .find(node => node.querySelector(".mcp-project-name")?.textContent === longName)!;
    expect(option.querySelector(".mcp-project-name")?.getAttribute("title")).toBe(longName);
    await click(option);
    expect(picker.getAttribute("aria-label")).toContain(longName);
    expect(picker.querySelector(".mcp-project-name")?.getAttribute("title")).toBe(longName);
  });

  it("permits personal revocation while the service is off, without exposing admin controls", async () => {
    config.status = { ...config.status, enabled: false };
    config.tokens = [{ ...token, state: "disabled" }];
    await open();
    expect(document.querySelector(".mcp-service input")).toBeNull();
    expect(document.querySelector(".mcp-settings summary")).toBeNull();
    expect(buttons("Create token")).toHaveLength(0);
    await click(buttons("Revoke")[0]);
    await click(buttons("Revoke").at(-1)!);
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/me/mcp-tokens/one/revoke", { method: "POST" });
    expect(vi.mocked(api).mock.calls.every(([url]) => url.startsWith("/api/me/mcp-tokens"))).toBe(true);
    expect(document.querySelector(".mcp-token-row .mcp-token-status")?.textContent).toBe("Revoked");
    expect(buttons("Revoke")).toHaveLength(0);
    expect(buttons("Delete")).toHaveLength(1);
  });

  it.each(["expired", "revoked"] as const)("confirms deletion of a %s token inline without opening another dialog", async (state) => {
    config.tokens = [{ ...token, state }];
    const close = vi.fn();
    await open(close);
    const trigger = buttons("Delete")[0];
    await click(trigger);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    const prompt = document.querySelector(".mcp-token-row .mcp-token-delete")!;
    expect(prompt.textContent).toContain('Permanently delete the record for “External client”?');
    expect(prompt.contains(buttons("Confirm deletion")[0])).toBe(true);
    expect(document.activeElement).toBe(buttons("Cancel")[0]);
    expect(vi.mocked(api).mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    await click(buttons("Cancel")[0]);
    expect(document.querySelector(".mcp-token-row")).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
    await click(trigger);
    await act(async () => buttons("Cancel")[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector(".mcp-token-delete")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(close).not.toHaveBeenCalled();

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
    expect(document.querySelectorAll(".mcp-token-delete")).toHaveLength(1);
    expect(document.querySelector(".mcp-token-delete")?.textContent).toContain("Other client");
    const confirm = buttons("Confirm deletion")[0];
    await click(confirm);
    expect(confirm.getAttribute("aria-busy")).toBe("true");
    expect(buttons("Cancel")[0].disabled).toBe(true);
    await click(confirm);
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(1);
    await act(async () => rejectDelete(new Error("Could not delete the token")));
    expect(document.querySelector('.mcp-token-delete [role="alert"]')?.textContent).toBe("Could not delete the token");
    expect(document.querySelectorAll(".mcp-token-row")).toHaveLength(2);
    vi.mocked(api).mockImplementation(defaultApi);
    await click(confirm);
    expect(vi.mocked(api)).toHaveBeenLastCalledWith("/api/me/mcp-tokens/two", { method: "DELETE" });
    expect([...document.querySelectorAll(".mcp-token-title strong")].map(element => element.textContent)).toEqual(["External client"]);
  });
});
