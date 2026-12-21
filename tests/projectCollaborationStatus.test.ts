// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EventEmitter } from "node:events";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ProjectCollaboration, SharedCompileState } from "../src/client/collaboration";
import { collaborationSaveState } from "../src/client/workspace/collaborationStatus";
import { useWorkspaceRefresh } from "../src/client/workspace/useWorkspaceRefresh";
import { useProjectCollaboration } from "../src/client/workspace/useProjectCollaboration";
import { useProjectCompilation, type LatestCompileResponse } from "../src/client/workspace/useProjectCompilation";
import { useProjectMentions } from "../src/client/workspace/useProjectMentions";
import type { Project } from "../src/client/types";
import { api } from "../src/client/api";
import "../src/client/i18n";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), api: vi.fn() }));

function subscribe<T>(listeners: Set<T>, listener: T) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

class ControlledCollaboration {
  readonly doc = new Y.Doc();
  readonly provider = new EventEmitter();
  readonly awareness = new EventEmitter();
  readonly meta = this.doc.getMap("texlite:meta");
  readonly protocolListeners = new Set<() => void>();
  readonly permissionListeners = new Set<Parameters<ProjectCollaboration["onPermissionChanged"]>[0]>();
  readonly metadataListeners = new Set<Parameters<ProjectCollaboration["onMetadata"]>[0]>();
  readonly compileListeners = new Set<() => void>();
  readonly leaseListeners = new Set<() => void>();
  readonly draftListeners = new Set<() => void>();
  hasDirectMetadata = false;
  connected = false;
  synced = false;
  currentPermission = "edit";
  serverPermission: Project["permission"] | null = null;
  hasWritableDraft = false;
  hasOtherWritableDraft = false;
  readonly sessions = vi.fn<ProjectCollaboration["sessions"]>(() => []);
  readonly compileStates = vi.fn<ProjectCollaboration["compileStates"]>(() => ({}));
  readonly formatLeaseStates = vi.fn<ProjectCollaboration["formatLeaseStates"]>(() => []);
  readonly connect = vi.fn(() => this.transport("connecting"));
  readonly reconnect = vi.fn(() => {
    this.provider.emit("connection-close");
    this.transport("connecting");
  });
  readonly setPermission = (permission: string) => { this.currentPermission = permission; };
  readonly onMetadata = (listener: Parameters<ProjectCollaboration["onMetadata"]>[0]) => subscribe(this.metadataListeners, listener);
  readonly onCompileStates = (listener: () => void) => subscribe(this.compileListeners, listener);
  readonly onFormatLeaseState = (listener: () => void) => subscribe(this.leaseListeners, listener);
  readonly onDraftReady = (listener: () => void) => subscribe(this.draftListeners, listener);
  readonly onProtocolUpgrade = (listener: () => void) => subscribe(this.protocolListeners, listener);
  readonly onDraftResetFailure = () => () => {};
  readonly onPermissionChanged = (listener: Parameters<ProjectCollaboration["onPermissionChanged"]>[0]) => subscribe(this.permissionListeners, listener);

  transport(status: "connecting" | "connected" | "disconnected") {
    this.connected = status === "connected";
    if (!this.connected) this.synced = false;
    this.provider.emit("status", { status });
  }

  synchronize(value: boolean) {
    this.synced = value;
    this.provider.emit("sync", value);
  }

  get client() { return this as unknown as ProjectCollaboration; }
}

let root: Root, container: HTMLDivElement, collaboration: ControlledCollaboration;
let current: ReturnType<typeof useProjectCollaboration>;
let ready: boolean;
const savedState = "editor.savedAt";

function Harness() {
  current = useProjectCollaboration(collaboration.client, "main.tex", "edit", ready);
  return createElement("output", null, collaborationSaveState(current.status, savedState, collaboration.hasWritableDraft));
}

async function render(nextReady = ready) {
  ready = nextReady;
  await act(async () => { root.render(createElement(Harness)); });
}

