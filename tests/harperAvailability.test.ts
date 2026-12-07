// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../src/client/api";
import { useHarperAvailability, type HarperAvailability } from "../src/client/workspace/useHarperAvailability";

vi.mock("../src/client/api", () => ({ api: vi.fn() }));

it("probes Harper only when needed and ignores a previous project's availability", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let current!: HarperAvailability;
  const Probe = ({ project, enabled }: { project: string; enabled: boolean }) => {
    current = useHarperAvailability(project, enabled);
    return null;
  };
  const render = (project: string, enabled: boolean) => act(async () => root.render(createElement(Probe, { project, enabled })));
  let finish!: (result: { available: boolean }) => void;
  try {
    await render("first", false);
    expect(api).not.toHaveBeenCalled();
    vi.mocked(api).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await render("first", true);
    const oldSignal = vi.mocked(api).mock.calls[0]?.[1]?.signal;
    expect(current.status).toBe("checking");
    vi.mocked(api).mockResolvedValueOnce({ available: false });
    await render("second", true);
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => finish({ available: true }));
    expect(current.status).toBe("unavailable");
    vi.mocked(api).mockResolvedValueOnce({ available: true });
    await act(async () => current.recheck());
    expect(current.status).toBe("available");
  } finally {
    await act(async () => root.unmount());
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  }
});
