// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentCommentReview } from "../src/client/agents/useAgentCommentReview";
import { AgentCommentReview } from "../src/client/workspace/AgentCommentReview";
import { api } from "../src/client/api";
import i18n from "../src/client/i18n";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

const options = { agents: ["codex"], file: { path: "paper.tex", version: "revision",
  sections: [{ from: 2, line: 1, title: "Abstract", level: 0, kind: "abstract" }, { from: 20, line: 3, title: "Methods", level: 1 }] } };
const drafts = [
  { id: "a", path: "paper.tex", quote: "This assumption", line: 7, column: 4, content: "Explain the assumption." },
  { id: "b", path: "paper.tex", quote: "The baseline", line: 9, column: 1, content: "Name the baseline." }
];
const onPublished = vi.fn(async () => {});
const onJump = vi.fn();
function Fixture({ file = "paper.tex", userId = "editor" }: { file?: string; userId?: string }) {
  const controller = useAgentCommentReview("project", userId, true, true, file, onPublished);
  return createElement("div", { role: "dialog" }, [
    createElement("button", { key: "toggle", onClick: controller.toggle }, "Toggle review"),
    controller.open ? createElement(AgentCommentReview, { key: userId, id: "review", userId, controller, onJump }) : null
  ]);
}

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(api).mockReset();
  onPublished.mockClear();
  onJump.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const render = (file?: string, userId?: string) => act(async () => root.render(createElement(Fixture, { file, userId })));
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll("button")].find(item => item.textContent === label)!;
const click = (item: HTMLElement) => act(async () => item.click());
const key = (item: Element, value: string) => act(async () => {
  item.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
});

it("starts with explicit scope and focus, navigates to an exact quote, and publishes only by approval", async () => {
  vi.mocked(api).mockResolvedValueOnce({ ...options, agents: ["codex", "claude"] })
    .mockResolvedValueOnce({ id: "review", agentId: "claude", drafts, filesReviewed: 1, partial: true, omittedDrafts: 0 });
  await render();
  await click(button("Toggle review"));
  expect(api).toHaveBeenCalledTimes(1);
  const trigger = host.querySelector<HTMLButtonElement>(".agent-select-trigger")!;
  expect(trigger.querySelector('[data-agent="codex"]')).not.toBeNull();
  await key(trigger, "ArrowDown");
  const choices = [...document.querySelectorAll('[role="menuitemradio"]')];
  expect(choices.map(choice => choice.querySelector(".agent-identity-icon")?.getAttribute("data-agent"))).toEqual(["codex", "claude"]);
  await key(document.activeElement!, "End");
  await key(document.activeElement!, "Enter");
  expect(trigger.querySelector('[data-agent="claude"]')).not.toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(api).toHaveBeenCalledTimes(1);

  const scopePicker = host.querySelector<HTMLButtonElement>(".review-scope-select")!;
  expect(scopePicker.querySelector("svg.lucide-file-text")).not.toBeNull();
  await key(scopePicker, "ArrowDown");
  const scopes = [...document.querySelectorAll(".review-scope-option")];
  expect(scopes.map(option => option.textContent)).toEqual(["Current file", "LaTeX section", "LaTeX project"]);
  expect(scopes.map(option => option.querySelector("svg")?.getAttribute("class"))).toEqual([
    expect.stringContaining("lucide-file-text"), expect.stringContaining("lucide-list-tree"), expect.stringContaining("lucide-folder-open")
  ]);
  await key(document.activeElement!, "ArrowDown");
  await key(document.activeElement!, "Enter");
  expect(scopePicker.querySelector("svg.lucide-list-tree")).not.toBeNull();
  expect(document.activeElement).toBe(scopePicker);
  expect(button("Generate suggestions").disabled).toBe(true);
  const sectionPicker = host.querySelector<HTMLButtonElement>(".review-section-select")!;
  await key(sectionPicker, "ArrowDown");
  expect(document.querySelector(".review-section-options")?.closest('[role="dialog"]')).toBe(sectionPicker.closest('[role="dialog"]'));
  const sections = [...document.querySelectorAll(".review-section-option [title]")];
  expect(sections.map(option => option.textContent)).toEqual(["Abstract", "Methods"]);
  await key(document.activeElement!, "End");
  await key(document.activeElement!, "Enter");
  expect(sectionPicker.getAttribute("aria-label")).toContain("Methods · 3");
  expect(document.activeElement).toBe(sectionPicker);
  expect(api).toHaveBeenCalledTimes(1);
  const languagePicker = host.querySelector<HTMLButtonElement>(".review-language-select")!;
  expect(languagePicker.textContent).toBe("English");
  await key(languagePicker, "ArrowDown");
  expect(document.querySelector(".review-language-option")?.closest('[role="dialog"]')).toBe(languagePicker.closest('[role="dialog"]'));
  await key(document.activeElement!, "End");
  await key(document.activeElement!, "Enter");
  expect(languagePicker.textContent).toBe("Tiếng Việt");
  expect(document.activeElement).toBe(languagePicker);
  expect([...host.querySelectorAll(".agent-comment-review-focus button")].map(item => item.textContent)).toEqual(["Writing", "Logic", "Technical", "Notation"]);
  const technical = button("Technical");
  expect(technical.querySelector(".review-focus-check")).toBeNull();
  await click(technical);
  expect(technical.getAttribute("aria-pressed")).toBe("true");
  expect(technical.querySelector(".review-focus-check")).not.toBeNull();
  await click(button("Generate suggestions"));
  expect(api).toHaveBeenLastCalledWith("/api/projects/project/agent-comment-reviews",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ agentId: "claude", scope: { kind: "section", path: "paper.tex", version: "revision", from: 20 }, focus: ["technical"], note: "", language: "vi" }) }));
  expect(host.textContent).toContain("Only excerpts were reviewed");
  expect(host.textContent).toContain("Only visible to you");
  await click(host.querySelector<HTMLElement>('button[aria-label="Go to source: paper.tex · Line 7"]')!);
  expect(onJump).toHaveBeenCalledWith(drafts[0]);
  expect(onPublished).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(2);
  await click(button("Toggle review"));
  await click(button("Toggle review"));
  const [first, second] = host.querySelectorAll(".agent-comment-review-draft");
  vi.mocked(api).mockResolvedValueOnce({ decision: "rejected" }).mockResolvedValueOnce({ decision: "published", commentId: "comment" });
  await click(button("Reject", second));
  expect(api).toHaveBeenLastCalledWith("/api/projects/project/agent-comment-reviews/review/b", expect.objectContaining({ body: '{"decision":"reject"}' }));
  expect(second.textContent).toContain("Rejected");
  expect(onPublished).not.toHaveBeenCalled();
  await click(button("Publish comment", first));
  expect(api).toHaveBeenLastCalledWith("/api/projects/project/agent-comment-reviews/review/a", expect.objectContaining({ body: '{"decision":"publish"}' }));
  expect(first.textContent).toContain("Published as a comment");
  expect(onPublished).toHaveBeenCalledOnce();
});

