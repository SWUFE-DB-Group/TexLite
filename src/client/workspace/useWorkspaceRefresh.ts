import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CollaborationStatus } from "../collaboration";
import { accessRejected } from "./discussionCache";

type Resource = "files" | "dictionary" | "settings";
type Refresh = (signal: AbortSignal) => Promise<void>;

// Keep the read, not the UI action that triggered it. In particular a retry
// must never repeat a tab move, selection reset or deletion notification.
export function useWorkspaceRefresh(projectId: string, status: CollaborationStatus) {
  const client = useQueryClient();
  const pending = useRef(new Map<Resource, { controller: AbortController; retry: () => void; interrupted: boolean }>());
  const disconnected = useRef(false);
  const wasConnected = useRef(false);

  useEffect(() => {
    const requests = pending.current;
    disconnected.current = false;
    wasConnected.current = false;
    return () => {
      for (const request of requests.values()) request.controller.abort();
      requests.clear();
    };
  }, [projectId]);

  useEffect(() => {
    // A manual reconnect may batch the close and connecting events.
    const reconnecting = wasConnected.current && status === "connecting";
    if (status === "connected") wasConnected.current = true;
    if (status === "disconnected" || reconnecting) {
      disconnected.current = true;
      for (const request of pending.current.values()) request.interrupted = true;
    }
    if (!disconnected.current || status !== "connected") return;
    disconnected.current = false;
    for (const request of [...pending.current.values()]) {
      if (request.interrupted) request.retry();
    }
    // A WebSocket reconnect need not fire the browser's online event.
    void client.refetchQueries({
      queryKey: ["discussion", projectId], type: "active", fetchStatus: "idle",
      predicate: ({ state }) => state.status === "error" && !accessRejected(state.error)
    });
  }, [client, projectId, status]);

  return useCallback((resource: Resource, read: Refresh, onError?: (error: unknown) => void) => {
    const requests = pending.current;
    let latest: AbortController;
    const run = () => {
      requests.get(resource)?.controller.abort();
      const controller = new AbortController();
      latest = controller;
      const request = { controller, retry: run, interrupted: false };
      requests.set(resource, request);
      void read(controller.signal).then(() => {
        if (!controller.signal.aborted) requests.delete(resource);
      }, (error) => {
        if (controller.signal.aborted) return;
        if (accessRejected(error)) requests.delete(resource);
        else request.interrupted = true;
        onError?.(error);
      });
    };
    run();
    return () => {
      latest.abort();
      if (requests.get(resource)?.retry === run) requests.delete(resource);
    };
  }, []);
}
