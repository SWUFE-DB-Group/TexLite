import { useEffect, useRef, useState } from "react";
import {
  type ProjectCollaboration,
  type ActiveSession,
  type CollaborationStatus,
  type FilesEvent,
  type FormatLeaseState,
  type SharedCompileState
} from "../collaboration";
import type { Project } from "../types";
import type { PersistedSourceSize } from "../../shared/collaborationProtocol";
import type { Transaction, YMapEvent } from "yjs";

export interface PermissionDowngradeNotice {
  previous: Project["permission"];
  localDraftReady: boolean;
  otherTabDraft: boolean;
}

function isFilesEvent(value: unknown): value is FilesEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<FilesEvent>;
  return (event.kind === "update" || event.kind === "move" || event.kind === "delete")
    && typeof event.revision === "string";
}

function sameActiveSessions(current: readonly ActiveSession[], next: readonly ActiveSession[]): boolean {
  if (current.length !== next.length) return false;
  for (let index = 0; index < current.length; index += 1) {
    const a = current[index];
    const b = next[index];
    if (a.clientId !== b.clientId || a.userId !== b.userId || a.username !== b.username || a.name !== b.name
      || a.avatarStyle !== b.avatarStyle || a.color !== b.color || a.colorLight !== b.colorLight
      || a.permission !== b.permission || a.filePath !== b.filePath || a.editing !== b.editing || a.local !== b.local) {
      return false;
    }
  }
  return true;
}