it("keeps unavailable scopes disabled and removes the check when a focus is deselected", async () => {
  vi.mocked(api).mockResolvedValueOnce({ ...options, file: null });
  await render();
  await click(button("Toggle review"));
  const scopePicker = host.querySelector<HTMLButtonElement>(".review-scope-select")!;
  expect(scopePicker.querySelector("svg.lucide-folder-open")).not.toBeNull();
  await key(scopePicker, "ArrowDown");
  const scopes = [...document.querySelectorAll(".review-scope-option")];
  expect(scopes.map(option => option.hasAttribute("data-disabled"))).toEqual([true, true, false]);
  expect(document.activeElement).toBe(scopes[2]);
  await key(document.activeElement!, "Escape");
  expect(document.querySelector(".review-scope-options")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(scopePicker));
  const writing = button("Writing");
  await click(writing);
  expect(writing.querySelector(".review-focus-check")).not.toBeNull();
  await click(writing);
  expect(writing.getAttribute("aria-pressed")).toBe("false");
  expect(writing.querySelector(".review-focus-check")).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it("defaults to the interface language until a choice is made, then remembers that choice only for the current account", async () => {
  await i18n.changeLanguage("zh");
  vi.mocked(api).mockResolvedValue(options);
  await render();
  await click(button("Toggle review"));
  const languagePicker = () => host.querySelector<HTMLButtonElement>(".review-language-select")!;
  expect(languagePicker().textContent).toBe("简体中文");
  await act(async () => { await i18n.changeLanguage("zh-Hant"); });
  expect(languagePicker().textContent).toBe("繁體中文");
  await key(languagePicker(), "ArrowDown");
  const checked = host.querySelector<HTMLElement>('.review-language-option[aria-checked="true"]')!;
  expect(checked.textContent).toBe("繁體中文");
  await click(checked);
  await click(button("Toggle review"));
  await act(async () => { await i18n.changeLanguage("en"); });
  await click(button("Toggle review"));
  expect(languagePicker().textContent).toBe("繁體中文");
  await render(undefined, "other-editor");
  await click(button("Toggle review"));
  expect(languagePicker().textContent).toBe("English");
});

it("cancels the batch and ignores a late result", async () => {
  let finish!: (result: unknown) => void;
  vi.mocked(api).mockResolvedValueOnce(options).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  await click(button("Toggle review"));
  await click(button("Generate suggestions"));
  const signal = vi.mocked(api).mock.calls[1][1]?.signal;
  await click(button("Cancel"));
  expect(signal?.aborted).toBe(true);
  await act(async () => { finish({ id: "review", agentId: "codex", drafts, filesReviewed: 1, partial: false, omittedDrafts: 0 }); });
  expect(host.querySelector(".agent-comment-review-draft")).toBeNull();
  expect(button("Generate suggestions").disabled).toBe(false);
});
