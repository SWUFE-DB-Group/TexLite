import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../errors";
import { sourceHash } from "../sourceHash";
import type { Comment, Project } from "../types";
import type { CommentReviewScope } from "./commentNavigation";
import { CommentDraftStore, type SourceSelection } from "./commentDrafts";
import { useDiscussionQueries } from "./useDiscussionQueries";
import { useCommentMutations } from "./useCommentMutations";
import type { SuggestionDraft } from "../../shared/comments";
import i18n from "../i18n";
import { commentSubmission } from "./commentSubmission";
export type { SourceSelection } from "./commentDrafts";

interface UseProjectCommentsOptions {
  projectId: string;
  activeFile: string;
  content: string;
  permission: Project["permission"] | undefined;
  revision: string;
  /** Settings/tree changes can alter project reading order without changing a comment. */
  sourceOrderRevision?: string;
  selection: SourceSelection;
  save: () => Promise<boolean>;
  saveFailureMessage: string;
  onError: (message: string) => void;
  onAdded: () => void;
}

interface CommentDraft {
  filePath: string;
  selection: SourceSelection;
  sourceHash: string;
}

export function useProjectComments({
  projectId, activeFile, content, permission, revision, sourceOrderRevision, selection, save, saveFailureMessage, onError, onAdded
}: UseProjectCommentsOptions) {
  const commentDraftStore = useMemo(() => new CommentDraftStore(), [projectId]);
  const lifecycle = useMemo(() => ({ active: false }), [projectId]);
  useEffect(() => {
    lifecycle.active = true;
    return () => { lifecycle.active = false; };
  }, [lifecycle]);
  const [commentScope, setCommentScope] = useState<CommentReviewScope>("file");
  const queries = useDiscussionQueries(projectId, activeFile, commentScope, revision, sourceOrderRevision);
  const write = useCommentMutations(projectId);
  const [focusComment, setFocusComment] = useState<Comment | null>(null);
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentText, setCommentTextState] = useState("");
  const [commentSuggestion, setCommentSuggestionState] = useState<SuggestionDraft | null>(null);
  const suggestionRef = useRef(commentSuggestion);
  suggestionRef.current = commentSuggestion;
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null);
  const [commentCandidate, setCommentCandidate] = useState<CommentDraft | null>(null);
  const [commentDraftRestored, setCommentDraftRestored] = useState(false);
  const [commentSubmitting, setCommentSubmitting] = useState(false);
  const [commentError, setCommentError] = useState("");
  const submittingComment = useRef(false);
  const activeFileRef = useRef(activeFile);
  const saveRef = useRef(save);
  const onErrorRef = useRef(onError);
  const onAddedRef = useRef(onAdded);
  const commentDraftRef = useRef(commentDraft);
  const commentTextRef = useRef(commentText);
  commentDraftRef.current = commentDraft;
  commentTextRef.current = commentText;
  activeFileRef.current = activeFile;
  saveRef.current = save;
  onErrorRef.current = onError;
  onAddedRef.current = onAdded;

  useEffect(() => {
    setFocusComment(null);
    setCommentScope("file");
    setCommentOpen(false);
    setCommentDraft(null);
    setCommentCandidate(null);
    setCommentTextState("");
    setCommentSuggestionState(null);
    setCommentDraftRestored(false);
    setCommentError("");
  }, [projectId]);

  // A composer belongs to its selected source. Do not accidentally carry a
  // partially written note to a different tab, but retain focused review
  // state while navigation opens another file.
  useEffect(() => {
    setCommentOpen(false);
    setCommentDraft(null);
    setCommentCandidate(null);
    setCommentTextState("");
    setCommentSuggestionState(null);
    setCommentDraftRestored(false);
    setCommentError("");
  }, [activeFile]);

  const openComment = (selectionOverride?: SourceSelection, sourceOverride?: string) => {
    if (!activeFile) return;
    setCommentError("");
    // Keep the source revision and selection that the user actually reviewed.
    // Remote edits while the composer is open must never silently retarget it.
    const candidate: CommentDraft = {
      filePath: activeFile,
      selection: { ...(selectionOverride ?? selection) },
      sourceHash: sourceHash(sourceOverride ?? content)
    };
    const saved = commentDraftStore.getNew(activeFile);
    // Restoring text must also restore its original source binding. Never
    // silently reuse a note on the newly selected (possibly unrelated) text.
    setCommentDraft(saved ?? candidate);
    setCommentTextState(saved?.content ?? "");
    setCommentSuggestionState(saved?.suggestion ?? null);
    setCommentCandidate(candidate);
    setCommentDraftRestored(Boolean(saved));
    setCommentOpen(true);
  };

  const setCommentText = (value: string) => {
    setCommentTextState(value);
    if (!commentDraft) return;
    if (value || commentSuggestion) commentDraftStore.setNew({ ...commentDraft, content: value, suggestion: commentSuggestion });
    else commentDraftStore.discardNew(commentDraft.filePath);
  };

  const setCommentSuggestion = (value: SuggestionDraft | null) => {
    setCommentSuggestionState(value);
    if (!commentDraft) return;
    if (commentText || value) commentDraftStore.setNew({ ...commentDraft, content: commentText, suggestion: value });
    else commentDraftStore.discardNew(commentDraft.filePath);
  };

  const closeComment = () => {
    if (submittingComment.current) return;
    setCommentOpen(false);
    setCommentError("");
  };

  const cancelComment = () => {
    if (submittingComment.current) return;
    if (commentDraft) commentDraftStore.discardNew(commentDraft.filePath);
    setCommentTextState("");
    setCommentSuggestionState(null);
    setCommentDraft(null);
    setCommentCandidate(null);
    setCommentDraftRestored(false);
    closeComment();
  };

  const useCurrentCommentSelection = () => {
    if (submittingComment.current || !commentCandidate || commentCandidate.filePath !== activeFileRef.current) return;
    setCommentDraft(commentCandidate);
    // A replacement (including a deletion) belongs to the original range.
    setCommentSuggestionState(null);
    if (commentText) commentDraftStore.setNew({ ...commentCandidate, content: commentText, suggestion: null });
    else commentDraftStore.discardNew(commentCandidate.filePath);
    setCommentDraftRestored(false);
    setCommentError("");
  };

  const addComment = async () => {
    const draft = commentDraft;
    const submittedText = commentText;
    const submittedDraftSuggestion = commentSuggestion;
    if (!draft || submittingComment.current) return;
    const prepared = commentSubmission(submittedText, draft.selection.selectedText, submittedDraftSuggestion);
    if (prepared.issue) return;
    const submittedSuggestion = prepared.edit;
    const isCurrentDraft = () => {
      const current = commentDraftRef.current;
      return current?.filePath === draft.filePath && current.sourceHash === draft.sourceHash
        && current.selection.startOffset === draft.selection.startOffset && current.selection.endOffset === draft.selection.endOffset
        && commentTextRef.current === submittedText && suggestionRef.current === submittedDraftSuggestion;
    };
    submittingComment.current = true;
    setCommentSubmitting(true);
    setCommentError("");
    try {
      if (permission !== "read" && !(await saveRef.current())) {
        if (isCurrentDraft()) setCommentError(saveFailureMessage);
        return;
      }
      await write("", {
        method: "POST",
        body: JSON.stringify({ path: draft.filePath, content: submittedText.trim() || (submittedSuggestion ? i18n.t("suggestions.defaultComment") : submittedText),
          ...draft.selection, sourceHash: draft.sourceHash, ...(submittedSuggestion ? { suggestion: submittedSuggestion } : {}) })
      });
      const saved = commentDraftStore.getNew(draft.filePath);
      if (saved?.content === submittedText && JSON.stringify(saved.suggestion ?? null) === JSON.stringify(submittedDraftSuggestion) && saved.sourceHash === draft.sourceHash
        && saved.selection.startOffset === draft.selection.startOffset && saved.selection.endOffset === draft.selection.endOffset) {
        commentDraftStore.discardNew(draft.filePath);
      }
      if (!lifecycle.active) return;
      if (isCurrentDraft()) {
        setCommentOpen(false);
        setCommentDraft(null);
        setCommentTextState("");
        setCommentSuggestionState(null);
        setCommentDraftRestored(false);
      }
      onAddedRef.current();
    } catch (error) {
      // Keep the composer and its draft visible so a source-revision conflict
      // can be resolved by reselecting the passage without losing the note.
      if (isCurrentDraft()) setCommentError(errorMessage(error));
    } finally {
      submittingComment.current = false;
      setCommentSubmitting(false);
    }
  };

  const toggleComment = async (comment: Comment) => {
    try {
      await write(`/${comment.id}`, {
        method: "PATCH",
        body: JSON.stringify({ resolved: !Boolean(comment.resolved) })
      });
    } catch (error) { if (lifecycle.active) onErrorRef.current(errorMessage(error)); }
  };

  const replyToComment = async (comment: Comment, content: string, submissionId?: string): Promise<boolean> => {
    // The inline composer owns request errors and retains its input for retry.
    await write(`/${comment.id}/replies`, {
      method: "POST", body: JSON.stringify({ content, submissionId })
    });
    return true;
  };

  const editComment = async (comment: Comment, content: string, expectedContent: string): Promise<boolean> => {
    await write(`/${comment.id}`, {
      method: "PATCH", body: JSON.stringify({ content, expectedContent })
    });
    return true;
  };

  const deleteComment = async (comment: Comment): Promise<boolean> => {
    await write(`/${comment.id}`, { method: "DELETE" });
    if (!lifecycle.active) return true;
    setFocusComment((current) => current?.id === comment.id ? null : current);
    commentDraftStore.discard(comment.id);
    return true;
  };

  const editCommentReply = async (comment: Comment, replyId: string, content: string, expectedContent: string): Promise<boolean> => {
    await write(`/${comment.id}/replies/${replyId}`, {
      method: "PATCH", body: JSON.stringify({ content, expectedContent })
    });
    return true;
  };

  const deleteCommentReply = async (comment: Comment, replyId: string): Promise<boolean> => {
    await write(`/${comment.id}/replies/${replyId}`, { method: "DELETE" });
    commentDraftStore.discard(comment.id, `edit-reply:${replyId}`);
    return true;
  };

  return {
    commentDraftStore,
    ...queries,
    retryFileComments: queries.refreshComments,
    retryReviewComments: queries.refreshComments,
    commentScope,
    setCommentScope,
    focusComment,
    setFocusComment,
    commentOpen,
    openComment,
    closeComment,
    cancelComment,
    commentDraftRestored,
    commentDraftCanRetarget: Boolean(commentDraft && commentCandidate && (commentDraft.sourceHash !== commentCandidate.sourceHash
      || commentDraft.selection.startOffset !== commentCandidate.selection.startOffset || commentDraft.selection.endOffset !== commentCandidate.selection.endOffset)),
    useCurrentCommentSelection,
    commentText,
    commentSuggestion,
    setCommentSuggestion,
    setCommentText,
    commentSelection: commentDraft?.selection ?? selection,
    commentSubmitting,
    commentError,
    addComment,
    toggleComment,
    replyToComment,
    editComment,
    deleteComment,
    editCommentReply,
    deleteCommentReply
  };
}
