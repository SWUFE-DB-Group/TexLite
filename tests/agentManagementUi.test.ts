// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/client/api";
import { AgentManagement } from "../src/client/pages/AgentManagement";
import { AgentTerminal } from "../src/client/workspace/AgentTerminal";
import { useAgentTasks } from "../src/client/agents/useAgentTasks";
import { agentUiMessages } from "../src/client/agents/messages";
import i18n from "../src/client/i18n";
import { formatDateTime } from "../src/client/dateTime";
import { GlobalTooltip } from "../src/client/GlobalTooltip";
import { defaultTerminalPreferences, saveTerminalPreferences } from "../src/client/terminalPreferences";
import { AGENT_IDS, AGENT_LABELS, type AgentCatalog, type AgentTask } from "../src/shared/agentProtocol";
import { MCP_GUIDE_URL, type McpStatus } from "../src/shared/mcp";
import type { User } from "../src/client/types";

let language: keyof typeof agentUiMessages = "zh-Hant";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/agents/useAgentTasks", () => ({ useAgentTasks: vi.fn() }));
vi.mock("../src/client/agents/AgentTerminalSurface", () => ({ AgentTerminalSurface: () => createElement("div", { "data-live-terminal": true }) }));
vi.mock("react-i18next", async (importOriginal) => ({ ...await importOriginal<typeof import("react-i18next")>(), useTranslation: () => ({
  t: (key: string, options?: Record<string, unknown>) => {
    const text = key.startsWith("agents.") ? agentUiMessages[language][key.slice(7) as keyof typeof agentUiMessages.en] ?? key
      : key === "common.pageOf" || key.startsWith("mcp.") ? i18n.t(key, { ...options, lng: language }) : key;
    return text.replace(/{{(\w+)}}/g, (match, name: string) => options?.[name] === undefined ? match : String(options[name]));
  },
  i18n: { resolvedLanguage: language }
}) }));

const user: User = {
  id: "admin", username: "admin", displayName: "Administrator", role: "admin",
  disabled: false, mustChangePassword: false, canCreateProjects: true, createdAt: "2026-10-25"
};
let root: Root;
let container: HTMLDivElement;
let catalog: AgentCatalog;

