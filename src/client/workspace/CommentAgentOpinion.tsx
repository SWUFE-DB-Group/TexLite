import { LoaderCircle, RotateCcw, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AGENT_LABELS } from "../../shared/agentProtocol";
import type { CommentOpinionController, CommentOpinionState } from "../agents/useCommentOpinion";
import { AgentIcon } from "../agents/AgentIcon";
import "./commentAgentOpinion.css";

export function CommentAgentOpinion({ id, state, controller, onClose }: {
  id: string; state: CommentOpinionState; controller: CommentOpinionController;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const running = state.mode === "running" || state.mode === "loading";
  const result = state.mode === "done" ? state.reply : null;
  return <section className="comment-agent-opinion" id={id} aria-labelledby={id + "-title"} onClick={event => event.stopPropagation()}>
    <header>
      <strong id={id + "-title"}><Sparkles size={13} aria-hidden />{t("agents.opinionTitle")}</strong>
      <small>{result ? AGENT_LABELS[result.agentId] + " · " : ""}{t("agents.opinionPrivate")}</small>
      <button type="button" onClick={onClose}>{t(running ? "common.cancel" : "common.close")}</button>
    </header>
    {running && <p role="status"><LoaderCircle size={13} className="spin" aria-hidden />
      {state.mode === "loading" ? t("agents.opinionLoading") : t("agents.opinionRunning", { agent: AGENT_LABELS[state.agentId] })}</p>}
    {state.mode === "choose" && (state.agents.length ? <div className="comment-opinion-actions" role="group" aria-label={t("agents.opinionChoose")}>
      {state.agents.map(agent => <button type="button" key={agent} onClick={() => void controller.run(state.commentId, agent)}>
        <AgentIcon agent={agent} size={14} />{AGENT_LABELS[agent]}
      </button>)}
    </div> : <p role="status">{t("agents.opinionUnavailable")}</p>)}
    {state.mode === "failed" && <p role="alert">{state.error}</p>}
    {result && <>
      <span className="sr-only" role="status">{t("agents.opinionReady")}</span>
      <div className="comment-opinion-answer" aria-label={AGENT_LABELS[result.agentId]}>{result.text}</div>
      {result.stale && <p role="status">{t("agents.opinionStale")}</p>}
    </>}
    {(result || state.mode === "failed") && <div className="comment-opinion-actions">
      <button type="button" onClick={() => void controller.ask(state.commentId)}><RotateCcw size={12} aria-hidden />{t("agents.opinionAgain")}</button>
    </div>}
  </section>;
}
