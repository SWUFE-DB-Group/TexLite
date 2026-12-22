import { useEffect, useRef, useState } from "react";
import type { AgentId } from "../../shared/agentProtocol";
import { api } from "../api";
import { errorMessage } from "../errors";

type Reply = { commentId: string; agentId: AgentId; text: string; stale: boolean };
export type CommentOpinionState =
  | { commentId: string; mode: "loading" }
  | { commentId: string; mode: "choose"; agents: AgentId[] }
  | { commentId: string; mode: "running"; agentId: AgentId }
  | { commentId: string; mode: "done"; reply: Reply }
  | { commentId: string; mode: "failed"; agentId?: AgentId; error: string };

export function useCommentOpinion(projectId: string, userId: string, enabled: boolean) {
  const [state, setState] = useState<CommentOpinionState | null>(null);
  const request = useRef<AbortController | null>(null);
  const open = useRef<string | null>(null);
  useEffect(() => {
    setState(null);
    return () => { open.current = null; request.current?.abort(); request.current = null; };
  }, [projectId, userId, enabled]);

  const close = () => {
    request.current?.abort(); request.current = null; open.current = null;
    setState(null);
  };
  const endpoint = (commentId: string) => `/api/projects/${encodeURIComponent(projectId)}/comments/${encodeURIComponent(commentId)}/agent-opinion`;
  const startRequest = (commentId: string) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    open.current = commentId;
    return controller;
  };
  const current = (controller: AbortController) => request.current === controller && !controller.signal.aborted;
  const run = async (commentId: string, agentId: AgentId) => {
    if (!enabled) return;
    const controller = startRequest(commentId);
    setState({ commentId, mode: "running", agentId });
    try {
      const reply = await api<Reply>(endpoint(commentId), { method: "POST", body: JSON.stringify({ agentId }), signal: controller.signal });
      if (current(controller) && reply.commentId === commentId) setState({ commentId, mode: "done", reply });
    } catch (error) {
      if (current(controller)) setState({ commentId, mode: "failed", agentId, error: errorMessage(error) });
    }
  };
  const ask = async (commentId: string) => {
    if (!enabled) return;
    const controller = startRequest(commentId);
    setState({ commentId, mode: "loading" });
    try {
      const { agents } = await api<{ agents: AgentId[] }>(endpoint(commentId), { signal: controller.signal });
      if (!current(controller)) return;
      if (agents.length === 1) void run(commentId, agents[0]);
      else setState({ commentId, mode: "choose", agents });
    } catch (error) {
      if (current(controller)) setState({ commentId, mode: "failed", error: errorMessage(error) });
    }
  };
  return { enabled, state: enabled ? state : null, close, ask, run,
    toggle: (commentId: string) => open.current === commentId ? close() : void ask(commentId) };
}

export type CommentOpinionController = ReturnType<typeof useCommentOpinion>;
