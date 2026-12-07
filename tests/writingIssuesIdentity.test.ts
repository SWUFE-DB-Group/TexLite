// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lintLatex, type SpellCheckIssue } from "../src/client/spellCheck";
import { lintChktex } from "../src/client/chktex";
import { useChktex } from "../src/client/workspace/useChktex";
import { useSpellCheck } from "../src/client/workspace/useSpellCheck";
import { WritingCheckResults } from "../src/client/workspace/WritingCheckResults";
import i18n from "../src/client/i18n";

vi.mock("../src/client/spellCheck", async (original) => ({ ...await original<typeof import("../src/client/spellCheck")>(), lintLatex: vi.fn() }));
vi.mock("../src/client/chktex", async (original) => ({ ...await original<typeof import("../src/client/chktex")>(), lintChktex: vi.fn() }));

describe("writing issue identity", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    vi.useFakeTimers();
    vi.mocked(lintLatex).mockReset();
    vi.mocked(lintChktex).mockReset();
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

  const dictionaryWords: string[] = [];
  const issue: SpellCheckIssue = { from: 5, to: 10, word: "paper", kind: "spelling", message: "Check spelling.", suggestions: [] };
  const earlier: SpellCheckIssue = { from: 0, to: 4, word: "This", kind: "latex", message: "Check spacing.", suggestions: [] };
  let check: ReturnType<typeof useSpellCheck>;
  const Probe = ({ chktexEnabled, content }: { chktexEnabled: boolean; content: string }) => {
    const source = { projectId: "p", activeFile: "main.tex", content };
    const chktex = useChktex({ ...source, active: chktexEnabled });
    check = useSpellCheck({ ...source, active: true, dictionaryWords, chktex });
    return createElement(WritingCheckResults, { checks: check.overview });
  };
  const render = (chktexEnabled: boolean, content = "This paper") => act(async () => root.render(createElement(Probe, { chktexEnabled, content })));
  const advance = (milliseconds: number) => act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await vi.dynamicImportSettled();
  });
  const next = () => host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t("projectSettings.spellCheckNext")}"]`)!;

  // The editor closes its suggestions menu when this list changes, and an
  // unrelated render (such as the editor losing focus) must not count.
  it("keeps the same list across unrelated renders when there are no issues", async () => {
    const seen: SpellCheckIssue[][] = [];
    const dictionaryWords: string[] = [];
    const Probe = () => {
      const chktex = useChktex({ active: false, projectId: "p", activeFile: "main.tex", content: "text" });
      const spelling = useSpellCheck({ active: true, harperEnabled: false, projectId: "p", activeFile: "main.tex", content: "text", dictionaryWords, chktex });
      seen.push(spelling.issues);
      return null;
    };
    await act(async () => root.render(createElement(Probe)));
    const settled = seen.length;
    await act(async () => root.render(createElement(Probe)));
    expect(seen.length).toBeGreaterThan(settled);
    expect(seen.at(-1)).toBe(seen[settled - 1]);
  });

  it.each([1, 2])("starts navigation at the first of %i reported issues", async (total) => {
    vi.mocked(lintLatex).mockResolvedValueOnce(total === 1 ? [issue] : [{ ...earlier, kind: "grammar" }, issue]);
    await render(false);
    await advance(700);
    expect(check.overview.summary?.total).toBe(total);
    expect(check.overview.index).toBe(-1);
    expect(check.jump).toBeNull();
    expect(next().disabled).toBe(false);
    await act(async () => next().click());
    expect(check.overview.index).toBe(0);
    expect(check.jump?.from).toBe(total === 1 ? issue.from : earlier.from);
    expect(next().disabled).toBe(total === 1);
  });

  it("can locate the same single issue again after the first jump", async () => {
    vi.mocked(lintLatex).mockResolvedValueOnce([issue]);
    await render(false);
    await advance(700);
    await act(async () => next().click());
    const firstJump = check.jump!;
    const locate = host.querySelector<HTMLButtonElement>(`button[title="${i18n.t("projectSettings.spellCheckLocateCurrent")}"]`)!;
    expect(locate.disabled).toBe(false);
    await act(async () => locate.click());
    expect(check.jump).toEqual({ from: firstJump.from, to: firstJump.to, nonce: firstJump.nonce + 1 });
  });

  it.each(["Harper", "ChkTeX"])("can navigate another tool's results when %s fails", async (failed) => {
    if (failed === "Harper") {
      vi.mocked(lintLatex).mockRejectedValueOnce(new Error("unavailable"));
      vi.mocked(lintChktex).mockResolvedValueOnce([earlier]);
    } else {
      vi.mocked(lintLatex).mockResolvedValueOnce([issue]);
      vi.mocked(lintChktex).mockRejectedValueOnce(new Error("unavailable"));
    }
    await render(true);
    await advance(2_000);
    expect(check.overview.statuses).toEqual(failed === "Harper" ? { harper: "failed", chktex: "ready" } : { harper: "ready", chktex: "failed" });
    expect(host.textContent).toContain(i18n.t("projectSettings.writingCheckFailed", { tool: failed }));
    expect(check.overview.summary?.total).toBe(1);
    await act(async () => next().click());
    expect(check.jump?.from).toBe(failed === "Harper" ? earlier.from : issue.from);
  });

  it("falls back to browser checking and retries Harper without user interaction", async () => {
    vi.mocked(lintLatex).mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce([issue]);
    await render(false);
    await advance(700);
    expect(check.nativeFallback).toBe(true);
    expect(check.overview.statuses.harper).toBe("failed");
    await advance(15_000);
    await advance(700);
    expect(lintLatex).toHaveBeenCalledTimes(2);
    expect(check.nativeFallback).toBe(false);
    expect(check.overview.statuses.harper).toBe("ready");
  });

  it("preserves the selected issue when slower results arrive, and clears it on edit", async () => {
    vi.mocked(lintLatex).mockResolvedValueOnce([issue]);
    vi.mocked(lintChktex).mockResolvedValueOnce([earlier]);
    await render(true);
    await advance(700);
    expect(check.overview.statuses.chktex).toBe("checking");
    expect(check.overview.summary?.total).toBe(1);
    await act(async () => next().click());
    const jump = check.jump;
    await advance(1_300);
    expect(check.overview.summary?.total).toBe(2);
    expect(check.overview.index).toBe(1);
    expect(check.overview.currentIssue?.message).toBe(issue.message);
    expect(check.jump).toBe(jump);
    await render(true, "Edited source");
    expect(check.jump).toBeNull();
    expect(check.overview.summary).toBeNull();
  });
});
