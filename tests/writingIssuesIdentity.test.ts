// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lintLatex, type SpellCheckIssue } from "../src/client/spellCheck";
import { clearChktexCache, lintChktex } from "../src/client/chktex";
import { useChktex } from "../src/client/workspace/useChktex";
import { useSpellCheck } from "../src/client/workspace/useSpellCheck";
import { WritingCheckResults } from "../src/client/workspace/WritingCheckResults";
import i18n from "../src/client/i18n";

vi.mock("../src/client/spellCheck", async (original) => ({ ...await original<typeof import("../src/client/spellCheck")>(), lintLatex: vi.fn() }));
vi.mock("../src/client/chktex", async (original) => ({ ...await original<typeof import("../src/client/chktex")>(), lintChktex: vi.fn(), clearChktexCache: vi.fn() }));

describe("writing issue identity", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    vi.useFakeTimers();
    vi.mocked(lintLatex).mockReset();
    vi.mocked(lintChktex).mockReset();
    vi.mocked(clearChktexCache).mockReset();
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

  const dictionaryWords: string[] = [];
  const issue: SpellCheckIssue = { from: 5, to: 10, word: "paper", kind: "spelling", message: "Check spelling.", suggestions: [] };
  const earlier: SpellCheckIssue = { from: 0, to: 4, word: "This", kind: "latex", message: "Check spacing.", suggestions: [] };
  let check: ReturnType<typeof useSpellCheck>;
  const Probe = ({ chktexEnabled, content, contentRevision = 0, liveRevisionRef }: {
    chktexEnabled: boolean;
    content: string;
    contentRevision?: number;
    liveRevisionRef?: { readonly current: number };
  }) => {
    const source = { projectId: "p", activeFile: "main.tex", content, contentRevision, liveRevisionRef };
    const chktex = useChktex({ ...source, active: chktexEnabled });
    check = useSpellCheck({ ...source, active: true, dictionaryWords, chktex });
    return createElement(WritingCheckResults, { checks: check.overview });
  };
  const render = (chktexEnabled: boolean, content = "This paper", contentRevision = 0, liveRevisionRef?: { readonly current: number }) =>
    act(async () => root.render(createElement(Probe, { chktexEnabled, content, contentRevision, liveRevisionRef })));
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

  it("discards in-flight Harper and ChkTeX results when liveRevisionRef advances during debounce", async () => {
    let resolveHarper!: (issues: SpellCheckIssue[]) => void;
    let resolveChktex!: (issues: SpellCheckIssue[]) => void;
    vi.mocked(lintLatex)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveHarper = resolve; }))
      .mockResolvedValueOnce([{ ...issue, from: 12, to: 17 }]);
    vi.mocked(lintChktex)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveChktex = resolve; }))
      .mockResolvedValueOnce([earlier]);

    const liveRevisionRef = { current: 1 };
    await render(true, "This paper", 1, liveRevisionRef);
    await advance(2_000);
    expect(lintLatex).toHaveBeenCalledTimes(1);
    expect(lintChktex).toHaveBeenCalledTimes(1);

    // The live Y.Text changed before the 180ms content sync fired.
    liveRevisionRef.current = 2;
    await act(async () => {
      resolveHarper([issue]);
      resolveChktex([earlier]);
      await Promise.resolve();
    });
    expect(check.issues).toEqual([]);
    expect(check.overview.statuses).toEqual({ harper: "checking", chktex: "checking" });

    // Once debounced content catches up to revision 2, fresh checks succeed.
    await render(true, "This edited paper", 2, liveRevisionRef);
    await advance(2_000);
    expect(lintLatex).toHaveBeenCalledTimes(2);
    expect(lintChktex).toHaveBeenCalledTimes(2);
    expect(check.overview.statuses).toEqual({ harper: "ready", chktex: "ready" });
    expect(check.issues).toHaveLength(2);
  });

  it("re-runs invalidated checks after a fast edit-and-undo, while preserving completed results", async () => {
    let resolveStaleHarper!: (issues: SpellCheckIssue[]) => void;
    vi.mocked(lintLatex)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleHarper = resolve; }))
      .mockResolvedValueOnce([issue]);

    const liveRevisionRef = { current: 1 };
    await render(false, "This paper", 1, liveRevisionRef);
    await advance(700);
    expect(lintLatex).toHaveBeenCalledTimes(1);

    // Edit then undo before debounce finishes: rev 1 -> 2 -> 3, text back to "This paper".
    liveRevisionRef.current = 3;
    await act(async () => {
      resolveStaleHarper([issue]);
      await Promise.resolve();
    });
    expect(check.issues).toEqual([]);

    // Content stayed "This paper", but contentRevision catches up to 3 -> must re-check.
    await render(false, "This paper", 3, liveRevisionRef);
    await advance(700);
    expect(lintLatex).toHaveBeenCalledTimes(2);
    expect(check.issues).toEqual([issue]);

    // A subsequent edit+undo after results are already ready keeps the cached result.
    liveRevisionRef.current = 5;
    await render(false, "This paper", 5, liveRevisionRef);
    await advance(700);
    expect(lintLatex).toHaveBeenCalledTimes(2);
    expect(check.issues).toEqual([issue]);
  });

  it("blocks spell-check navigation jumps while liveRevisionRef is ahead of debounced content", async () => {
    vi.mocked(lintLatex).mockResolvedValueOnce([issue]);
    const liveRevisionRef = { current: 1 };
    await render(false, "This paper", 1, liveRevisionRef);
    await advance(700);
    expect(check.issues).toEqual([issue]);

    // User inserted text at the start of the document during the 180ms debounce window.
    liveRevisionRef.current = 2;
    await act(async () => next().click());
    expect(check.jump).toBeNull();
    expect(check.overview.index).toBe(-1);

    // Once debounced content catches up (e.g. after undo), jumping succeeds again.
    await render(false, "This paper", 2, liveRevisionRef);
    await act(async () => next().click());
    expect(check.jump).toEqual({ from: issue.from, to: issue.to, nonce: 1 });

    // A live edit invalidates the previously returned jump immediately on re-render.
    liveRevisionRef.current = 3;
    await render(false, "This paper", 2, liveRevisionRef);
    expect(check.jump).toBeNull();
  });

  it("does not cache failed ChkTeX results across an edit-and-undo back to the same source", async () => {
    vi.mocked(lintLatex).mockResolvedValue([issue]);
    vi.mocked(lintChktex)
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce([earlier]);

    const liveRevisionRef = { current: 1 };
    await render(true, "This paper", 1, liveRevisionRef);
    await advance(2_000);
    expect(lintChktex).toHaveBeenCalledTimes(1);
    expect(check.overview.statuses.chktex).toBe("failed");

    // Edit then undo back to "This paper" before the edit's check runs: rev 1 -> 3.
    liveRevisionRef.current = 3;
    await render(true, "This paper", 3, liveRevisionRef);
    await advance(2_000);
    expect(lintChktex).toHaveBeenCalledTimes(2);
    expect(check.overview.statuses.chktex).toBe("ready");
    expect(check.issues).toContainEqual(earlier);
  });

  it("aborts in-flight Harper and ChkTeX requests on edit without marking them failed", async () => {
    const harperSignals: Array<AbortSignal | undefined> = [];
    const chktexSignals: Array<AbortSignal | undefined> = [];
    const abortablePending = (signals: Array<AbortSignal | undefined>) =>
      (_project: string, _path: string, _source: string, ...rest: unknown[]) => {
        const signal = rest.find((arg): arg is AbortSignal => arg instanceof AbortSignal);
        signals.push(signal);
        return new Promise<SpellCheckIssue[]>((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      };
    vi.mocked(lintLatex)
      .mockImplementationOnce(abortablePending(harperSignals) as never)
      .mockResolvedValueOnce([issue]);
    vi.mocked(lintChktex)
      .mockImplementationOnce(abortablePending(chktexSignals) as never)
      .mockResolvedValueOnce([earlier]);

    await render(true, "First draft");
    await advance(2_000);
    expect(harperSignals).toHaveLength(1);
    expect(chktexSignals).toHaveLength(1);
    expect(harperSignals[0]?.aborted).toBe(false);
    expect(chktexSignals[0]?.aborted).toBe(false);

    // Editing immediately aborts both in-flight requests without triggering failure/fallback.
    await render(true, "Second draft");
    expect(harperSignals[0]?.aborted).toBe(true);
    expect(chktexSignals[0]?.aborted).toBe(true);
    expect(check.nativeFallback).toBe(false);
    expect(check.overview.statuses).toEqual({ harper: "checking", chktex: "checking" });

    // Once the new edit settles, both checks succeed cleanly.
    await advance(2_000);
    expect(check.overview.statuses).toEqual({ harper: "ready", chktex: "ready" });
    expect(check.issues).toHaveLength(2);
  });

  it("clears the project ChkTeX cache when the project setting toggles, not on file switches", async () => {
    vi.mocked(lintChktex).mockResolvedValue([earlier]);
    const ToggleProbe = ({ enabled, active, file }: { enabled: boolean; active: boolean; file: string }) => {
      useChktex({ active, enabled, projectId: "proj-toggle", activeFile: file, content: "Word -- word." });
      return null;
    };

    await act(async () => root.render(createElement(ToggleProbe, { enabled: true, active: true, file: "main.tex" })));
    await act(async () => root.render(createElement(ToggleProbe, { enabled: true, active: false, file: "refs.bib" })));
    await act(async () => root.render(createElement(ToggleProbe, { enabled: true, active: true, file: "main.tex" })));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(clearChktexCache).not.toHaveBeenCalled();

    // Disabling and re-enabling the project setting invalidates the project cache.
    await act(async () => root.render(createElement(ToggleProbe, { enabled: false, active: false, file: "main.tex" })));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(clearChktexCache).toHaveBeenCalledWith("proj-toggle");
  });
});
