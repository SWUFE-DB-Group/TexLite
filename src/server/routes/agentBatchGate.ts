import type { FastifyReply } from "fastify";
import { AGENT_IDS, type AgentId } from "../../shared/agentProtocol.js";
import type { AgentService } from "../agents/sessions.js";
import { apiError, HttpError, httpError } from "../http.js";

const maxConcurrent = 4;
const timeoutMs = 120_000;

/** Share the one-shot quota, permission checks and cancellation across both review features. */
export function createAgentBatchGate() {
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let closing = false;
  return {
    async run<T>(reply: FastifyReply, userId: string, authorize: () => void,
      execute: (signal: AbortSignal, preflight: () => void) => Promise<T>) {
      authorize();
      if (closing || running.has(userId) || running.size >= maxConcurrent) throw httpError(409, "AGENT_SESSION_BUSY");
      reply.header("Cache-Control", "private, no-store");
      const abort = new AbortController();
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      running.set(userId, { abort, done });
      const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
      reply.raw.once("close", onClose);
      const timer = setTimeout(() => abort.abort(httpError(504, "AGENT_OPINION_TIMEOUT")), timeoutMs);
      const permissionPoll = setInterval(() => {
        try { authorize(); } catch (error) { abort.abort(error); }
      }, 2_000);
      const preflight = () => { abort.signal.throwIfAborted(); authorize(); };
      try {
        return await execute(abort.signal, preflight);
      } catch (error) {
        if (reply.raw.destroyed) return reply;
        const reason = abort.signal.aborted ? abort.signal.reason : error;
        if (reason instanceof HttpError) return apiError(reply, reason.statusCode, reason.code);
        if (abort.signal.aborted) return apiError(reply, 409, "AGENT_OPINION_FAILED");
        return apiError(reply, 502, "AGENT_OPINION_FAILED");
      } finally {
        clearTimeout(timer);
        clearInterval(permissionPoll);
        reply.raw.removeListener("close", onClose);
        running.delete(userId);
        finish();
      }
    },
    async close() {
      closing = true;
      for (const { abort } of running.values()) abort.abort();
      await Promise.allSettled([...running.values()].map(job => job.done));
    }
  };
}

export type AgentBatchGate = ReturnType<typeof createAgentBatchGate>;

export async function availableBatchAgents(agents: AgentService) {
  const allowed = agents.policy().allowed;
  const choices = await Promise.all(AGENT_IDS.filter(agent => allowed.includes(agent)).map(async agent => {
    const detected = await agents.registry.detect(agent);
    return detected.executable ? agent : null;
  }));
  const stillAllowed = agents.policy().allowed;
  return choices.filter((choice): choice is AgentId => choice !== null && stillAllowed.includes(choice));
}
