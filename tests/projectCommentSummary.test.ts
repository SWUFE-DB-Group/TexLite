// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Comment, ProjectCommentSummary } from "../src/client/types";
import { useProjectComments } from "../src/client/workspace/useProjectComments";
import { discussionTestClient, withDiscussionQueries } from "./discussionTestUtils";

const apiMock = vi.hoisted(() => vi.fn());
vi.mock("../src/client/api", async (original) => ({ ...await original<object>(), api: apiMock }));

const summary: ProjectCommentSummary = { totalCount: 3, unresolvedCount: 3, filePaths: ["custom.bib", "main.tex"] };
function comment(id: string, filePath = "main.tex"): Comment {
  return { id, filePath, resolved: false, replies: [] } as unknown as Comment;
}
const mainComments = [comment("main-1"), comment("main-2")];
const bibComment = comment("bib-1", "custom.bib");
let root: Root, host: HTMLDivElement;
let client = discussionTestClient();
let activeFile: string, projectId: string, revision: string;
let resource: ReturnType<typeof useProjectComments>;
function Probe() {
  resource = useProjectComments({ projectId, activeFile, revision, content: "", permission: "edit",
    selection: { selectedText: "", startOffset: 0, endOffset: 0 },
    save: async () => true, saveFailureMessage: "Save failed", onError: vi.fn(), onAdded: vi.fn() });
  return null;
}
const render = () => act(async () => root.render(withDiscussionQueries(createElement(Probe), client)));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  apiMock.mockReset();
  client = discussionTestClient();
  apiMock.mockImplementation(async (url: string) => ({ summary,
    comments: url.includes("scope=project") ? [...mainComments, bibComment]
      : url.includes("path=custom.bib") ? [bibComment] : mainComments }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  activeFile = "main.tex"; projectId = "project"; revision = "1";
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); host.remove(); vi.unstubAllGlobals(); });

describe("retargeting a restored comment", () => {
  it.each([0, 8, 50_001])("keeps the note but drops the previous edit when selecting %i characters", async (length) => {
    await render();
    const original = { startOffset: 0, endOffset: 3, selectedText: "old" };
    const selectedText = "x".repeat(length);
    const next = { startOffset: 4, endOffset: 4 + length, selectedText };
    const source = "old " + selectedText;
    await act(async () => resource.openComment(original, source));
    await act(async () => resource.setCommentText("Keep note"));
    await act(async () => resource.setCommentSuggestion({ reviewerId: "owner", replacementText: "replacement" }));
    await act(async () => resource.closeComment());
    await act(async () => resource.openComment(next, source));
    expect(resource.commentDraftCanRetarget).toBe(true);
    expect(resource.commentSuggestion?.replacementText).toBe("replacement");
    await act(async () => resource.useCurrentCommentSelection());
    expect(resource.commentSuggestion).toBeNull();
    expect(resource.commentDraftStore.getNew(activeFile)).toMatchObject({ selection: next, content: "Keep note", suggestion: null });
    await act(async () => resource.closeComment());
    await act(async () => resource.openComment(next, source));
    expect(resource.commentSuggestion).toBeNull();
    await act(async () => resource.addComment());
    const post = apiMock.mock.calls.find(([, options]) => options?.method === "POST");
    const body = JSON.parse(post![1].body);
    expect(body).toMatchObject({ ...next, content: "Keep note" });
    expect(body).not.toHaveProperty("suggestion");
  });

  it("discards a suggestion-only draft after switching to a different selection", async () => {
    await render();
    await act(async () => resource.openComment({ startOffset: 0, endOffset: 3, selectedText: "old" }, "old new"));
    await act(async () => resource.setCommentSuggestion({ reviewerId: "owner", replacementText: "" }));
    await act(async () => resource.closeComment());
    await act(async () => resource.openComment({ startOffset: 4, endOffset: 7, selectedText: "new" }, "old new"));
    await act(async () => resource.useCurrentCommentSelection());
    expect(resource.commentDraftStore.getNew(activeFile)).toBeUndefined();
    expect(resource.commentSuggestion).toBeNull();
  });
});

describe("project-wide comment totals", () => {
  it("loads project counts with file comments without eagerly downloading other discussions", async () => {
    await render();
    expect(resource.comments).toEqual(mainComments);
    expect(resource.projectCommentSummary).toEqual(summary);
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock.mock.calls[0][0]).toContain("path=main.tex");
    await act(async () => resource.setCommentScope("project"));
    expect(resource.reviewComments).toHaveLength(3);
    expect(resource.comments).toEqual(mainComments);
    expect(resource.projectCommentSummary?.unresolvedCount).toBe(3);
  });

  it("keeps the project count when switching files, including a file with no discussions", async () => {
    await render();
    activeFile = "custom.bib"; await render();
    expect(resource.comments).toEqual([bibComment]);
    expect(resource.projectCommentSummary).toEqual(summary);
    activeFile = "empty.tex";
    apiMock.mockResolvedValueOnce({ comments: [], summary }); await render();
    expect(resource.comments).toEqual([]);
    expect(resource.projectCommentSummary?.unresolvedCount).toBe(3);
  });

  it("refreshes totals after resolving a discussion in another file", async () => {
    await render(); await act(async () => resource.setCommentScope("project"));
    apiMock.mockImplementation(async (url: string, options?: RequestInit) => {
      const updatedSummary = { ...summary, unresolvedCount: 2 };
      if (options?.method === "PATCH") return { ok: true,
        change: { kind: "resolved", resolution: { id: bibComment.id, filePath: bibComment.filePath, resolved: true, resolvedById: "reader",
          resolvedByUsername: "reader", resolvedByDisplayName: "Reader", resolvedAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z" } },
        summary: updatedSummary };
      return { comments: url.includes("scope=project") ? [...mainComments, { ...bibComment, resolved: true }] : mainComments,
        summary: updatedSummary };
    });
    await act(async () => resource.toggleComment(bibComment));
    expect(resource.projectCommentSummary?.unresolvedCount).toBe(2);
    expect(resource.comments).toEqual(mainComments);
    expect(resource.reviewComments.find((item) => item.id === bibComment.id)?.resolved).toBe(true);
  });

  it("ignores a late file response's summary after a newer project refresh", async () => {
    let complete!: (value: { comments: Comment[]; summary: ProjectCommentSummary }) => void;
    apiMock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    await render();
    apiMock.mockResolvedValueOnce({ comments: mainComments, summary: { ...summary, unresolvedCount: 2 } });
    await act(async () => resource.setCommentScope("project"));
    await act(async () => complete({ comments: mainComments, summary }));
    expect(resource.comments).toEqual(mainComments);
    expect(resource.projectCommentSummary?.unresolvedCount).toBe(2);
  });

  it("clears project totals on a project switch and rejects the old request", async () => {
    await render();
    let complete!: (value: { comments: Comment[]; summary: ProjectCommentSummary }) => void;
    apiMock.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    revision = "2"; await render();
    projectId = "other-project";
    apiMock.mockResolvedValueOnce({ comments: [], summary: { totalCount: 0, unresolvedCount: 0, filePaths: [] } });
    await render();
    await act(async () => complete({ comments: mainComments, summary }));
    expect(resource.comments).toEqual([]);
    expect(resource.projectCommentSummary).toEqual({ totalCount: 0, unresolvedCount: 0, filePaths: [] });
  });
});