export function useProjectCollaboration(
  collaboration: ProjectCollaboration,
  activeMainFile: string,
  projectPermission: Project["permission"],
  ready: boolean,
  onProjectPermissionChange?: (permission: Project["permission"]) => void
) {
  const [transportStatus, setTransportStatus] = useState<Exclude<CollaborationStatus, "syncing">>("connecting");
  const [synced, setSynced] = useState(false);
  const [activeSessions, setActiveSessionsState] = useState<ActiveSession[]>([]);
  const activeSessionsRef = useRef<ActiveSession[]>([]);
  const updateActiveSessions = (next: ActiveSession[]) => {
    if (sameActiveSessions(activeSessionsRef.current, next)) return;
    activeSessionsRef.current = next;
    setActiveSessionsState(next);
  };
  const [compileState, setCompileState] = useState<SharedCompileState | null>(null);
  const [filesEvent, setFilesEvent] = useState<FilesEvent | null>(null);
  const [persistedSourceSizes, setPersistedSourceSizes] = useState<ReadonlyMap<string, PersistedSourceSize>>(() => new Map());
  const [commentsRevision, setCommentsRevision] = useState("");
  const [historyWarning, setHistoryWarning] = useState(false);
  const [dictionaryRevision, setDictionaryRevision] = useState("");
  const [compilerSettingsRevision, setCompilerSettingsRevision] = useState("");
  const [formatLeaseStates, setFormatLeaseStates] = useState<FormatLeaseState[]>([]);
  const [localDraftReady, setLocalDraftReady] = useState(false);
  const [livePermission, setPermission] = useState<Project["permission"] | null>(null);
  // Before the first transport effect, the fetched project owns the permission.
  const permission = collaboration.serverPermission ?? livePermission ?? projectPermission;
  const [permissionDowngrade, setPermissionDowngrade] = useState<PermissionDowngradeNotice | null>(null);
  const [protocolUpgradeRequired, setProtocolUpgradeRequired] = useState(false);
  const [draftResetFailed, setDraftResetFailed] = useState(false);
  const activeMainFileRef = useRef(activeMainFile);
  const readyRef = useRef(ready);
  const transportStatusRef = useRef(transportStatus);
  const initializedPermissionRef = useRef<{ collaboration: ProjectCollaboration; ready: boolean }>({
    collaboration,
    ready: false
  });
  activeMainFileRef.current = activeMainFile;
  readyRef.current = ready;
  transportStatusRef.current = transportStatus;

  useEffect(() => {
    if (transportStatus !== "connected") {
      setCompileState(null);
      return;
    }
    const states = collaboration.compileStates();
    setCompileState(states[activeMainFile] ?? null);
  }, [activeMainFile, collaboration, transportStatus]);

  useEffect(() => {
    setFilesEvent(null);
    setPersistedSourceSizes(new Map());
    setCommentsRevision("");
    setHistoryWarning(false);
    setDictionaryRevision("");
    setCompilerSettingsRevision("");
    const refreshSessions = () => updateActiveSessions(collaboration.sessions());
    const syncCompileState = () => {
      if (transportStatusRef.current !== "connected") {
        setCompileState(null);
        return;
      }
      const states = collaboration.compileStates();
      setCompileState(states[activeMainFileRef.current] ?? null);
    };
    const updateTransportStatus = (nextStatus: Exclude<CollaborationStatus, "syncing">) => {
      transportStatusRef.current = nextStatus;
      setTransportStatus(nextStatus);
    };
    const clearConnectionState = () => {
      // Clear only ephemeral live-transport state. Retaining revision markers
      // and the last processed filesEvent across temporary disconnects avoids
      // firing doomed offline HTTP refetches and replaying old file events on
      // reconnect.
      setSynced(false);
      updateActiveSessions([]);
      setCompileState(null);
      setHistoryWarning(false);
      setFormatLeaseStates([]);
    };
    const handleStatus = ({ status: nextStatus }: { status: Exclude<CollaborationStatus, "syncing"> }) => {
      updateTransportStatus(nextStatus);
      if (nextStatus !== "connected") clearConnectionState();
      else {
        setSynced(collaboration.synced);
        syncCompileState();
      }
    };
    const handleSync = (nextSynced: boolean) => {
      setSynced(nextSynced);
      // An open socket can still be waiting for the initial Yjs handshake.
      // Losing synchronization alone is not evidence of a network failure.
      if (nextSynced) {
        refreshSessions();
        syncCompileState();
      }
    };
    const handleConnectionFailure = () => {
      updateTransportStatus("disconnected");
      clearConnectionState();
    };
    let lastFilesRevision: string | undefined;
    const applyMetadata = (patch: ReadonlyMap<string, unknown>) => {
      if (patch.has("historyWarning")) {
        setHistoryWarning(patch.get("historyWarning") === true);
      }
      const event = patch.get("filesEvent");
      const change = isFilesEvent(event) && event.revision !== lastFilesRevision ? event : null;
      if (change) {
        lastFilesRevision = change.revision;
        setFilesEvent(change);
      }
      if (patch.has("commentsRevision")) {
        const nextCommentsRevision = patch.get("commentsRevision");
        if (typeof nextCommentsRevision === "string") setCommentsRevision(nextCommentsRevision);
      }
      if (patch.has("dictionaryRevision")) {
        const nextDictionaryRevision = patch.get("dictionaryRevision");
        if (typeof nextDictionaryRevision === "string") setDictionaryRevision(nextDictionaryRevision);
      }
      if (patch.has("chktexSettingsRevision")) {
        const nextCompilerSettingsRevision = patch.get("chktexSettingsRevision");
        if (typeof nextCompilerSettingsRevision === "string") setCompilerSettingsRevision(nextCompilerSettingsRevision);
      }
      if (patch.has("compileStates")) {
        syncCompileState();
      }
      const batch = patch.get("sourceFileSizes");
      if (!change && !Array.isArray(batch)) return;
      setPersistedSourceSizes((current) => {
        const next = new Map(current);
        if (change) {
          const roots = change.kind === "move" ? [change.source, change.destination] : [change.path];
          for (const path of next.keys()) {
            if (roots.some((root) => !root || path === root || path.startsWith(`${root}/`))) next.delete(path);
          }
        }
        if (Array.isArray(batch)) for (const row of batch) {
          if (row && typeof row.path === "string" && Number.isSafeInteger(row.size) && row.size >= 0 && Number.isFinite(row.mtimeMs)) {
            next.set(row.path, { path: row.path, size: row.size, mtimeMs: row.mtimeMs });
          }
        }
        return next;
      });
    };
    const handleMeta = (event: YMapEvent<unknown>, transaction: Transaction) => {
      // Compatibility with servers predating the direct metadata handshake.
      if (collaboration.hasDirectMetadata || transaction.origin !== collaboration.provider) return;
      applyMetadata(new Map(Array.from(event.changes.keys.keys(), (key) => [key, collaboration.meta.get(key)])));
    };
    const stopMetadata = collaboration.onMetadata(applyMetadata);
    collaboration.awareness.on("change", refreshSessions);
    collaboration.provider.on("status", handleStatus);
    collaboration.provider.on("sync", handleSync);
    collaboration.provider.on("connection-close", handleConnectionFailure);
    collaboration.provider.on("connection-error", handleConnectionFailure);
    collaboration.meta.observe(handleMeta);
    const stopCompileStateListener = collaboration.onCompileStates(syncCompileState);
    const stopProtocolUpgradeListener = collaboration.onProtocolUpgrade(() => {
      setProtocolUpgradeRequired(true);
      updateTransportStatus("disconnected");
      clearConnectionState();
    });
    const stopDraftResetFailureListener = collaboration.onDraftResetFailure((failed) => {
      setDraftResetFailed(failed);
      if (failed) handleConnectionFailure();
    });
    const refreshFormatLeases = () => setFormatLeaseStates(collaboration.formatLeaseStates());
    const stopFormatLeaseListener = collaboration.onFormatLeaseState(refreshFormatLeases);
    const showStoredDraftNotice = () => {
      if (!readyRef.current || collaboration.currentPermission !== "read") return;
      const localDraftReady = collaboration.hasWritableDraft;
      const otherTabDraft = collaboration.hasOtherWritableDraft;
      if (!localDraftReady && !otherTabDraft) return;
      setPermissionDowngrade({ previous: "edit", localDraftReady, otherTabDraft });
    };
    const stopDraftListener = collaboration.onDraftReady(() => {
      setLocalDraftReady(true);
      // If the page was opened after an offline-capable editor was downgraded
      // and the project metadata has loaded, surface the same explicit draft
      // decision as a live downgrade. The readiness guard avoids interpreting
      // the hook's initial placeholder permission as a real downgrade.
      showStoredDraftNotice();
    });
    const stopPermissionListener = collaboration.onPermissionChanged((nextPermission, previousPermission) => {
      if (nextPermission === "revoked") {
        updateTransportStatus("disconnected");
        clearConnectionState();
        return;
      }
      setPermission(nextPermission);
      if (nextPermission === "read" && previousPermission !== "read") {
        setPermissionDowngrade({
          previous: previousPermission,
          localDraftReady: collaboration.hasWritableDraft,
          otherTabDraft: collaboration.hasOtherWritableDraft
        });
      } else if (nextPermission !== "read") setPermissionDowngrade(null);
    });
    // The provider starts disconnected intentionally. Once the caller marks
    // project access metadata ready, the separate effect below calls
    // connect(), and provider events update these values. Do not capture
    // `ready` here: this listener is installed once and would otherwise keep
    // the initial false value forever.
    updateTransportStatus(collaboration.connected ? "connected" : "connecting");
    setSynced(collaboration.synced);
    refreshSessions();
    syncCompileState();
    return () => {
      collaboration.awareness.off("change", refreshSessions);
      collaboration.provider.off("status", handleStatus);
      collaboration.provider.off("sync", handleSync);
      collaboration.provider.off("connection-close", handleConnectionFailure);
      collaboration.provider.off("connection-error", handleConnectionFailure);
      collaboration.meta.unobserve(handleMeta);
      stopMetadata();
      stopCompileStateListener();
      stopProtocolUpgradeListener();
      stopDraftResetFailureListener();
      stopFormatLeaseListener();
      stopDraftListener();
      stopPermissionListener();
    };
  }, [collaboration]);

  useEffect(() => {
    const wasReady = initializedPermissionRef.current.collaboration === collaboration
      && initializedPermissionRef.current.ready;
    initializedPermissionRef.current = { collaboration, ready };
    if (collaboration.serverPermission) return;
    const previousPermission = collaboration.currentPermission;
    collaboration.setPermission(projectPermission);
    setPermission(ready ? projectPermission : null);
    if (ready && projectPermission === "read" && (!wasReady || previousPermission !== "read")
      && (collaboration.hasWritableDraft || collaboration.hasOtherWritableDraft)) {
      setPermissionDowngrade({
        previous: "edit",
        localDraftReady: collaboration.hasWritableDraft,
        otherTabDraft: collaboration.hasOtherWritableDraft
      });
    } else if (projectPermission !== "read") {
      setPermissionDowngrade(null);
    }
  }, [collaboration, projectPermission, ready]);

  useEffect(() => {
    // Apply the fetched permission above before opening the transport. PDF,
    // compilation metadata and file indexing are independent of this gate.
    if (ready) collaboration.connect();
  }, [collaboration, ready]);

  const permissionDowngradeVisible = permissionDowngrade !== null;
  useEffect(() => {
    if (!permissionDowngradeVisible) return;
    const refreshDraftAvailability = () => {
      if (collaboration.currentPermission !== "read") return;
      const nextLocalDraftReady = collaboration.hasWritableDraft;
      const nextOtherTabDraft = collaboration.hasOtherWritableDraft;
      setPermissionDowngrade((current) => {
        if (!current
          || (current.localDraftReady === nextLocalDraftReady && current.otherTabDraft === nextOtherTabDraft)) {
          return current;
        }
        return {
          ...current,
          localDraftReady: nextLocalDraftReady,
          otherTabDraft: nextOtherTabDraft
        };
      });
    };
    refreshDraftAvailability();
    // localStorage does not dispatch a storage event in the tab that wrote it,
    // and a crashed tab cannot announce its departure. Poll only while this
    // rare modal is visible so an expired activity lease becomes actionable.
    const timer = window.setInterval(refreshDraftAvailability, 2_000);
    return () => window.clearInterval(timer);
  }, [collaboration, permissionDowngradeVisible]);

  const reconnect = () => {
    if (protocolUpgradeRequired) return;
    transportStatusRef.current = "connecting";
    setTransportStatus("connecting");
    setSynced(false);
    updateActiveSessions([]);
    setCompileState(null);
    setHistoryWarning(false);
    setFormatLeaseStates([]);
    collaboration.reconnect();
  };

  const dismissPermissionDowngrade = () => setPermissionDowngrade(null);
  const discardLocalDraft = async (): Promise<boolean> => {
    const discarded = await collaboration.discardLocalDraft();
    if (!discarded) return false;
    setPermissionDowngrade(null);
    window.location.reload();
    return true;
  };

  const status: CollaborationStatus = transportStatus === "connected" && !synced ? "syncing" : transportStatus;
  // The server's MESSAGE_PERMISSION packet is authoritative as soon as it arrives
  // (including during syncing or before a disconnect). Reconcile project metadata
  // immediately instead of waiting for the Yjs handshake to complete.
  useEffect(() => {
    if (!ready || permission === projectPermission) return;
    // A metadata refresh above may already have replaced this render's permission.
    if (permission === collaboration.currentPermission) onProjectPermissionChange?.(permission);
  }, [collaboration, ready, permission, projectPermission, onProjectPermissionChange]);

  return {
    collaboration,
    status,
    synced: transportStatus === "connected" && synced,
    activeSessions,
    compileState,
    setCompileState,
    formatLeaseStates,
    filesEvent,
    persistedSourceSizes,
    commentsRevision,
    historyWarning,
    dictionaryRevision,
    compilerSettingsRevision,
    localDraftReady,
    permission,
    protocolUpgradeRequired,
    draftResetFailed,
    reconnect,
    permissionDowngrade,
    dismissPermissionDowngrade,
    discardLocalDraft
  };
}
