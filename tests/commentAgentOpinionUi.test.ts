// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCommentOpinion } from "../src/client/agents/useCommentOpinion";
import { CommentThread } from "../src/client/workspace/Comments";
import { CommentDraftStore } from "../src/client/workspace/commentDrafts";
import type { Comment } from "../src/shared/comments";
import { api } from "../src/client/api";
import i18n from "../src/client/i18n";
import { discussionTestClient, withDiscussionQueries } from "./discussionTestUtils";

vi.mock("../src/client/api", () => ({ api: vi.fn() }));
const first = { id: "first", authorId: "other", content: "Check claim A.", filePath: "chapter.tex", createdAt: "2026-01-01",
  updatedAt: "2026-01-01", selectedText: "Claim A", startLine: 1, endLine: 1, replies: [] } as unknown as Comment;
const reply = vi.fn(async () => true);
const draftStore = new CommentDraftStore();
function Fixture({ enabled = true }: { enabled?: boolean }) {
  const controller = useCommentOpinion("project", "viewer", enabled);
  return createElement("div", null, [first, { ...first, id: "second" }].map(comment => createElement(CommentThread, {
    key: comment.id, comment, projectId: "project", currentUserId: "viewer", draftStore, commentOpinion: controller,
    onReply: reply, onMarkMentionRead: async () => true, onFocus() {}, onActivate() {}, onToggle: async () => {},
    onEdit: async () => true, onDelete: async () => true, onEditReply: async () => true, onDeleteReply: async () => true,
    onReplyExpansionChange() {}
  })));
}

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(api).mockReset();
  reply.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const render = (enabled = true) => act(async () => root.render(withDiscussionQueries(createElement(Fixture, { enabled }), discussionTestClient())));
const card = (id: string) => host.querySelector<HTMLElement>('[data-comment-id="' + id + '"]')!;
const click = (button: HTMLElement) => act(async () => button.click());

it("chooses an installed agent and shows a private one-shot opinion on the exact card", async () => {
  vi.mocked(api).mockResolvedValueOnce({ agents: ["codex", "claude"] })
    .mockResolvedValueOnce({ commentId: "second", agentId: "claude", text: "<b>Needs evidence</b>", stale: true });
  await render();
  expect(api).not.toHaveBeenCalled();
  await click(card("second").querySelector(".comment-ask-agent")!);
  expect(api).toHaveBeenCalledTimes(1);
  await click([...card("second").querySelectorAll("button")].find(button => button.textContent === "Claude Code")!);
  expect(api).toHaveBeenLastCalledWith("/api/projects/project/comments/second/agent-opinion",
    expect.objectContaining({ method: "POST", body: '{"agentId":"claude"}' }));
  expect(card("second").querySelector(".comment-agent-opinion")?.textContent).toContain("Only visible to you");
  expect(card("second").querySelector(".comment-opinion-answer")?.textContent).toBe("<b>Needs evidence</b>");
  expect(card("second").querySelector(".comment-opinion-answer b")).toBeNull();
  expect(card("second").textContent).toContain("has changed");
  expect(card("first").querySelector(".comment-agent-opinion")).toBeNull();
  expect(reply).not.toHaveBeenCalled();
});

it("starts automatically for a single agent and drops its answer when cancelled", async () => {
  let finish!: (value: { commentId: string; agentId: string; text: string }) => void;
  vi.mocked(api).mockResolvedValueOnce({ agents: ["agy"] }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  await click(card("first").querySelector(".comment-ask-agent")!);
  expect(card("first").textContent).toContain("Antigravity is reviewing");
  const signal = vi.mocked(api).mock.calls[1][1]?.signal;
  await click([...card("first").querySelectorAll("button")].find(button => button.textContent === "Cancel")!);
  expect(signal?.aborted).toBe(true);
  await act(async () => finish({ commentId: "first", agentId: "agy", text: "Late private answer" }));
  expect(host.textContent).not.toContain("Late private answer");
  expect(card("first").querySelector(".comment-agent-opinion")).toBeNull();
});