async function connect() {
  await act(async () => {
    collaboration.transport("connected");
    collaboration.synchronize(true);
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  collaboration = new ControlledCollaboration();
  ready = false;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  collaboration.doc.destroy();
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("workspace collaboration connection status", () => {
  it.each(["read", "edit"] as const)("connects with fetched %s permission while initial compile metadata remains pending", async (permission) => {
    vi.useFakeTimers();
    vi.mocked(api).mockResolvedValue({ artifacts: [] });
    let project: Project | null = null;
    let resolveLatest!: (value: LatestCompileResponse) => void;
    const initialLatest = new Promise<LatestCompileResponse>((resolve) => { resolveLatest = resolve; });
    let compilation!: ReturnType<typeof useProjectCompilation>;
    const permissionsAtConnect: string[] = [];
    const permissionsAtRender: string[] = [];
    collaboration.connect.mockImplementation(() => { permissionsAtConnect.push(collaboration.currentPermission); collaboration.transport("connecting"); });
    function Workspace() {
      current = useProjectCollaboration(collaboration.client, project?.mainFile ?? "", project?.permission ?? "read", project?.id === "paper");
      if (project) permissionsAtRender.push(current.permission);
      compilation = useProjectCompilation({ projectId: "paper", project, mainFile: project?.mainFile ?? "", initialLatest,
        collaborationSynced: current.synced, pdfVisible: true, sharedState: null, onSharedState: vi.fn(),
        save: async () => true, saveOnly: async () => true, saveShortcutMode: "compile", loadOutline: async () => {}, onPreviewTab: vi.fn(), onError: vi.fn(),
        onCompileStart: vi.fn(), onCompileSuccess: vi.fn(), onPdfChanged: vi.fn() });
      return null;
    }
    await act(async () => root.render(createElement(Workspace)));
    expect(collaboration.connect).not.toHaveBeenCalled();
    project = { id: "paper", mainFile: "main.tex", permission } as Project;
    await act(async () => root.render(createElement(Workspace)));
    expect(permissionsAtConnect).toEqual([permission]);
    expect(permissionsAtRender[0]).toBe(permission);
    expect(compilation.pdfLoading).toBe(true);
    await connect();
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(current.synced).toBe(true);
    expect(compilation.pdfLoading).toBe(true);
    expect(collaboration.connect).toHaveBeenCalledOnce();
    await act(async () => resolveLatest({ mainFile: "main.tex", latestRun: null, pdfUrl: null, pdfCompiledAt: null, pdfSizeBytes: null, pdfLoadingMode: "full" }));
    expect(compilation.pdfLoading).toBe(false);
    expect(current.synced).toBe(true);
    expect(collaboration.connect).toHaveBeenCalledOnce();
  });

  it.each([["edit", "read"], ["read", "edit"]] as const)(
    "applies a %s to %s permission change received during sync immediately and keeps it after handshake",
    async (initial, next) => {
      let replaceWithHttpSnapshot!: (permission: Project["permission"]) => void;
      function Workspace() {
        const [permission, setPermission] = useState<Project["permission"]>(initial);
        replaceWithHttpSnapshot = setPermission;
        current = useProjectCollaboration(collaboration.client, "main.tex", permission, true, setPermission);
        return createElement("output", null, permission);
      }
      await act(async () => root.render(createElement(Workspace)));
      await act(async () => collaboration.transport("connected"));
      await act(async () => {
        collaboration.serverPermission = next;
        collaboration.setPermission(next);
        for (const listener of collaboration.permissionListeners) listener(next, initial);
      });
      expect(current.status).toBe("syncing");
      expect(current.permission).toBe(next);
      expect(container.textContent).toBe(next);

      await act(async () => collaboration.synchronize(true));
      expect(current.status).toBe("connected");
      expect(container.textContent).toBe(next);
      expect(collaboration.currentPermission).toBe(next);
      expect(collaboration.connect).toHaveBeenCalledOnce();
      await act(async () => replaceWithHttpSnapshot(initial));
      expect(current.permission).toBe(next);
      expect(container.textContent).toBe(next);
      expect(collaboration.currentPermission).toBe(next);
    }
  );

  it.each([["edit", "read"], ["read", "edit"]] as const)(
    "accepts refreshed HTTP %s to %s permission after a disconnect clears socket authority",
    async (initial, next) => {
      collaboration.hasWritableDraft = true;
      let replaceWithHttpSnapshot!: (permission: Project["permission"]) => void;
      function Workspace() {
        const [permission, setPermission] = useState<Project["permission"]>(initial);
        replaceWithHttpSnapshot = setPermission;
        current = useProjectCollaboration(collaboration.client, "main.tex", permission, true, setPermission);
        return createElement("output", null, current.permission);
      }
      await act(async () => root.render(createElement(Workspace)));
      await connect();
      await act(async () => {
        collaboration.serverPermission = initial;
        collaboration.setPermission(initial);
      });
      await act(async () => {
        collaboration.serverPermission = null;
        collaboration.transport("disconnected");
      });
      await act(async () => replaceWithHttpSnapshot(next));
      expect(current.permission).toBe(next);
      expect(container.textContent).toBe(next);
      expect(collaboration.currentPermission).toBe(next);
      if (next === "read") {
        expect(current.permissionDowngrade).toMatchObject({ previous: "edit", localDraftReady: true });
      } else {
        expect(current.permissionDowngrade).toBeNull();
      }
    }
  );

  it("does not re-open a dismissed downgrade notice when syncing finishes and retains the downgrade across disconnect", async () => {
    collaboration.hasWritableDraft = true;
    function Workspace() {
      const [permission, setPermission] = useState<Project["permission"]>("edit");
      current = useProjectCollaboration(collaboration.client, "main.tex", permission, true, setPermission);
      return createElement("output", null, permission);
    }
    await act(async () => root.render(createElement(Workspace)));
    await act(async () => collaboration.transport("connected"));
    await act(async () => {
      collaboration.setPermission("read");
      for (const listener of collaboration.permissionListeners) listener("read", "edit");
    });
    expect(current.status).toBe("syncing");
    expect(container.textContent).toBe("read");
    expect(current.permissionDowngrade).toMatchObject({ previous: "edit", localDraftReady: true });

    await act(async () => current.dismissPermissionDowngrade());
    expect(current.permissionDowngrade).toBeNull();

    await act(async () => collaboration.transport("disconnected"));
    expect(container.textContent).toBe("read");
    expect(current.permissionDowngrade).toBeNull();

    await act(async () => {
      collaboration.transport("connected");
      collaboration.synchronize(true);
    });
    expect(current.status).toBe("connected");
    expect(container.textContent).toBe("read");
    expect(current.permissionDowngrade).toBeNull();
  });

  it("does not publish a stale permission back to refreshed project metadata and surfaces stored drafts on HTTP downgrade", async () => {
    collaboration.hasWritableDraft = true;
    const updatePermission = vi.fn();
    function Workspace({ permission }: { permission: Project["permission"] }) {
      current = useProjectCollaboration(collaboration.client, "main.tex", permission, true, updatePermission);
      return null;
    }
    await act(async () => root.render(createElement(Workspace, { permission: "edit" })));
    await connect();
    await act(async () => root.render(createElement(Workspace, { permission: "read" })));
    expect(current.permission).toBe("read");
    expect(collaboration.currentPermission).toBe("read");
    expect(current.permissionDowngrade).toMatchObject({ previous: "edit", localDraftReady: true });
    expect(updatePermission).not.toHaveBeenCalled();
  });

  it("surfaces a stored writable draft when a read-only project finishes loading without re-opening after dismiss", async () => {
    collaboration.hasWritableDraft = true;
    collaboration.currentPermission = "read";
    const updatePermission = vi.fn();
    function Workspace({ isReady }: { isReady: boolean }) {
      current = useProjectCollaboration(collaboration.client, "main.tex", "read", isReady, updatePermission);
      return null;
    }
    await act(async () => root.render(createElement(Workspace, { isReady: false })));
    expect(current.permissionDowngrade).toBeNull();

    await act(async () => root.render(createElement(Workspace, { isReady: true })));
    expect(current.permissionDowngrade).toMatchObject({ previous: "edit", localDraftReady: true });
    expect(updatePermission).not.toHaveBeenCalled();

    await act(async () => current.dismissPermissionDowngrade());
    await connect();
    expect(current.permissionDowngrade).toBeNull();
  });

  it.each([true, false])("reads an existing provider's handshake state when subscribing (synced=%s)", async (synced) => {
    collaboration.connected = true;
    collaboration.synced = synced;
    await render();
    expect(current.status).toBe(synced ? "connected" : "syncing");
    expect(current.synced).toBe(synced);
    expect(collaboration.connect).not.toHaveBeenCalled();
  });

  it("does not call deferred startup or a pending document handshake offline", async () => {
    collaboration.hasWritableDraft = true;
    await render();
    expect(collaboration.connect).not.toHaveBeenCalled();
    expect(current.status).toBe("connecting");
    expect(container.textContent).toBe("editor.collaboration.connecting");
    await render(true);
    expect(collaboration.connect).toHaveBeenCalledOnce();
    expect(current.status).toBe("connecting");
    await act(async () => collaboration.transport("connected"));
    expect(current.status).toBe("syncing");
    expect(current.synced).toBe(false);
    expect(container.textContent).toBe("editor.collaboration.syncing");
    await act(async () => collaboration.synchronize(false));
    expect(current.status).toBe("syncing");
    await act(async () => collaboration.synchronize(true));
    expect(current.status).toBe("connected");
    expect(current.synced).toBe(true);
    expect(container.textContent).toBe(savedState);
    expect(collaboration.hasWritableDraft).toBe(true);
  });

  it.each(["connection-error", "connection-close"])("detects an initial %s even without a provider disconnected event", async (event) => {
    await render(true);
    await act(async () => { collaboration.provider.emit(event); });
    expect(current.status).toBe("disconnected");
    expect(current.synced).toBe(false);
    expect(container.textContent).toBe("editor.collaboration.disconnected");
  });

  it("detects an explicit transport disconnect even if no close or error event was observed", async () => {
    await render(true);
    await connect();
    await act(async () => collaboration.transport("disconnected"));
    expect(current.status).toBe("disconnected");
    expect(current.synced).toBe(false);
    expect(container.textContent).toBe("editor.collaboration.disconnected");
  });

  it("recovers the saved label after a genuine disconnect and an automatic retry without editing the document", async () => {
    collaboration.hasWritableDraft = true;
    collaboration.doc.getText("source:main.tex").insert(0, "Unsent draft");
    await render(true);
    await connect();
    await act(async () => {
      collaboration.provider.emit("connection-close");
      collaboration.transport("disconnected");
    });
    expect(current.status).toBe("disconnected");
    expect(current.synced).toBe(false);
    expect(container.textContent).toBe("editor.offlineDraft");
    await act(async () => collaboration.transport("connecting"));
    expect(current.status).toBe("connecting");
    expect(container.textContent).toBe("editor.collaboration.connecting");
    await act(async () => collaboration.transport("connected"));
    expect(current.status).toBe("syncing");
    expect(current.synced).toBe(false);
    await act(async () => collaboration.synchronize(true));
    expect(container.textContent).toBe(savedState);
    expect(collaboration.doc.getText("source:main.tex").toString()).toBe("Unsent draft");
    expect(collaboration.hasWritableDraft).toBe(true);
  });

  it("retains revision markers across temporary disconnects while clearing live transport state", async () => {
    const compile: SharedCompileState = {
      mainFile: "main.tex", runId: "run", status: "running",
      requestedBy: { id: "alice", username: "alice", name: "Alice" }, updatedAt: "2026-10-26T00:00:00Z"
    };
    const fileEvent = { kind: "delete" as const, path: "old.tex", revision: "files-rev-1" };
    collaboration.compileStates.mockReturnValue({ "main.tex": compile });
    await render(true);
    await connect();
    await act(async () => {
      collaboration.doc.transact(() => {
        collaboration.meta.set("commentsRevision", "revision");
        collaboration.meta.set("filesEvent", fileEvent);
        collaboration.meta.set("dictionaryRevision", "dict-1");
        collaboration.meta.set("chktexSettingsRevision", "chktex-1");
        collaboration.meta.set("historyWarning", true);
      }, collaboration.provider);
    });
    expect(current.compileState).toEqual(compile);
    expect(current.commentsRevision).toBe("revision");
    expect(current.filesEvent).toEqual(fileEvent);
    expect(current.dictionaryRevision).toBe("dict-1");
    expect(current.compilerSettingsRevision).toBe("chktex-1");
    expect(current.historyWarning).toBe(true);
    await act(async () => collaboration.synchronize(false));
    expect(current.status).toBe("syncing");
    expect(current.synced).toBe(false);
    expect(current.compileState).toEqual(compile);
    expect(current.commentsRevision).toBe("revision");
    expect(current.filesEvent).toBe(fileEvent);
    expect(current.historyWarning).toBe(true);
    await act(async () => collaboration.provider.emit("connection-error"));
    expect(current.status).toBe("disconnected");
    expect(current.compileState).toBeNull();
    expect(current.historyWarning).toBe(false);
    expect(current.commentsRevision).toBe("revision");
    expect(current.filesEvent).toBe(fileEvent);
    expect(current.dictionaryRevision).toBe("dict-1");
    expect(current.compilerSettingsRevision).toBe("chktex-1");
    await connect();
    expect(current.compileState).toEqual(compile);
    expect(current.commentsRevision).toBe("revision");
    expect(current.filesEvent).toBe(fileEvent);

    await act(async () => {
      collaboration.doc.transact(() => {
        collaboration.meta.set("commentsRevision", "revision-2");
        collaboration.meta.set("filesEvent", { kind: "delete", path: "old.tex", revision: "files-rev-1" });
      }, collaboration.provider);
    });
    expect(current.commentsRevision).toBe("revision-2");
    expect(current.filesEvent).toBe(fileEvent);
  });

  it("ignores local IndexedDB texlite:meta hydration before and after sync", async () => {
    const staleDoc = new Y.Doc();
    staleDoc.clientID = 900;
    const staleMeta = staleDoc.getMap("texlite:meta");
    staleMeta.set("filesEvent", { kind: "delete", path: "sec1.tex", revision: "stale-files" });
    staleMeta.set("historyWarning", true);
    staleMeta.set("commentsRevision", "stale-comments");
    staleMeta.set("dictionaryRevision", "stale-dict");
    staleMeta.set("chktexSettingsRevision", "stale-chktex");
    staleMeta.set("sourceFileSizes", [{ path: "sec1.tex", size: 42, mtimeMs: 1000 }]);
    const staleBytes = Y.encodeStateAsUpdate(staleDoc);
    staleDoc.destroy();

    Y.applyUpdate(collaboration.doc, staleBytes, "indexeddb");
    await render(true);
    await connect();
    expect(current.filesEvent).toBeNull();
    expect(current.historyWarning).toBe(false);
    expect(current.commentsRevision).toBe("");
    expect(current.dictionaryRevision).toBe("");
    expect(current.compilerSettingsRevision).toBe("");
    expect(current.persistedSourceSizes.size).toBe(0);

    // Even when a lower-clientID server update arrives before the server's
    // corrective overwrite and loses LWW to the stale IndexedDB entry, the
    // unchanged key must not surface the stale IndexedDB filesEvent.
    const lowerServer = new Y.Doc();
    lowerServer.clientID = 500;
    lowerServer.getMap("texlite:meta").set("filesEvent", { kind: "update", path: "sec1.tex", revision: "live-files" });
    const lowerServerUpdate = Y.encodeStateAsUpdate(lowerServer);
    lowerServer.destroy();

    await act(async () => {
      Y.applyUpdate(collaboration.doc, lowerServerUpdate, collaboration.provider);
    });
    expect(current.filesEvent).toBeNull();

    // A later non-provider local transaction must remain ignored as well.
    await act(async () => {
      collaboration.doc.transact(() => {
        collaboration.meta.set("historyWarning", true);
        collaboration.meta.set("commentsRevision", "local-only");
      }, "indexeddb");
    });
    expect(current.historyWarning).toBe(false);
    expect(current.commentsRevision).toBe("");

    // Genuine provider updates still apply cleanly.
    await act(async () => {
      collaboration.doc.transact(() => {
        collaboration.meta.set("filesEvent", { kind: "update", path: "sec1.tex", revision: "live-files-2" });
        collaboration.meta.set("commentsRevision", "live-comments");
        collaboration.meta.set("historyWarning", true);
      }, collaboration.provider);
    });
    expect(current.filesEvent).toEqual({ kind: "update", path: "sec1.tex", revision: "live-files-2" });
    expect(current.commentsRevision).toBe("live-comments");
    expect(current.historyWarning).toBe(true);
  });

  it("uses direct patches once and ignores shadowed Yjs events after negotiation", async () => {
    await render(true);
    await connect();
    collaboration.hasDirectMetadata = true;
    const publish = (values: Record<string, unknown>) => {
      for (const listener of collaboration.metadataListeners) listener(new Map(Object.entries(values)));
    };
    const filesEvent = { kind: "update", path: "main.tex", revision: "live" };
    await act(async () => {
      publish({ filesEvent, historyWarning: true, commentsRevision: "live" });
      publish({ sourceFileSizes: [{ path: "main.tex", size: 42, mtimeMs: 10 }] });
      collaboration.doc.transact(() => {
        collaboration.meta.set("commentsRevision", "old");
        collaboration.meta.set("historyWarning", false);
      }, collaboration.provider);
    });
    expect(current.historyWarning).toBe(true);
    expect(current.commentsRevision).toBe("live");
    await act(async () => collaboration.transport("disconnected"));
    await connect();
    await act(async () => publish({ filesEvent: { ...filesEvent }, historyWarning: true }));
    expect(current.filesEvent).toBe(filesEvent);
    expect(current.persistedSourceSizes.get("main.tex")?.size).toBe(42);
    expect(current.historyWarning).toBe(true);
  });

  it("retries only failed or unfinished reads on reconnect, without replaying UI actions", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let refresh!: ReturnType<typeof useWorkspaceRefresh>;
    function Workspace() {
      current = useProjectCollaboration(collaboration.client, "main.tex", "edit", true);
      refresh = useWorkspaceRefresh("paper", current.status);
      useProjectMentions("paper", current.commentsRevision, vi.fn());
      return null;
    }
    vi.mocked(api).mockReset().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ mentions: [] });
    const files = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const dictionary = vi.fn().mockResolvedValue(undefined);
    const settings = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(undefined);
    try {
      await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Workspace))));
      await connect();
      await act(async () => {
        refresh("files", files);
        refresh("dictionary", dictionary);
        refresh("settings", settings);
      });
      await act(async () => collaboration.transport("disconnected"));
      await act(async () => collaboration.transport("connected"));
      expect(files).toHaveBeenCalledOnce();
      await act(async () => collaboration.synchronize(true));
      expect(files).toHaveBeenCalledTimes(2);
      expect(settings.mock.calls[0][0].aborted).toBe(true);
      expect(settings).toHaveBeenCalledTimes(2);
      expect(dictionary).toHaveBeenCalledOnce();
      expect(api).toHaveBeenCalledTimes(2);
      await act(async () => collaboration.transport("disconnected"));
      await connect();
      expect(files).toHaveBeenCalledTimes(2);
      expect(settings).toHaveBeenCalledTimes(2);
      expect(api).toHaveBeenCalledTimes(2);
    } finally { client.clear(); }
  });

  it("does not trigger offline mention refetches or reconnect replay storms on transient disconnects", async () => {
    vi.mocked(api).mockReset();
    vi.mocked(api).mockResolvedValue({ mentions: [] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onError = vi.fn();

    function MentionsHarness() {
      current = useProjectCollaboration(collaboration.client, "main.tex", "edit", true);
      useProjectMentions("paper", current.commentsRevision, onError);
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(MentionsHarness)));
      });
      await connect();
      expect(vi.mocked(api)).toHaveBeenCalledTimes(1);

      await act(async () => {
        collaboration.doc.transact(() => {
          collaboration.meta.set("commentsRevision", "rev-1");
        }, collaboration.provider);
      });
      expect(vi.mocked(api)).toHaveBeenCalledTimes(2);

      // Temporary disconnect and reconnect without a newer revision must not
      // trigger either an offline failure fetch or a redundant reconnect fetch.
      await act(async () => {
        collaboration.provider.emit("connection-close");
        collaboration.transport("disconnected");
      });
      await connect();
      expect(vi.mocked(api)).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();

      // A genuine new revision after reconnect still refreshes mentions once.
      await act(async () => {
        collaboration.doc.transact(() => {
          collaboration.meta.set("commentsRevision", "rev-2");
        }, collaboration.provider);
      });
      expect(vi.mocked(api)).toHaveBeenCalledTimes(3);
    } finally {
      queryClient.clear();
    }
  });

  it("keeps a manual reconnect pending until the next handshake completes", async () => {
    await render(true);
    await connect();
    await act(async () => current.reconnect());
    expect(collaboration.reconnect).toHaveBeenCalledOnce();
    expect(current.status).toBe("connecting");
    expect(current.synced).toBe(false);
    await act(async () => collaboration.transport("connected"));
    expect(current.status).toBe("syncing");
    await act(async () => collaboration.synchronize(true));
    expect(current.status).toBe("connected");
  });

  it("marks revoked access unavailable and preserves the draft", async () => {
    collaboration.hasWritableDraft = true;
    await render(true);
    await connect();
    await act(async () => { for (const listener of collaboration.permissionListeners) listener("revoked", "edit"); });
    expect(current.status).toBe("disconnected");
    expect(current.synced).toBe(false);
    expect(collaboration.hasWritableDraft).toBe(true);
  });

  it("does not allow a reconnect to bypass a protocol upgrade and removes listeners on unmount", async () => {
    await render(true);
    await connect();
    await act(async () => { for (const listener of collaboration.protocolListeners) listener(); });
    expect(current.protocolUpgradeRequired).toBe(true);
    expect(current.status).toBe("disconnected");
    expect(current.synced).toBe(false);
    await act(async () => current.reconnect());
    expect(collaboration.reconnect).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(collaboration.provider.eventNames()).toEqual([]);
    expect(collaboration.awareness.eventNames()).toEqual([]);
    for (const listeners of [collaboration.protocolListeners, collaboration.permissionListeners,
      collaboration.compileListeners, collaboration.leaseListeners, collaboration.draftListeners]) {
      expect(listeners.size).toBe(0);
    }
  });

  it("ignores awareness cursor changes that do not alter active session metadata", async () => {
    const makeSession = (filePath = "main.tex", editing = true) => ({
      clientId: 1, userId: "alice", username: "alice", name: "Alice", avatarStyle: "initials",
      color: "#2563eb", colorLight: "#dbeafe", permission: "edit" as const, filePath, editing, local: true
    });
    let filePath = "main.tex";
    let editing = true;
    collaboration.sessions.mockImplementation(() => [makeSession(filePath, editing)]);

    let renders = 0;
    function CountingHarness() {
      renders += 1;
      current = useProjectCollaboration(collaboration.client, "main.tex", "edit", true);
      return null;
    }
    await act(async () => { root.render(createElement(CountingHarness)); });
    await connect();

    const initialSessions = current.activeSessions;
    const rendersAfterConnect = renders;
    expect(initialSessions).toHaveLength(1);

    await act(async () => {
      collaboration.awareness.emit("change");
      collaboration.awareness.emit("change");
      collaboration.awareness.emit("change");
    });
    expect(current.activeSessions).toBe(initialSessions);
    expect(renders).toBe(rendersAfterConnect);

    filePath = "other.tex";
    editing = false;
    await act(async () => {
      collaboration.awareness.emit("change");
    });
    expect(current.activeSessions).not.toBe(initialSessions);
    expect(current.activeSessions[0]).toMatchObject({ filePath: "other.tex", editing: false });
    expect(renders).toBe(rendersAfterConnect + 1);
  });
});

