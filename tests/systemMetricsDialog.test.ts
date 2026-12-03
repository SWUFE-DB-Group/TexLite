// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/client/api";
import { GlobalTooltip } from "../src/client/GlobalTooltip";
import { SystemMetricsDialog } from "../src/client/SystemMetricsDialog";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));
vi.mock("../src/client/Dialog", () => ({
  Modal: ({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) => open ? createElement("section", { className, role: "dialog" }, children) : null
}));

let root: Root;
let host: HTMLDivElement;
const metrics = {
  uptimeSeconds: 300, memory: { rssBytes: 256 * 1048576, heapUsedBytes: 0, heapTotalBytes: 0 },
  systemMemory: { scope: "host", usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
  texMemory: { rssBytes: 512 * 1048576, processCount: 1 },
  cpu: { scope: "host", status: "ready", texlitePercent: 12, otherPercent: 18, idlePercent: 70 },
  compileQueue: { running: 1, concurrency: 10, pending: 0 },
  collaboration: { rooms: 1, sessions: 2, dirtyFiles: 0 },
  eventLoopDelay: { p50Ms: 1, p95Ms: 2, maxMs: 3 }, durationsMs: {}
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api).mockReset().mockResolvedValue(metrics);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("system resource tooltips", () => {
  it.each([
    [1, 1, 2, "1 session", "1 room · 2 dirty files"],
    [2, 2, 1, "2 sessions", "2 rooms · 1 dirty file"],
    [0, 0, 0, "0 sessions", "0 rooms · 0 dirty files"]
  ])("pluralizes sessions, rooms and dirty files independently (%i, %i, %i)", async (sessions, rooms, dirtyFiles, value, detail) => {
    await i18n.changeLanguage("en");
    vi.mocked(api).mockResolvedValue({ ...metrics, collaboration: { sessions, rooms, dirtyFiles } });
    await act(async () => root.render(createElement(SystemMetricsDialog, { open: true, onOpenChange: () => {} })));
    const collaboration = host.querySelectorAll(".metric-runtime-item")[2];
    expect(collaboration.querySelector("strong")?.textContent).toBe(value);
    const help = collaboration.querySelector<HTMLButtonElement>(".metric-runtime-detail")!;
    expect(help.hasAttribute("data-tooltip")).toBe(false);
    await act(async () => help.click());
    expect(document.querySelector(".info-popover-content")?.textContent).toBe(detail);
    await act(async () => help.click());
    expect(document.querySelector(".info-popover-content")).toBeNull();
  });

  it.each([
    [{ p50Ms: 0.1, p95Ms: 0.2, maxMs: 80.5 }, ["0.1 ms", "0.2 ms", "80.5 ms"]],
    [{ p50Ms: null, p95Ms: null, maxMs: null }, ["—", "—", "—"]]
  ])("renders corrected lag or missing samples without adding the interval again", async (eventLoopDelay, values) => {
    vi.mocked(api).mockResolvedValue({ ...metrics, eventLoopDelay });
    await act(async () => root.render(createElement(SystemMetricsDialog, { open: true, onOpenChange: () => {} })));
    expect([...host.querySelectorAll(".metric-latency dd")].map((node) => node.textContent)).toEqual(values);
    expect(host.querySelector(".metric-latency dl")?.getAttribute("aria-label")).not.toContain("null");
  });

  it("shows metric explanations only when their heading info buttons are clicked", async () => {
    await act(async () => root.render(createElement(SystemMetricsDialog, { open: true, onOpenChange: () => {} })));
    const modal = host.querySelector('[role="dialog"]')!;
    const notes = [
      ["metrics.hostMemory", "metrics.memoryNote"],
      ["metrics.hostCpu", "metrics.cpuNote"],
      ["metrics.eventLoop", "metrics.eventLoopNote"]
    ] as const;
    const triggers = modal.querySelectorAll<HTMLButtonElement>("h3 .info-popover-trigger");
    expect(triggers).toHaveLength(notes.length);
    for (const [index, [title, note]] of notes.entries()) {
      const trigger = triggers[index]!;
      const content = i18n.t(note);
      expect(modal.textContent).not.toContain(content);
      expect(trigger.getAttribute("aria-label")).toBe(i18n.t("metrics.aboutMetric", { metric: i18n.t(title) }));
      await act(async () => trigger.click());
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(modal.querySelector(".info-popover-content")?.textContent).toBe(content);
      await act(async () => trigger.click());
      expect(modal.querySelector(".info-popover-content")).toBeNull();
    }
  });

  it("uses a single custom tooltip for bars and segments, without native titles", async () => {
    await act(async () => root.render(createElement(Fragment, null,
      createElement(SystemMetricsDialog, { open: true, onOpenChange: () => {} }), createElement(GlobalTooltip)
    )));
    const bars = host.querySelectorAll<HTMLElement>(".metric-resource-bar");
    expect(bars).toHaveLength(2);
    for (const bar of bars) {
      for (const target of [bar, ...bar.querySelectorAll<HTMLElement>("[data-tooltip]")]) {
        expect(target.closest("[title]")).toBeNull();
        await act(async () => { target.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
        const tips = host.querySelectorAll('[role="tooltip"]');
        expect(tips).toHaveLength(1);
        expect(tips[0].textContent).toBe(target.getAttribute("data-tooltip"));
        expect(target.closest("[title]")).toBeNull();
        await act(async () => { target.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
        expect(host.querySelector('[role="tooltip"]')).toBeNull();
      }
      await act(async () => { bar.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      expect(host.querySelector('[role="tooltip"]')?.textContent).toBe(bar.getAttribute("data-tooltip"));
      await act(async () => { bar.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body })); });
    }
  });
});
