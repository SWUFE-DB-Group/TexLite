import { useCallback, useEffect, useState } from "react";
import { api } from "../api";

export interface HarperAvailability {
  status: "checking" | "available" | "unavailable" | "error";
  recheck: () => void;
}

/** An explicit browser preference doesn't require probing Harper until Settings is opened. */
export function useHarperAvailability(projectId: string, enabled: boolean): HarperAvailability {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ projectId: string; revision: number; status: HarperAvailability["status"] } | null>(null);
  const recheck = useCallback(() => setRevision((value) => value + 1), []);
  const status = enabled && result?.projectId === projectId && result.revision === revision ? result.status : "checking";
  useEffect(() => {
    if (!enabled) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const finish = (status: HarperAvailability["status"]) => {
      if (!controller.signal.aborted) setResult({ projectId, revision, status });
    };
    void api<{ available: boolean }>(`/api/projects/${projectId}/spellcheck/status`, { signal: controller.signal })
      .then(({ available }) => finish(available ? "available" : "unavailable"), () => finish("error"));
    return () => controller.abort();
  }, [projectId, enabled, revision]);
  useEffect(() => {
    if (status !== "error") return;
    window.addEventListener("online", recheck, { once: true });
    return () => window.removeEventListener("online", recheck);
  }, [status, recheck]);
  return { status, recheck };
}