describe("connection labels over save progress", () => {
  it.each(["editor.saved", "editor.savedAt", "editor.pending", "editor.saving", "editor.saveFailed"])("restores %s when the document is ready", (saveState) => {
    expect(collaborationSaveState("connecting", saveState, true)).toBe("editor.collaboration.connecting");
    expect(collaborationSaveState("syncing", saveState, true)).toBe("editor.collaboration.syncing");
    expect(collaborationSaveState("disconnected", saveState, true)).toBe("editor.offlineDraft");
    expect(collaborationSaveState("disconnected", saveState, false)).toBe("editor.collaboration.disconnected");
    expect(collaborationSaveState("connected", saveState, false)).toBe(saveState);
    expect(collaborationSaveState("connected", saveState, true, true)).toBe("editor.localDraft");
    expect(collaborationSaveState("connected", saveState, false, true)).toBe(saveState);
    expect(collaborationSaveState("disconnected", saveState, true, true)).toBe("editor.offlineDraft");
  });

  it("keeps loading state while read-only with a local draft until the file initializes", () => {
    expect(collaborationSaveState("connected", "editor.loading", true, true)).toBe("editor.loading");
  });

  it("shows local draft after permission downgrade until edit permission is restored and flushed", async () => {
    let permission: Project["permission"] = "edit";
    let persisted = false;
    function DraftStatusHarness() {
      current = useProjectCollaboration(collaboration.client, "main.tex", permission, true, (next) => { permission = next; });
      const readOnly = current.permission === "read";
      const hasDraft = !persisted && collaboration.hasWritableDraft;
      const saveState = persisted ? "editor.savedAt" : "editor.pending";
      return createElement("output", null, collaborationSaveState(current.status, saveState, hasDraft, readOnly));
    }
    await act(async () => { root.render(createElement(DraftStatusHarness)); });
    await connect();
    collaboration.hasWritableDraft = true;

    await act(async () => {
      collaboration.currentPermission = "read";
      collaboration.serverPermission = "read";
      for (const listener of collaboration.permissionListeners) listener("read", "edit");
    });
    expect(container.textContent).toBe("editor.localDraft");
    await act(async () => { current.dismissPermissionDowngrade(); });
    expect(container.textContent).toBe("editor.localDraft");

    await act(async () => {
      collaboration.currentPermission = "edit";
      collaboration.serverPermission = "edit";
      for (const listener of collaboration.permissionListeners) listener("edit", "read");
    });
    expect(container.textContent).toBe("editor.pending");

    await act(async () => {
      persisted = true;
      collaboration.hasWritableDraft = false;
      root.render(createElement(DraftStatusHarness));
    });
    expect(container.textContent).toBe("editor.savedAt");
  });
});
