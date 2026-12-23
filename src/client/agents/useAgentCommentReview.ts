import { useEffect, useRef, useState } from "react";
import type { AgentReviewDecision, AgentReviewFocus, AgentReviewLanguage, AgentReviewOptions, AgentReviewResult, AgentReviewScope } from "../../shared/agentCommentReview";
import type { AgentId } from "../../shared/agentProtocol";
import { api, ApiError } from "../api";
import { errorMessage } from "../errors";

type DraftState = { pending?: boolean; status?: "published" | "rejected"; error?: string; cannotPublish?: boolean };

export function useAgentCommentReview(projectId: string, userId: string, enabled: boolean, visible: boolean, activeFile: string,
  onPublished: () => Promise<void>) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<AgentReviewResult | null>(null);
  const [draftStates, setDraftStates] = useState<Record<string, DraftState>>({});
  const [running, setRunning] = useState<AgentId | null>(null);
  const [options, setOptions] = useState<{ file: string; value?: AgentReviewOptions; error?: string } | null>(null);
  const [optionsRevision, reloadOptions] = useState(0);
  const [error, setError] = useState("");
  const run = useRef<AbortController | null>(null);
  const decisions = useRef(new Map<string, AbortController>());
  const url = "/api/projects/" + encodeURIComponent(projectId) + "/agent-comment-reviews";

  useEffect(() => {
    setOpen(false); setResult(null); setDraftStates({}); setRunning(null); setOptions(null); setError("");
    const pending = decisions.current;
    return () => {
      run.current?.abort(); run.current = null;
      for (const decision of pending.values()) decision.abort();
      pending.clear();
    };
  }, [projectId, userId, enabled]);

  useEffect(() => {
    if (!enabled || !visible || !open || result) return;
    const controller = new AbortController();
    setOptions(null);
    void api<AgentReviewOptions>(url + "?file=" + encodeURIComponent(activeFile), { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) setOptions({ file: activeFile, value });
      }, error => {
        if (!controller.signal.aborted) setOptions({ file: activeFile, error: errorMessage(error) });
      });
    return () => controller.abort();
  }, [enabled, visible, open, result, url, activeFile, optionsRevision, userId]);

  const cancel = () => {
    run.current?.abort(); run.current = null;
    setRunning(null);
  };
  const start = async (agentId: AgentId, scope: AgentReviewScope, focus: AgentReviewFocus[], note: string, language: AgentReviewLanguage) => {
    if (!enabled || run.current) return;
    const controller = new AbortController();
    run.current = controller;
    setError(""); setRunning(agentId);
    try {
      const review = await api<AgentReviewResult>(url, {
        method: "POST", body: JSON.stringify({ agentId, scope, focus, note, language }), signal: controller.signal
      });
      if (!controller.signal.aborted) { setDraftStates({}); setResult(review); }
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(errorMessage(error));
        if (error instanceof ApiError && error.code === "AGENT_REVIEW_SOURCE_CHANGED") reloadOptions(value => value + 1);
      }
    } finally {
      if (run.current === controller) { run.current = null; setRunning(null); }
    }
  };

  const decide = async (draftId: string, decision: AgentReviewDecision) => {
    if (!enabled || !result || decisions.current.has(draftId) || draftStates[draftId]?.status) return;
    const controller = new AbortController();
    decisions.current.set(draftId, controller);
    const update = (state: DraftState) => setDraftStates(current => ({ ...current, [draftId]: state }));
    update({ pending: true, cannotPublish: draftStates[draftId]?.cannotPublish });
    try {
      const response = await api<{ decision: DraftState["status"]; commentId?: string }>(`${url}/${result.id}/${draftId}`, {
        method: "POST", body: JSON.stringify({ decision }), signal: controller.signal
      });
      if (controller.signal.aborted) return;
      update({ status: response.decision });
      if (response.commentId) void onPublished().catch(() => { /* The normal discussion query also receives the change signal. */ });
    } catch (error) {
      if (!controller.signal.aborted) update({ error: errorMessage(error),
        cannotPublish: draftStates[draftId]?.cannotPublish || (error instanceof ApiError && ["AGENT_REVIEW_SOURCE_CHANGED", "AGENT_REVIEW_NOT_FOUND", "AGENT_REVIEW_DECIDED"].includes(error.code ?? "")) });
    } finally {
      if (decisions.current.get(draftId) === controller) decisions.current.delete(draftId);
    }
  };

  return { open: enabled && open, toggle: () => setOpen(value => !value),
    options: enabled && options?.file === activeFile ? options : null, retryOptions: () => reloadOptions(value => value + 1),
    result: enabled ? result : null, draftStates, running, error, cancel, start, decide,
    inFlight: Object.values(draftStates).some(state => state.pending),
    restart: () => { if (!decisions.current.size) { setResult(null); setDraftStates({}); setError(""); } }
  };
}

export type AgentCommentReviewController = ReturnType<typeof useAgentCommentReview>;