beforeEach(() => {
  saveTerminalPreferences(defaultTerminalPreferences);
  language = "zh-Hant";
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  catalog = { policy: { allowed: [] }, ptyAvailable: true,
    agents: AGENT_IDS.map((id) => ({ id, label: AGENT_LABELS[id], installed: id !== "claude",
      enabled: false, version: "1.0.0" })) };
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === "/api/admin/agents") return catalog as never;
    if (url === "/api/admin/settings/mcp") return { enabled: false, endpointPath: "/mcp" } as never;
    return { tasks: [], page: 1, pageSize: 50, total: 0 } as never;
  });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe("coding agent management presentation", () => {
  it("keeps the MCP service switch admin-only and saves it separately from the CLI allowlist", async () => {
    language = "zh";
    const url = "/api/admin/settings/mcp";
    const status: McpStatus = { enabled: false, endpointPath: "/team/texlite/mcp" };
    let rejectSave!: () => void;
    let attempts = 0;
    vi.mocked(api).mockImplementation(async (route, options) => {
      if (route === url && options?.method === "PATCH") {
        if (++attempts === 1) await new Promise<void>((_, reject) => { rejectSave = () => reject(new Error("Could not save")); });
        return { ...status, ...JSON.parse(String(options.body)) } as never;
      }
      if (route === url) return status as never;
      return catalog as never;
    });
    await act(async () => root.render(createElement(AgentManagement, { user: { ...user, role: "user" }, onBack() {} })));
    expect(container.querySelector(".agent-mcp-settings")).toBeNull();
    expect(vi.mocked(api).mock.calls.some(([route]) => route.startsWith("/api/admin/"))).toBe(false);
    await act(async () => root.render(createElement(AgentManagement, { user, onBack() {} })));
    const section = container.querySelector(".agent-mcp-settings")!;
    const toggle = section.querySelector<HTMLInputElement>("input")!;
    const title = section.querySelector(".agent-mcp-title")!;
    expect(title.querySelector('h2 > svg.mcp-icon[aria-hidden="true"]')).not.toBeNull();
    expect(title.querySelector("h2")?.nextElementSibling?.textContent).toBe(window.location.origin + status.endpointPath);
    const guide = title.querySelector("a")!;
    expect(guide.textContent).toBe("配置指南");
    expect(guide.getAttribute("href")).toBe(MCP_GUIDE_URL);
    expect(guide.target).toBe("_blank");
    expect(section.querySelector("details, .mcp-token-list")).toBeNull();
    expect(section.querySelector("label")?.textContent).toBe("启用 MCP 服务");
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
    await act(async () => rejectSave());
    expect(section.querySelector('[role="alert"]')?.textContent).toBe("Could not save");
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(true);
    expect(section.querySelector("code")?.textContent).toBe(window.location.origin + status.endpointPath);
    expect(api).toHaveBeenCalledWith(url, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "PATCH").every(([route]) => route === url)).toBe(true);
  });


  it("keeps row end-execution actions icon-only, retains bulk text and confirms a successful stop", async () => {
    language = "en";
    let task: AgentTask = { id: "task", title: "Revise abstract", projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
      agentId: "codex", state: "running", cleanupState: "none", errorCode: null, createdAt: "2026-10-25", updatedAt: "2026-10-25",
      startedAt: "2026-10-25", endedAt: null, exitCode: null, nativeSessionId: "native-task", canResume: true };
    let finish!: () => void;
    vi.mocked(api).mockImplementation(async (url, options) => {
      if (url === "/api/admin/agent-tasks/task/stop" && options?.method === "POST") {
        await new Promise<void>((resolve) => { finish = resolve; });
        task = { ...task, state: "stopped" };
        return { task } as never;
      }
      return url === "/api/admin/agents" ? catalog : { tasks: [task], page: 1, pageSize: 50, total: 1 } as never;
    });
    await act(async () => root.render(createElement(AgentManagement, { user, onBack() {} })));
    await act(async () => vi.advanceTimersByTime(150));
    const end = container.querySelector<HTMLButtonElement>(`.agent-row-actions [aria-label="${agentUiMessages.en.end}"]`)!;
    expect(end.getAttribute("title")).toBe(agentUiMessages.en.end);
    expect(end.querySelector(".lucide-circle-off")).not.toBeNull();
    expect(end.querySelector('[role="status"]')?.classList.contains("sr-only")).toBe(true);
    expect(container.querySelector(".agent-bulk-actions")).toBeNull();
    await act(async () => container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click());
    expect(container.querySelector(".agent-bulk-actions button")?.textContent).toBe(agentUiMessages.en.batchEnd);
    await act(async () => end.click());
    expect(end.disabled).toBe(true);
    expect(end.querySelector(".agent-action-confirmation")).toBeNull();
    await act(async () => finish());
    expect(end.querySelector(".agent-action-confirmation")).not.toBeNull();
    expect(end.querySelector('[role="status"]')?.textContent).toBe("common.done");
    expect(api).toHaveBeenCalledWith("/api/admin/agent-tasks/task/stop", { method: "POST" });
    await act(async () => vi.advanceTimersByTime(2000));
    expect(end.querySelector(".lucide-circle-off")).not.toBeNull();
    expect(end.disabled).toBe(true);
    await act(async () => end.click());
    expect(vi.mocked(api).mock.calls.filter(([url]) => url === "/api/admin/agent-tasks/task/stop")).toHaveLength(1);
  });

  it.each(["admin", "user"] as const)("summarizes bulk deletion without listing task names and retains actionable failures (%s)", async (role) => {
    language = "en";
    const prefix = role === "admin" ? "/api/admin/agent-tasks" : "/api/agent-tasks";
    const tasks: AgentTask[] = [1, 2, 3].map((number) => ({
      id: `task-${number}`, title: `Private task ${number}`, projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
      agentId: "codex", state: "stopped", cleanupState: "none", errorCode: null, createdAt: "2026-10-25", updatedAt: "2026-10-25",
      startedAt: null, endedAt: null, exitCode: 0, nativeSessionId: null, canResume: false
    }));
    let rejectOnce = true;
    vi.mocked(api).mockImplementation(async (url, options) => {
      if (options?.method === "DELETE") {
        if (url === `${prefix}/task-2` && rejectOnce) { rejectOnce = false; throw new Error("Cleanup failed"); }
        return {} as never;
      }
      return url === "/api/admin/agents" || url === "/api/agents" ? catalog
        : { tasks, page: 1, pageSize: 50, total: tasks.length } as never;
    });
    await act(async () => root.render(createElement(AgentManagement, { user: { ...user, role }, onBack() {} })));
    await act(async () => vi.advanceTimersByTime(150));
    await act(async () => container.querySelector<HTMLButtonElement>(".agent-row-actions .agent-danger")!.click());
    expect(document.querySelector(".management-dialog .agent-delete-item strong")?.textContent).toBe(tasks[0].title);
    await act(async () => document.querySelector<HTMLButtonElement>(".management-dialog .dialog-footer button")!.click());
    await act(async () => container.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click());
    const deleteSelected = container.querySelector<HTMLButtonElement>(".agent-bulk-actions .agent-danger")!;
    await act(async () => deleteSelected.click());
    let dialog = document.querySelector<HTMLElement>(".management-dialog")!;
    expect(dialog.textContent).toContain("Selected: 3");
    expect(dialog.textContent).toContain(agentUiMessages.en.bulkDeleteDescription);
    expect(dialog.querySelector(".agent-delete-item")).toBeNull();
    for (const task of tasks) expect(dialog.textContent).not.toContain(task.title);
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "DELETE")).toHaveLength(0);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".dialog-footer button")!.click());
    expect(document.querySelector(".management-dialog")).toBeNull();
    await act(async () => deleteSelected.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".management-dialog .dialog-footer .danger")!.click());
    dialog = document.querySelector<HTMLElement>(".management-dialog")!;
    expect(dialog.querySelectorAll(".agent-delete-item")).toHaveLength(1);
    expect(dialog.querySelector("strong")?.textContent).toBe(tasks[1].title);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Cleanup failed");
    expect(dialog.textContent).not.toContain(tasks[0].title);
    expect(dialog.textContent).not.toContain(tasks[2].title);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".dialog-footer .danger")!.click());
    expect(document.querySelector(".management-dialog")).toBeNull();
    const deletedUrls = vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "DELETE").map(([url]) => url);
    expect(deletedUrls).toEqual([`${prefix}/task-1`, `${prefix}/task-2`, `${prefix}/task-3`, `${prefix}/task-2`]);
  });

  it("confirms policy saves on the button only after success and preserves failure messages", async () => {
    await act(async () => root.render(createElement(AgentManagement, { user, onBack() {} })));
    const save = container.querySelector<HTMLButtonElement>(".agent-policy-actions .save-button")!;
    expect(save.querySelector(".lucide-save")).not.toBeNull();
    expect(save.classList.contains("primary")).toBe(false);
    expect(container.querySelector(".dashboard-back-button")?.textContent).toBe("navigation.backToProjects");
    let finish!: (value: AgentCatalog) => void;
    vi.mocked(api).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => save.click());
    expect(save.disabled).toBe(true);
    expect(save.textContent).toBe("common.save");
    await act(async () => finish(catalog));
    expect(save.textContent).toBe("editor.saved");
    expect(save.querySelector(".save-button-confirmation")).not.toBeNull();
    expect(container.querySelector(".agent-inline-notice")).toBeNull();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(save.textContent).toBe("common.save");
    expect(save.querySelector(".lucide-save")).not.toBeNull();
    vi.mocked(api).mockRejectedValueOnce(new Error("Policy save failed"));
    await act(async () => save.click());
    expect(save.textContent).toBe("common.save");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Policy save failed");
  });
  it("shows shared new-session guidance with an information icon across agents and locales, even while running", async () => {
    const locales = ["en", "zh", "zh-Hant"] as const;
    container.dataset.texliteTooltips = "off";
    for (const [index, agentId] of AGENT_IDS.entries()) {
      language = locales[index % locales.length];
      const task: AgentTask = { id: `task-${agentId}`, projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
        agentId, title: "Revise abstract", state: "running", cleanupState: "none", errorCode: null,
        createdAt: "2026-10-25", updatedAt: "2026-10-25", startedAt: "2026-10-25", endedAt: null, exitCode: null,
        nativeSessionId: "native-conversation", canResume: true };
      vi.mocked(useAgentTasks).mockReturnValue({ catalog, result: { tasks: [task], page: 1, pageSize: 50, total: 1, activeTaskId: task.id },
        selected: task, selectedId: task.id, page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
        acceptTask: vi.fn(), refreshTasks: vi.fn(), mutate: async (operation) => operation() });
      await act(async () => root.render(createElement(Fragment, null,
        createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide() {} }), createElement(GlobalTooltip))));
      const hints = container.querySelectorAll<HTMLButtonElement>(".agent-terminal-heading .agent-session-help");
      expect(hints).toHaveLength(1);
      const hint = hints[0];
      expect(hint.disabled).toBe(false);
      expect(hint.querySelector(".lucide-info")?.getAttribute("aria-hidden")).toBe("true");
      expect(hint.querySelector(".lucide-triangle-alert")).toBeNull();
      expect(hint.hasAttribute("title")).toBe(false);
      expect(hint.getAttribute("aria-label")).toBe(agentUiMessages[language].sessionManagementHint);
      expect(hint.hasAttribute("data-tooltip")).toBe(false);
      await act(async () => hint.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
      await act(async () => hint.click());
      expect(document.querySelector(".info-popover-content")?.textContent).toBe(agentUiMessages[language].sessionManagementHint);
      expect(document.querySelector(".info-popover-content")?.textContent).toContain("/new");
      expect(document.querySelector(".info-popover-content")?.textContent).toContain("/clear");
      await act(async () => hint.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
      expect(document.querySelector(".info-popover-content")).not.toBeNull();
      await act(async () => hint.click());
      expect(document.querySelector(".info-popover-content")).toBeNull();
    }
  });

  it.each([null, 0, 7])("keeps terminal hints concise and shows only abnormal exit codes: %s", async (exitCode) => {
    const task: AgentTask = { id: "task", projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
      agentId: "codex", title: "Revise abstract", state: exitCode === null ? "ready" : "exited", cleanupState: "none", errorCode: null,
      createdAt: "2026-10-25", updatedAt: "2026-10-25", startedAt: null, endedAt: null, exitCode,
      nativeSessionId: exitCode === null ? null : "native-conversation", canResume: exitCode !== null };
    catalog.agents[0].enabled = true;
    vi.mocked(useAgentTasks).mockReturnValue({ catalog, result: { tasks: [task], page: 1, pageSize: 50, total: 1 },
      selected: task, selectedId: task.id, page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
      acceptTask: vi.fn(), refreshTasks: vi.fn(), mutate: async (operation) => operation() });
    await act(async () => root.render(createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide() {} })));
    const empty = container.querySelector(".agent-task-empty");
    expect(empty?.querySelector("p")?.textContent).toBe("啟動或繼續此任務。");
    expect(Boolean(empty?.querySelector("small"))).toBe(exitCode !== null && exitCode !== 0);
    if (exitCode === 7) expect(empty?.querySelector("small")?.textContent).toBe(i18n.t("agents.exitCode", { lng: language, code: exitCode }));
    const launchLabel = task.canResume ? "繼續任務" : "啟動";
    const launchButtons = [...container.querySelectorAll<HTMLButtonElement>(".agent-task-toolbar button")]
      .filter((button) => button.textContent === "啟動" || button.textContent === "繼續任務" || button.textContent?.includes("新一輪"));
    expect(launchButtons).toHaveLength(1);
    expect(launchButtons[0].textContent).toBe(launchLabel);
    vi.mocked(api).mockResolvedValueOnce({ task });
    await act(async () => launchButtons[0].click());
    expect(api).toHaveBeenCalledWith("/api/agent-tasks/task/start", { method: "POST" });
  });

  it("labels first launches Start and stopped executions Resume, even before a native conversation exists", async () => {
    language = "en";
    catalog.agents[0].enabled = true;
    const cases: Array<{ state: AgentTask["state"]; startedAt: string | null; canResume: boolean; label: string }> = [
      { state: "ready", startedAt: null, canResume: false, label: "Start" },
      { state: "stopped", startedAt: "2026-10-25", canResume: false, label: "Resume" },
      { state: "stopped", startedAt: "2026-10-25", canResume: true, label: "Resume" },
      { state: "exited", startedAt: "2026-10-25", canResume: false, label: "Resume" },
      { state: "interrupted", startedAt: null, canResume: false, label: "Resume" },
      { state: "failed", startedAt: null, canResume: false, label: "Start" },
      { state: "failed", startedAt: "2026-10-25", canResume: false, label: "Resume" }
    ];
    for (const { state, startedAt, canResume, label } of cases) {
      const task: AgentTask = { id: "task", projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
        agentId: "codex", title: "Revise abstract", state, cleanupState: "none", errorCode: null,
        createdAt: "2026-10-25", updatedAt: "2026-10-25", startedAt, endedAt: null, exitCode: null,
        nativeSessionId: canResume ? "native-conversation" : null, canResume };
      const acceptTask = vi.fn();
      vi.mocked(useAgentTasks).mockReturnValue({ catalog, result: { tasks: [task], page: 1, pageSize: 50, total: 1 },
        selected: task, selectedId: task.id, page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
        acceptTask, refreshTasks: vi.fn(), mutate: async (operation) => operation() });
      await act(async () => root.render(createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide() {} })));
      const launch = container.querySelector<HTMLButtonElement>(".agent-task-toolbar button")!;
      expect(launch.textContent).toBe(label);
      expect(launch.disabled).toBe(false);
      const running = { ...task, state: "running" as const };
      vi.mocked(api).mockResolvedValueOnce({ task: running });
      vi.mocked(api).mockClear();
      await act(async () => launch.click());
      expect(api).toHaveBeenCalledExactlyOnceWith("/api/agent-tasks/task/start", { method: "POST" });
      expect(acceptTask).toHaveBeenCalledWith(running);
    }
  });

  it("visibly reminds active task owners to end execution without turning hide into stop", async () => {
    const task: AgentTask = { id: "task", projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
      agentId: "codex", title: "Revise abstract", state: "running", cleanupState: "none", errorCode: null,
      createdAt: "2026-10-25", updatedAt: "2026-10-25", startedAt: "2026-10-25", endedAt: null, exitCode: null,
      nativeSessionId: "native-conversation", canResume: true };
    const onHide = vi.fn();
    const acceptTask = vi.fn();
    catalog.agents[0].enabled = true;
    vi.mocked(useAgentTasks).mockReturnValue({ catalog, result: { tasks: [task], page: 1, pageSize: 50, total: 1, activeTaskId: task.id },
      selected: task, selectedId: task.id, page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
      acceptTask, refreshTasks: vi.fn(), mutate: async (operation) => operation() });
    const render = () => act(async () => root.render(createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide })));
    await render();
    const reminder = container.querySelector(".agent-execution-reminder");
    expect(reminder?.textContent).toBe(agentUiMessages["zh-Hant"].endReminder);
    expect(reminder?.querySelector(".lucide-triangle-alert")?.getAttribute("aria-hidden")).toBe("true");
    expect(reminder?.closest(".agent-terminal-body")).toBeNull();
    expect(reminder?.hasAttribute("title")).toBe(false);

    const liveTerminal = container.querySelector("[data-live-terminal]");
    await act(async () => saveTerminalPreferences({ ...defaultTerminalPreferences, showExecutionReminder: false }));
    expect(container.querySelector(".agent-execution-reminder")).toBeNull();
    expect(container.querySelector("[data-live-terminal]")).toBe(liveTerminal);
    expect(api).not.toHaveBeenCalled();
    await act(async () => saveTerminalPreferences(defaultTerminalPreferences));
    expect(container.querySelector(".agent-execution-reminder")).not.toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${agentUiMessages["zh-Hant"].hide}"]`)!.click());
    expect(onHide).toHaveBeenCalledOnce();
    expect(api).not.toHaveBeenCalled();

    const stopped = { ...task, state: "stopped" as const };
    vi.mocked(api).mockResolvedValueOnce({ task: stopped });
    const end = [...container.querySelectorAll<HTMLButtonElement>(".agent-task-toolbar button")].find((button) => button.textContent === agentUiMessages["zh-Hant"].end)!;
    await act(async () => end.click());
    expect(api).toHaveBeenCalledWith("/api/agent-tasks/task/stop", { method: "POST" });
    expect(acceptTask).toHaveBeenCalledWith(stopped);
    for (const state of ["stopping", "stopped", "starting"] as const) {
      task.state = state;
      await render();
      expect(Boolean(container.querySelector(".agent-execution-reminder"))).toBe(state === "starting");
    }
  });

  it.each([true, false])("shows separate user/time metadata and the task owner's username tooltip (own task=%s)", async (ownTask) => {
    const task: AgentTask = { id: "task", projectId: "private-paper", projectName: "Private paper",
      userId: ownTask ? user.id : "writer", userName: ownTask ? user.displayName : "Writer", userUsername: ownTask ? user.username : "writer",
      agentId: "codex", title: "Check citations", state: "stopped", cleanupState: "none", errorCode: null, createdAt: "2026-10-25T00:00:00Z",
      updatedAt: "2026-10-25T12:30:00Z", startedAt: null, endedAt: null, exitCode: 0, nativeSessionId: null, canResume: false };
    vi.mocked(api).mockImplementation(async (url) => url === "/api/admin/agents" ? catalog
      : { tasks: [task], page: 1, pageSize: 50, total: 1 } as never);
    await act(async () => root.render(createElement(Fragment, null,
      createElement(AgentManagement, { user, onBack() {} }), createElement(GlobalTooltip))));
    await act(async () => vi.advanceTimersByTime(150));
    expect(container.querySelector('th[aria-sort="descending"]')?.textContent).toBe(agentUiMessages[language].updated);
    const cells = container.querySelectorAll("tbody tr td");
    expect(cells[1].textContent).toBe(task.title);
    expect(cells[1].querySelector("time, small")).toBeNull();
    expect(cells[2].textContent).toBe(task.projectName);
    expect(cells[2].querySelector("a, button")).toBeNull();
    const owner = cells[3].querySelector<HTMLElement>("[data-tooltip]")!;
    expect(owner.textContent).toBe(task.userName);
    expect(owner.tabIndex).toBe(0);
    expect(owner.hasAttribute("title")).toBe(false);
    await act(async () => owner.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')?.textContent).toBe(`@${task.userUsername}`);
    await act(async () => owner.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    const time = cells[6].querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(task.updatedAt);
    expect(time?.getAttribute("data-tooltip")).toBe("建立時間：" + formatDateTime(task.createdAt, "zh-Hant"));
    expect(time?.hasAttribute("title")).toBe(false);
    expect(time?.tabIndex).toBe(0);
    expect(cells[6].getAttribute("data-label")).toBe(agentUiMessages[language].updated);
    expect(cells[2].getAttribute("data-label")).toBe(agentUiMessages[language].project);
    expect(cells[7].querySelectorAll("button")).toHaveLength(2);
    expect(time?.textContent).toBe(formatDateTime(task.updatedAt, "zh-Hant", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }));
    vi.mocked(api).mockResolvedValue({ tasks: [{ ...task, userUsername: null }], page: 1, pageSize: 50, total: 1 });
    await act(async () => vi.advanceTimersByTime(5_000));
    const deletedOwner = container.querySelector<HTMLElement>(".agent-table-user")!;
    expect(deletedOwner.textContent).toBe(task.userName);
    expect(deletedOwner.hasAttribute("data-tooltip")).toBe(false);
    expect(deletedOwner.hasAttribute("tabindex")).toBe(false);
  });

  it("renders all agent cards with icons and allow controls, without a master switch", async () => {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(AgentManagement, { user, onBack() {} }), createElement(GlobalTooltip))));
    const cards = [...container.querySelectorAll<HTMLLabelElement>(".agent-catalog-item")];
    expect(container.querySelector("h1")?.textContent).toBe("Coding Agent CLI");
    expect(cards).toHaveLength(AGENT_IDS.length);
    cards.forEach((card, index) => {
      expect(card.querySelector("strong")?.textContent).toBe(AGENT_LABELS[AGENT_IDS[index]]);
      const icon = card.querySelector(".agent-identity-icon");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.getAttribute("data-agent")).toBe(AGENT_IDS[index]);
      expect(card.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
      expect(card.querySelectorAll("small")).toHaveLength(1);
    });
    expect(container.querySelector('svg.agent-identity-icon[data-agent="claude"]')?.getAttribute("fill")).toBe("#D97757");
    expect(container.querySelector('svg.agent-identity-icon[data-agent="opencode"]')?.getAttribute("fill")).toBe("currentColor");
    expect(container.querySelector('.agent-policy-heading input[type="checkbox"]')).toBeNull();
    expect(container.querySelector(".agent-policy-heading strong")?.textContent).toBe(agentUiMessages["zh-Hant"].allowedAgents);
    const help = container.querySelector<HTMLButtonElement>(".agent-policy-heading .agent-policy-help")!;
    expect(help.getAttribute("aria-label")).toBe(agentUiMessages["zh-Hant"].usageHint);
    expect(help.hasAttribute("title")).toBe(false);
    await act(async () => help.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => help.click());
    expect(document.querySelector(".info-popover-content")?.textContent).toBe(agentUiMessages["zh-Hant"].usageHint);
    await act(async () => help.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.querySelector(".info-popover-content")).not.toBeNull();
    await act(async () => help.click());
    expect(document.querySelector(".info-popover-content")).toBeNull();
    expect(container.querySelector(".agent-list-reminder")?.textContent).toBe(agentUiMessages["zh-Hant"].endReminder);
    expect(container.querySelector(".agent-list-reminder .lucide-triangle-alert")?.getAttribute("aria-hidden")).toBe("true");
    expect(cards.find((card) => card.textContent?.includes("Claude Code"))?.classList.contains("unavailable")).toBe(true);
    await act(async () => vi.advanceTimersByTime(150));
    expect(container.querySelector(".agent-task-empty p")?.textContent).toBe(agentUiMessages["zh-Hant"].noTasksHint);
    expect(container.querySelector(".project-pagination small")).toBeNull();
    const paginationButtons = [...container.querySelectorAll<HTMLButtonElement>(".agent-pagination > button")];
    expect(paginationButtons).toHaveLength(2);
    expect(paginationButtons.map((button) => button.textContent)).toEqual([agentUiMessages["zh-Hant"].previous, agentUiMessages["zh-Hant"].next]);
    expect(container.querySelector('option[value="archived"]')).toBeNull();
  });

  it.each(["user", "admin"] as const)("lets the %s hide task-list reminders through Terminal preferences", async (role) => {
    await act(async () => root.render(createElement(AgentManagement, { user: { ...user, role }, onBack() {} })));
    if (role === "user") expect(container.querySelector(".agent-policy-help")).toBeNull();
    expect(container.querySelector(".agent-list-reminder")?.textContent).toBe(agentUiMessages["zh-Hant"].endReminder);
    await act(async () => saveTerminalPreferences({ ...defaultTerminalPreferences, showExecutionReminder: false }));
    expect(container.querySelector(".agent-list-reminder")).toBeNull();
    await act(async () => saveTerminalPreferences(defaultTerminalPreferences));
    expect(container.querySelector(".agent-list-reminder")).not.toBeNull();
  });

  it.each(["admin", "user"] as const)("paginates %s task management at 50 tasks per page", async (role) => {
    let total = 50;
    const prefix = role === "admin" ? "/api/admin/agent-tasks" : "/api/agent-tasks";
    vi.mocked(api).mockImplementation(async (url) => {
      if (url === "/api/admin/agents" || url === "/api/agents") return catalog as never;
      const page = Number(new URL(url, "http://localhost").searchParams.get("page"));
      return { tasks: [], page, pageSize: 50, total } as never;
    });
    await act(async () => root.render(createElement(AgentManagement, { user: { ...user, role }, onBack() {} })));
    await act(async () => vi.advanceTimersByTime(150));
    const buttons = () => container.querySelectorAll<HTMLButtonElement>(".agent-pagination > button");
    const label = () => container.querySelector(".agent-pagination > span")?.textContent;
    expect(label()).toBe("第 1 / 1 頁");
    expect(buttons()[0].disabled).toBe(true);
    expect(buttons()[1].disabled).toBe(true);

    total = 51;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(label()).toBe("第 1 / 2 頁");
    expect(buttons()[1].disabled).toBe(false);
    await act(async () => buttons()[1].click());
    await act(async () => vi.advanceTimersByTime(150));
    expect(api).toHaveBeenCalledWith(`${prefix}?page=2`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(label()).toBe("第 2 / 2 頁");
    expect(buttons()[0].disabled).toBe(false);
    expect(buttons()[1].disabled).toBe(true);
    await act(async () => buttons()[0].click());
    await act(async () => vi.advanceTimersByTime(150));
    expect(label()).toBe("第 1 / 2 頁");
  });

  it("shows terminal pagination only beyond 50 tasks and navigates using the returned page", async () => {
    const task: AgentTask = { id: "task", projectId: "paper", projectName: "Paper", userId: user.id, userName: user.displayName,
      agentId: "codex", title: "Check citations", state: "ready", cleanupState: "none", errorCode: null,
      createdAt: "2026-10-25", updatedAt: "2026-10-25", startedAt: null, endedAt: null, exitCode: null,
      nativeSessionId: null, canResume: false };
    const state: ReturnType<typeof useAgentTasks> = { catalog, result: { tasks: [task], page: 1, pageSize: 50, total: 50 },
      selected: task, selectedId: task.id, page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
      acceptTask: vi.fn(), refreshTasks: vi.fn(), mutate: async (operation) => operation() };
    const render = () => act(async () => {
      vi.mocked(useAgentTasks).mockReturnValue(state);
      root.render(createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide() {} }));
    });
    const previous = () => container.querySelector<HTMLButtonElement>(`[aria-label="${agentUiMessages["zh-Hant"].previous}"]`);
    const next = () => container.querySelector<HTMLButtonElement>(`[aria-label="${agentUiMessages["zh-Hant"].next}"]`);
    await render();
    expect(previous()).toBeNull();
    expect(next()).toBeNull();
    state.result.total = 51;
    await render();
    expect(container.querySelector(".agent-task-toolbar > small")?.textContent).toBe("1 / 2");
    expect(previous()?.disabled).toBe(true);
    expect(next()?.disabled).toBe(false);
    await act(async () => next()!.click());
    expect(state.setPage).toHaveBeenCalledWith(2);
    state.result.page = 2;
    await render();
    expect(container.querySelector(".agent-task-toolbar > small")?.textContent).toBe("2 / 2");
    expect(previous()?.disabled).toBe(false);
    expect(next()?.disabled).toBe(true);
    await act(async () => previous()!.click());
    expect(state.setPage).toHaveBeenLastCalledWith(1);
  });

  it("presents project execution contention as a warning with an accessible decorative icon", async () => {
    vi.mocked(useAgentTasks).mockReturnValue({ catalog,
      result: { tasks: [], page: 1, pageSize: 50, total: 0, activeTaskId: "another-task" }, selected: null,
      selectedId: "", page: 1, busy: false, error: "", setPage: vi.fn(), setSelectedId: vi.fn(), setError: vi.fn(),
      acceptTask: vi.fn(), refreshTasks: vi.fn(), mutate: async (operation) => operation() });
    await act(async () => root.render(createElement(AgentTerminal, { projectId: "paper", readOnly: false, onHide() {} })));
    const warning = container.querySelector('.agent-inline-warning[role="status"]');
    expect(warning?.textContent).toBe("errors.codes.AGENT_PROJECT_BUSY");
    expect(warning?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(warning?.querySelector(".lucide-triangle-alert")).not.toBeNull();
    expect(warning?.classList.contains("agent-inline-notice")).toBe(false);
  });
});
