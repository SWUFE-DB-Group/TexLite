import * as Y from "yjs";
import { clientUuid } from "./uuid";
import { WebsocketProvider } from "y-websocket";
import { encodeAwarenessUpdate, type Awareness } from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import { clearDocument, IndexeddbPersistence } from "y-indexeddb";
import { clearCollaborationDraftCache } from "./collaborationDraftCache";
import type { Project, User } from "./types";
import { appPath, scopedStorageKey } from "./basePath";
import { readStorage, removeStorage, storageKeys, writeStorage } from "./browserStorage";
import { isAvatarStyle } from "../shared/avatars";
export { avatarInitial } from "../shared/avatars";
import {
  COLLABORATION_PROTOCOL_VERSION,
  CollaborationMessageType,
  isCollaborationCleanMode,
  isCollaborationCompileStatus,
  type CollaborationSaveReceipt,
  type FormatLeaseState,
  type SharedCompileState,
  type SharedCompileStates
} from "../shared/collaborationProtocol";

export type { CollaborationSaveReceipt, FormatLeaseState, SharedCompileState, SharedCompileStates } from "../shared/collaborationProtocol";

const COLORS = [
  ["#1677c8", "#1677c833"], ["#d65745", "#d6574533"], ["#16866a", "#16866a33"],
  ["#9a58b5", "#9a58b533"], ["#d27b18", "#d27b1833"], ["#3f7d20", "#3f7d2033"],
  ["#be3e7b", "#be3e7b33"], ["#4964c6", "#4964c633"], ["#8a6a14", "#8a6a1433"],
  ["#087f8c", "#087f8c33"]
] as const;
const {
  Sync: MESSAGE_SYNC,
  Awareness: MESSAGE_AWARENESS,
  Flush: MESSAGE_FLUSH,
  Protocol: MESSAGE_PROTOCOL,
  Maintenance: MESSAGE_MAINTENANCE,
  Permission: MESSAGE_PERMISSION,
  CompileStates: MESSAGE_COMPILE_STATES,
  FormatLease: MESSAGE_FORMAT_LEASE,
  AgentReview: MESSAGE_AGENT_REVIEW
} = CollaborationMessageType;
const FORMAT_LEASE_REQUEST_TIMEOUT_MS = 60_000;
const WRITABLE_DRAFT_MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const WRITABLE_DRAFT_HEARTBEAT_MS = 15_000;
// Background tabs can throttle timers heavily. Keep enough margin to avoid
// treating an open, temporarily suspended tab as abandoned; pagehide releases
// the lease immediately during an ordinary close or navigation.
const WRITABLE_DRAFT_ACTIVE_MAX_AGE_MS = 5 * 60_000;

/** Workspace readiness includes the document handshake, not just an open socket. */
export type CollaborationStatus = "connecting" | "syncing" | "connected" | "disconnected";

export interface ActiveSession {
  clientId: number;
  userId: string;
  username: string;
  name: string;
  avatarStyle?: string | null;
  color: string;
  colorLight: string;
  permission: Project["permission"];
  filePath: string;
  editing: boolean;
  local: boolean;
}

export interface FilesEvent {
  kind: "update" | "move" | "delete";
  path?: string;
  source?: string;
  destination?: string;
  revision: string;
}

export interface FormatLease {
  path: string;
  token: string;
  expiresAt: number;
  confirm(): Promise<void>;
  renew(): Promise<void>;
  release(): Promise<void>;
}

interface FormatLeaseResponse {
  status: string;
  filePath: string;
  token: string;
  expiresAt: number;
}

interface WritableDraftMarker {
  generation: number;
  updatedAt: number;
  activeAt: number;
}

export function sharedCompileState(value: unknown): SharedCompileState | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<SharedCompileState>;
  const requestedBy = candidate.requestedBy;
  if (typeof candidate.mainFile !== "string" || typeof candidate.runId !== "string"
    || !isCollaborationCompileStatus(candidate.status)
    || (candidate.status === "cleaned" && !isCollaborationCleanMode(candidate.cleanMode))
    || (candidate.stale !== undefined && typeof candidate.stale !== "boolean")
    || typeof candidate.updatedAt !== "string"
    || !requestedBy || typeof requestedBy.id !== "string"
    || typeof requestedBy.username !== "string" || typeof requestedBy.name !== "string") return null;
  return candidate as SharedCompileState;
}

export function sharedCompileStates(value: unknown): SharedCompileStates {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: SharedCompileStates = {};
  for (const [mainFile, state] of Object.entries(value)) {
    const parsed = sharedCompileState(state);
    if (parsed && parsed.mainFile === mainFile) result[mainFile] = parsed;
  }
  return result;
}

export function writableDraftCoveredByFlush(
  markerGeneration: number,
  currentGeneration: number,
  flushedGeneration: number
): boolean {
  return markerGeneration <= flushedGeneration && currentGeneration <= flushedGeneration;
}

function draftMarkerActive(activeAt: number, now: number): boolean {
  return activeAt > 0 && now - activeAt <= WRITABLE_DRAFT_ACTIVE_MAX_AGE_MS;
}

export function writableDraftAvailability(
  markers: ReadonlyArray<{ tabId: string; activeAt: number }>,
  currentTabId: string,
  now: number
): { recoverable: boolean; otherActive: boolean } {
  return {
    // An inactive marker still identifies a draft in the shared IndexedDB,
    // but no live tab owns it, so the current tab may explicitly discard it.
    recoverable: markers.some((marker) => marker.tabId === currentTabId || !draftMarkerActive(marker.activeAt, now)),
    otherActive: markers.some((marker) => marker.tabId !== currentTabId && draftMarkerActive(marker.activeAt, now))
  };
}

// Yjs 13.6 registers an anonymous doc.destroy listener and does not remove
// it in UndoManager.destroy(). This session explicitly owns manager disposal.
// Detach only the listener(s) added by the synchronous constructor.
function createFileUndoManager(text: Y.Text): Y.UndoManager {
  const doc = text.doc!;
  const existing = new Set(doc._observers.get("destroy"));
  const manager = new Y.UndoManager(text);
  for (const listener of doc._observers.get("destroy") ?? []) {
    if (!existing.has(listener)) doc.off("destroy", listener);
  }
  return manager;
}

function disposeFileUndoManager(manager: Y.UndoManager): void {
  const { doc } = manager;
  const deletions = [...manager.undoStack, ...manager.redoStack].map((item) => item.deletions);
  manager.clear();
  manager.destroy();
  // clear() removes keep flags, but Yjs normally only collects items deleted
  // in the current transaction. Revisit the ranges this manager protected.
  if (doc.gc && deletions.length) Y.tryGc(Y.mergeDeleteSets(deletions), doc.store, doc.gcFilter);
}

export class CollaborativeEditBudgetError extends Error {
  constructor() {
    super("Too many changes to apply at once without blocking the editor.");
    this.name = "CollaborativeEditBudgetError";
  }
}

// Splitting CRDT items can shift the tail of a client's struct array on
// every edit. Bound dense edits on fragmented docs before changing any data.
const MAX_ATOMIC_TEXT_EDIT_GROUPS = 64_000;
const MAX_ESTIMATED_STRUCT_SHIFTS = 250_000_000;

export class ProjectCollaboration {
  readonly doc = new Y.Doc();
  readonly provider: WebsocketProvider;
  readonly awareness: Awareness;
  private draftPersistence: IndexeddbPersistence;
  get persistence(): IndexeddbPersistence { return this.draftPersistence; }
  private permission: Project["permission"] = "read";
  private authority: Project["permission"] | null = null;
  private accessRevoked = false;
  private activeFile = "";
  private epoch: string | null = null;
  private destroyed = false;
  private localDraftReady = false;
  private readonly draftListeners = new Set<() => void>();
  private readonly permissionListeners = new Set<(
    permission: Project["permission"] | "revoked",
    previous: Project["permission"]
  ) => void>();
  private readonly protocolUpgradeListeners = new Set<() => void>();
  private readonly metadataListeners = new Set<(patch: ReadonlyMap<string, unknown>) => void>();
  private directMetadata = false;
  private providerCompileValue: unknown;
  private readonly compileStateListeners = new Set<() => void>();
  private readonly agentReviewListeners = new Set<() => void>();
  private readonly flushRequests = new Map<string, {
    resolve: (receipt: CollaborationSaveReceipt) => void;
    reject: (error: Error) => void;
    timer: number;
    draftGeneration: number;
    recoveredMarkers: ReadonlyMap<string, string>;
  }>();
  private readonly formatLeaseRequests = new Map<string, { resolve: (value: FormatLeaseResponse) => void; reject: (error: Error) => void; timer: number }>();
  private readonly formatLeaseListeners = new Set<(state: FormatLeaseState | null) => void>();
  private readonly formatLeaseStatesByPath = new Map<string, { state: FormatLeaseState; deadline: number }>();
  private readonly formatLeaseExpiryTimers = new Map<string, number>();
  // sessionStorage can be copied when a browser duplicates a tab.
  private readonly draftTabId = clientUuid();
  private readonly recoveredDraftMarkers = new Map<string, string>();
  private draftCleanup: Promise<boolean> | null = null;
  private resetToEpoch: string | null = null;
  private readonly draftResetFailureListeners = new Set<(failed: boolean) => void>();
  private draftGeneration = 0;
  private draftUpdatedAt = 0;
  private draftMarkerPresent = false;
  private draftSessionRefreshedAt = 0;
  private readonly draftHeartbeatTimer: number;
  private readonly markDraftTabInactive: (event: PageTransitionEvent) => void;
  private readonly markDraftTabActive: () => void;
  /**
   * CodeMirror remounts when the active file changes (for example when tabs
   * are enabled). Keep one undo manager per shared text instead of creating a
   * new manager for every editor mount. Apart from preserving undo history,
   * this prevents abandoned managers from retaining Yjs observers and stack
   * items for the lifetime of the project page.
   */
  private readonly undoManagers = new Map<string, Y.UndoManager>();
  private undoRevision = "";
  private liveCompileStates: SharedCompileStates = {};
  private readonly metaObserver: (event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => void;
  private readonly localDraftTransactionObserver: (transaction: Y.Transaction) => void;

  constructor(readonly projectId: string, private readonly user: User) {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    // Capture abandoned markers before opening the shared IndexedDB. Once it
    // hydrates, a flush can acknowledge those drafts too, but never an active
    // tab's draft or a draft that has changed since this snapshot.
    const now = Date.now();
    for (const { key, marker, raw } of this.readWritableDraftMarkers()) {
      if (!draftMarkerActive(marker.activeAt, now)) this.recoveredDraftMarkers.set(key, raw);
    }
    this.markDraftTabInactive = (event) => {
      this.setOwnDraftActivity(false);
      if (!event.persisted) removeStorage(this.ownDraftSessionKey());
    };
    this.markDraftTabActive = () => {
      this.refreshDraftSession();
      this.resumeOwnDraftActivity();
    };
    this.refreshDraftSession();
    this.draftHeartbeatTimer = window.setInterval(() => {
      this.refreshDraftSession();
      if (this.draftMarkerPresent && !this.draftCleanup) {
        if (this.readOwnWritableDraftMarker()) this.writeOwnWritableDraftMarker(true);
        else this.draftMarkerPresent = false;
      }
    }, WRITABLE_DRAFT_HEARTBEAT_MS);
    window.addEventListener("pagehide", this.markDraftTabInactive);
    window.addEventListener("pageshow", this.markDraftTabActive);
    this.draftPersistence = this.openDraftPersistence();
    this.localDraftTransactionObserver = (transaction) => {
      if (!transaction.local) return;
      // CodeMirror's yCollab binding writes directly to Y.Text. Keep the
      // protection marker at this layer so ordinary typing, undo/redo, and
      // programmatic edits all follow the same permission-downgrade path.
      for (const [name, sharedType] of this.doc.share) {
        if (!name.startsWith("source:")) continue;
        if (transaction.changed.has(sharedType) || transaction.changedParentTypes.has(sharedType)) {
          this.markWritableDraft();
          return;
        }
      }
    };
    this.doc.on("afterTransaction", this.localDraftTransactionObserver);
    this.provider = new WebsocketProvider(
      `${protocol}//${window.location.host}${appPath("/api/collaboration")}`,
      projectId,
      this.doc,
      // Open only after project access metadata has loaded. PDF and compiler
      // metadata load independently and must not delay collaborative editing.
      { connect: false, disableBc: true, maxBackoffTime: 2500 }
    );
    this.awareness = this.provider.awareness;
    const meta = this.doc.getMap("texlite:meta");
    this.metaObserver = (event, transaction) => {
      if (this.directMetadata || transaction.origin !== this.provider) return;
      const change = event.changes.keys.get("compileStates");
      // On legacy servers a higher-ID tombstone can delete a cached value.
      // Only a deletion of a previously observed live value clears live state.
      if (!change || (change.action === "delete" && change.oldValue !== this.providerCompileValue)) return;
      this.providerCompileValue = meta.get("compileStates");
      this.liveCompileStates = sharedCompileStates(this.providerCompileValue);
      this.notifyCompileStateListeners();
    };
    meta.observe(this.metaObserver);
    this.provider.messageHandlers[MESSAGE_FLUSH] = (_encoder, decoder) => {
      const requestId = decoding.readVarString(decoder);
      const pending = this.flushRequests.get(requestId);
      if (!pending) return;
      const ok = decoding.readVarUint(decoder) === 1;
      const revision = decoding.readVarUint(decoder);
      const persistedAt = decoding.readVarString(decoder);
      const failedCount = decoding.readVarUint(decoder);
      const failedPaths: string[] = [];
      for (let i = 0; i < failedCount; i++) {
        failedPaths.push(decoding.readVarString(decoder));
      }
      window.clearTimeout(pending.timer);
      this.flushRequests.delete(requestId);
      if (!ok) {
        const error = Object.assign(
          new Error(failedPaths.length ? `保存失败：${failedPaths.join(", ")}` : "源码保存到服务器磁盘失败"),
          { failedPaths }
        );
        pending.reject(error);
      } else {
        this.clearOwnWritableDraftMarker(pending.draftGeneration);
        for (const [key, raw] of pending.recoveredMarkers) {
          if (readStorage(key) === raw) removeStorage(key);
          this.recoveredDraftMarkers.delete(key);
        }
        pending.resolve({ revision, persistedAt, ok: true, failedPaths: [] });
      }
    };
    this.provider.messageHandlers[MESSAGE_PROTOCOL] = (_encoder, decoder) => {
      const epoch = decoding.readVarString(decoder);
      const epochKey = this.epochStorageKey();
      const storedEpoch = readStorage(epochKey);
      const incomingProtocolVersion = /^([0-9]+):/.exec(epoch)?.[1] ?? null;
      const storedProtocolVersion = storedEpoch ? /^([0-9]+):/.exec(storedEpoch)?.[1] ?? null : null;
      // After the user explicitly refreshes into a compatible new bundle, the
      // only mismatch is its old protocol epoch in localStorage. Accept the
      // server's new epoch in place and keep the IndexedDB draft: treating it
      // as a source-tree replacement here would erase exactly the draft the
      // update banner was intended to protect.
      const acceptsRetainedProtocolUpgrade = !this.epoch
        && incomingProtocolVersion === String(COLLABORATION_PROTOCOL_VERSION)
        && storedProtocolVersion !== null
        && storedProtocolVersion !== incomingProtocolVersion;
      if (((this.epoch && this.epoch !== epoch) || (storedEpoch && storedEpoch !== epoch))
        && !acceptsRetainedProtocolUpgrade) {
        this.provider.disconnect();
        this.rejectFlushes(new Error("Collaboration state changed"));
        // A protocol migration is not a source-tree replacement. Preserve an
        // offline IndexedDB draft so a server upgrade cannot discard edits
        // that had not reached the server yet. Epoch changes generated by
        // checkout/history/maintenance retain the old behavior: the server
        // tree is authoritative and the local draft is cleared.
        // An older browser cannot safely continue a changed wire protocol,
        // but immediately reloading it can interrupt a writer in the middle
        // of a sentence. Keep its IndexedDB draft intact and let the
        // workspace present an explicit, non-dismissible refresh action.
        // Compare against this bundle's protocol version rather than the
        // cached epoch: after the user refreshes into the new bundle, a stale
        // stored epoch must not trigger the same upgrade notice forever.
        const protocolMigration = epoch.endsWith(":reload")
          || (incomingProtocolVersion !== null
            && incomingProtocolVersion !== String(COLLABORATION_PROTOCOL_VERSION));
        if (protocolMigration) {
          for (const listener of this.protocolUpgradeListeners) listener();
        } else {
          this.resetToEpoch = epoch;
          this.resetDraftForEpoch();
        }
        return;
      }
      this.epoch = epoch;
      writeStorage(epochKey, epoch);
      const socket = this.provider.ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      const acknowledgement = encoding.createEncoder();
      encoding.writeVarUint(acknowledgement, MESSAGE_PROTOCOL);
      encoding.writeVarString(acknowledgement, epoch);
      encoding.writeVarUint(acknowledgement, COLLABORATION_PROTOCOL_VERSION);
      encoding.writeVarUint(acknowledgement, 1); // Supports agent review invalidations.
      encoding.writeVarUint(acknowledgement, 1); // Supports direct server metadata.
      encoding.writeVarString(acknowledgement, this.undoRevision);
      socket.send(encoding.toUint8Array(acknowledgement));
      const sync = encoding.createEncoder();
      encoding.writeVarUint(sync, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(sync, this.doc);
      socket.send(encoding.toUint8Array(sync));
      const awareness = encoding.createEncoder();
      encoding.writeVarUint(awareness, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(awareness, encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
      socket.send(encoding.toUint8Array(awareness));
    };
    this.provider.messageHandlers[MESSAGE_PERMISSION] = (_encoder, decoder) => {
      const userId = decoding.readVarString(decoder);
      const permission = decoding.readVarString(decoder);
      if (userId !== this.user.id) return;
      if (permission === "revoked") {
        const previous = this.permission;
        this.accessRevoked = true;
        this.authority = "read";
        this.rejectFlushes(new Error("Project access revoked"));
        this.setPermission("read");
        this.provider.disconnect();
        for (const listener of this.permissionListeners) listener("revoked", previous);
        return;
      }
      if (permission !== "read" && permission !== "edit" && permission !== "owner") return;
      const previous = this.permission;
      this.accessRevoked = false;
      this.authority = permission;
      this.setPermission(permission);
      if (previous !== permission) {
        if (permission === "read") this.rejectFlushes(new Error("Project permission changed to read-only"));
        // Do not destroy an offline draft as a side effect of a permission
        // change. The workspace presents an explicit choice: keep the draft
        // visible in this tab (read-only), or discard it and reload the
        // authoritative server tree. This is important when a collaborator
        // is downgraded while disconnected or while a local edit is pending.
        for (const listener of this.permissionListeners) listener(permission, previous);
      }
    };
    this.provider.messageHandlers[MESSAGE_MAINTENANCE] = (_encoder, decoder) => {
      // The server closes the socket immediately after this notice. Consuming
      // the message avoids y-websocket treating the custom protocol as an
      // unknown packet while the page transitions to a fresh epoch.
      decoding.readVarString(decoder);
    };
    this.provider.messageHandlers[CollaborationMessageType.Metadata] = (_encoder, decoder) => {
      let payload: unknown;
      try { payload = JSON.parse(decoding.readVarString(decoder)); } catch { return; }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      const patch = new Map<string, unknown>(Object.entries(payload));
      // Process every invalidation before React can batch multiple filesEvent
      // changes into a single render. A handshake includes missed paths even
      // when the last event was an unrelated update or a same-name recreation.
      const revision = patch.get("undoRevision");
      if (typeof revision === "string") {
        const paths = patch.get("retiredPaths");
        if (paths === null) this.destroyUndoManagers();
        else if (Array.isArray(paths)) {
          for (const path of paths) if (typeof path === "string") this.releaseUndoManagers(path);
        }
        this.undoRevision = revision;
      } else {
        const event = patch.get("filesEvent") as Partial<FilesEvent> | undefined;
        const path = event?.kind === "delete" ? event.path : event?.kind === "move" ? event.source : null;
        if (path && typeof path === "string" && typeof event?.revision === "string" && event.revision !== this.undoRevision) {
          this.releaseUndoManagers(path);
          this.undoRevision = event.revision;
        }
      }
      this.directMetadata = true;
      if (patch.has("compileStates")) {
        this.liveCompileStates = sharedCompileStates(patch.get("compileStates"));
        this.notifyCompileStateListeners();
      }
      for (const listener of this.metadataListeners) listener(patch);
    };
    this.provider.messageHandlers[MESSAGE_COMPILE_STATES] = (_encoder, decoder) => {
      let states: SharedCompileStates = {};
      try {
        states = sharedCompileStates(JSON.parse(decoding.readVarString(decoder)));
      } catch {
        // A malformed optional metadata packet must never prevent source
        // editing; treating it as an empty snapshot is the safe fallback.
      }
      this.liveCompileStates = states;
      this.notifyCompileStateListeners();
    };
    this.provider.messageHandlers[MESSAGE_AGENT_REVIEW] = () => {
      for (const listener of this.agentReviewListeners) listener();
    };
    this.provider.messageHandlers[MESSAGE_FORMAT_LEASE] = (_encoder, decoder) => {
      const status = decoding.readVarString(decoder);
      const requestId = decoding.readVarString(decoder);
      const filePath = decoding.readVarString(decoder);
      const token = decoding.readVarString(decoder);
      const expiresAtText = decoding.readVarString(decoder);
      const reason = decoding.readVarString(decoder);
      if (status === "state") {
        const holderUserId = decoding.hasContent(decoder) ? decoding.readVarString(decoder) : "";
        const holderName = decoding.hasContent(decoder) ? decoding.readVarString(decoder) : "";
        const expiresAt = Number(expiresAtText);
        // The optional trailing field is ignored by older clients. Fall back
        // to the absolute server time only when connected to an older server.
        const remainingMs = decoding.hasContent(decoder) ? decoding.readVarUint(decoder) : expiresAt - Date.now();
        if (!holderUserId || !Number.isFinite(remainingMs) || remainingMs <= 0) {
          this.removeFormatLeaseState(filePath);
          this.notifyFormatLeaseListeners(null);
        } else {
          const state = { path: filePath, holderUserId, holderName, expiresAt };
          const lease = { state, deadline: performance.now() + remainingMs };
          this.formatLeaseStatesByPath.set(filePath, lease);
          const previousTimer = this.formatLeaseExpiryTimers.get(filePath);
          if (previousTimer !== undefined) window.clearTimeout(previousTimer);
          const timer = window.setTimeout(() => {
            if (this.formatLeaseStatesByPath.get(filePath) !== lease) return;
            this.removeFormatLeaseState(filePath);
            this.notifyFormatLeaseListeners(null);
          }, remainingMs);
          this.formatLeaseExpiryTimers.set(filePath, timer);
          this.notifyFormatLeaseListeners(state);
        }
        return;
      }
      const pending = this.formatLeaseRequests.get(requestId);
      if (!pending) return;
      window.clearTimeout(pending.timer);
      this.formatLeaseRequests.delete(requestId);
      if (status === "denied") pending.reject(new Error(reason || "Format lease request was denied"));
      else pending.resolve({ status, filePath, token, expiresAt: Number(expiresAtText) });
    };
    const clearDisconnectedAuthority = () => {
      if (!this.accessRevoked) this.authority = null;
    };
    this.provider.on("status", ({ status }) => {
      if (status === "disconnected") {
        clearDisconnectedAuthority();
        this.directMetadata = false;
        this.providerCompileValue = undefined;
        this.liveCompileStates = {};
        this.notifyCompileStateListeners();
        this.rejectFlushes(new Error("Collaboration connection closed"));
        this.rejectFormatLeaseRequests(new Error("Collaboration connection closed"));
        this.clearFormatLeaseStates();
      }
    });
    this.provider.on("connection-close", clearDisconnectedAuthority);
    this.provider.on("connection-error", clearDisconnectedAuthority);
    this.updateLocalAwareness();
  }

  connect(): void {
    if (this.destroyed || this.draftCleanup || this.resetToEpoch) return;
    this.provider.connect();
    this.updateLocalAwareness();
  }

  getText(filePath: string): Y.Text {
    return this.doc.getText(`source:${filePath}`);
  }

  getUndoManager(filePath: string): Y.UndoManager {
    const existing = this.undoManagers.get(filePath);
    if (existing) return existing;
    const manager = createFileUndoManager(this.getText(filePath));
    this.undoManagers.set(filePath, manager);
    return manager;
  }

  releaseUndoManagers(rootPath: string): void {
    const normalized = rootPath.replace(/^\/+|\/+$/g, "");
    if (!normalized) return;
    for (const [filePath, manager] of this.undoManagers) {
      if (filePath === normalized || filePath.startsWith(`${normalized}/`)) {
        disposeFileUndoManager(manager);
        this.undoManagers.delete(filePath);
      }
    }
  }

  applyTextEdits(filePath: string, edits: ReadonlyArray<{ from: number; to: number; replacement: string }>): void {
    if (this.permission === "read") throw new Error("Read-only collaborators cannot edit source files");
    const text = this.getText(filePath);
    let checkedTo = 0;
    let cursor = 0;
    let group: { from: number; to: number; inserts: string[] } | undefined;
    let groups = 0;
    let insertGroups = 0;
    const delta: Array<{ retain: number } | { delete: number } | { insert: string }> = [];
    const flushGroup = () => {
      if (!group) return;
      groups++;
      if (group.from > cursor) delta.push({ retain: group.from - cursor });
      if (group.to > group.from) delta.push({ delete: group.to - group.from });
      if (group.inserts.length) {
        insertGroups++;
        delta.push({ insert: group.inserts.join("") });
      }
      cursor = group.to;
    };
    for (const edit of edits) {
      if (!Number.isInteger(edit.from) || !Number.isInteger(edit.to) || edit.from < checkedTo
        || edit.to < edit.from || edit.to > text.length) throw new RangeError("Invalid collaborative text edits");
      checkedTo = edit.to;
      const replacement = edit.replacement.replace(/\r\n?/g, "\n");
      if (edit.to === edit.from && !replacement) continue;
      // Only merge touching edits. Even a retained space can carry a CRDT
      // anchor; never turn gaps into deletes to reduce the operation count.
      if (!group || edit.from !== group.to) {
        flushGroup();
        group = { from: edit.from, to: edit.to, inserts: [] };
      } else group.to = edit.to;
      if (replacement) group.inserts.push(replacement);
    }
    flushGroup();
    if (!delta.length) return;
    if (groups > MAX_ATOMIC_TEXT_EDIT_GROUPS) throw new CollaborativeEditBudgetError();
    // Splitting locally authored text can also shift every insert already
    // appended by this delta, even if the original text was a single item.
    // Splits in other clients' stores never shift those new local inserts.
    for (const [client, structs] of this.doc.store.clients) {
      const tail = structs.length + (client === this.doc.clientID ? insertGroups : 0);
      if (groups * tail > MAX_ESTIMATED_STRUCT_SHIFTS) throw new CollaborativeEditBudgetError();
    }
    // applyDelta walks the Y.Text once, retains unchanged anchor items,
    // and runs with the same local origin as a direct doc transaction.
    const undo = this.undoManagers.get(filePath);
    undo?.stopCapturing();
    text.applyDelta(delta);
    undo?.stopCapturing();
  }

  get meta(): Y.Map<unknown> {
    return this.doc.getMap("texlite:meta");
  }

  /** Return server-validated compile states from the live connection. */
  compileStates(): SharedCompileStates {
    return this.liveCompileStates;
  }

  get hasDirectMetadata(): boolean { return this.directMetadata; }

  onMetadata(listener: (patch: ReadonlyMap<string, unknown>) => void): () => void {
    this.metadataListeners.add(listener);
    return () => this.metadataListeners.delete(listener);
  }

  onCompileStates(listener: () => void): () => void {
    this.compileStateListeners.add(listener);
    return () => this.compileStateListeners.delete(listener);
  }

  onAgentReview(listener: () => void): () => void {
    this.agentReviewListeners.add(listener);
    return () => this.agentReviewListeners.delete(listener);
  }

  get synced(): boolean {
    return this.provider.synced;
  }

  get connected(): boolean {
    return this.provider.wsconnected;
  }

  get currentPermission(): Project["permission"] {
    return this.permission;
  }

  /** Once received, socket permissions take precedence over HTTP snapshots. */
  get serverPermission(): Project["permission"] | null {
    return this.authority;
  }

  onDraftReady(listener: () => void): () => void {
    this.draftListeners.add(listener);
    if (this.localDraftReady) listener();
    return () => this.draftListeners.delete(listener);
  }

  onPermissionChanged(listener: (
    permission: Project["permission"] | "revoked",
    previous: Project["permission"]
  ) => void): () => void {
    this.permissionListeners.add(listener);
    return () => this.permissionListeners.delete(listener);
  }

  /**
   * The server rejected this bundle's collaboration protocol. The listener
   * keeps the page usable enough for the writer to choose when to reload;
   * IndexedDB retains any local Yjs draft until that explicit refresh.
   */
  onProtocolUpgrade(listener: () => void): () => void {
    this.protocolUpgradeListeners.add(listener);
    return () => this.protocolUpgradeListeners.delete(listener);
  }

  onDraftResetFailure(listener: (failed: boolean) => void): () => void {
    this.draftResetFailureListeners.add(listener);
    return () => this.draftResetFailureListeners.delete(listener);
  }

  private openDraftPersistence(): IndexeddbPersistence {
    const persistence = new IndexeddbPersistence(scopedStorageKey(`texlite:${this.user.id}:${this.projectId}`), this.doc);
    persistence.on("synced", () => {
      this.localDraftReady = true;
      for (const listener of this.draftListeners) listener();
    });
    return persistence;
  }

  private resetDraftForEpoch(): void {
    const epoch = this.resetToEpoch;
    if (!epoch || this.draftCleanup || this.destroyed) return;
    for (const listener of this.draftResetFailureListeners) listener(false);
    void this.deleteLocalDraft(epoch).then((discarded) => {
      if (!discarded) return;
      writeStorage(this.epochStorageKey(), epoch);
      if (!this.destroyed) window.location.reload();
    }, () => {
      for (const listener of this.draftResetFailureListeners) listener(true);
    });
  }

  private deleteLocalDraft(epoch?: string): Promise<boolean> {
    if (this.draftCleanup) return this.draftCleanup;
    let detached: Promise<void> | undefined;
    let resumeConnection = false;
    let success = false;
    let markers: Array<{ key: string; raw: string }> = [];
    const prepare = () => {
      if (this.destroyed) return false;
      if (!epoch && (this.hasOtherWritableDraft || this.hasOtherDraftSession())) return false;
      markers = this.readWritableDraftMarkers();
      resumeConnection = !epoch && this.provider.shouldConnect;
      this.provider.disconnect();
      // Closing the connection lets the ongoing transaction finish but
      // prevents this document from writing the discarded content back.
      detached = this.persistence.destroy();
      return true;
    };
    const clear = async () => {
      if (!epoch) return clearCollaborationDraftCache(this.persistence, prepare);
      // A server epoch change invalidates every old copy, unlike a manual
      // discard. Deleting the database closes peers' old cache connections.
      if (!prepare()) return false;
      await detached;
      if (readStorage(this.epochStorageKey()) === epoch) {
        markers = [];
        return true;
      }
      await clearDocument(this.persistence.name);
      return true;
    };
    const cleanup = clear().then(async (cleared) => {
      if (!cleared) return false;
      await detached;
      this.clearWritableDraftMarkers(markers);
      this.localDraftReady = false;
      success = true;
      return true;
    }).catch(async (error: unknown) => {
      if (detached && !this.destroyed) {
        await detached.catch(() => {});
        if (!this.destroyed) this.draftPersistence = this.openDraftPersistence();
      }
      throw error;
    }).finally(() => {
      this.draftCleanup = null;
      if (resumeConnection && !success) this.connect();
    });
    this.draftCleanup = cleanup;
    return cleanup;
  }

  /** Explicitly discard the local IndexedDB draft after a permission change. */
  async discardLocalDraft(): Promise<boolean> {
    // IndexedDB is shared by every tab for this user/project. Never let one
    // tab erase a draft that another live browser tab still owns.
    if (this.hasOtherWritableDraft || this.hasOtherDraftSession()) return false;
    const epoch = this.resetToEpoch ?? undefined;
    const discarded = await this.deleteLocalDraft(epoch);
    if (discarded && epoch) writeStorage(this.epochStorageKey(), epoch);
    return discarded;
  }

  /** Only drafts loaded before sending a flush can be acknowledged by it. */
  get hasRecoveredWritableDraft(): boolean {
    if (!this.localDraftReady) return false;
    for (const [key, raw] of this.recoveredDraftMarkers) {
      if (readStorage(key) === raw) return true;
    }
    return false;
  }

  /** Whether IndexedDB contains a draft that this tab may recover or discard. */
  get hasWritableDraft(): boolean {
    const markers = this.readWritableDraftMarkers();
    return writableDraftAvailability(
      markers.map(({ tabId, marker }) => ({ tabId, activeAt: marker.activeAt })),
      this.draftTabId,
      Date.now()
    ).recoverable;
  }

  /** Whether another browser tab has a pending draft in the shared IndexedDB. */
  get hasOtherWritableDraft(): boolean {
    const markers = this.readWritableDraftMarkers();
    return writableDraftAvailability(
      markers.map(({ tabId, marker }) => ({ tabId, activeAt: marker.activeAt })),
      this.draftTabId,
      Date.now()
    ).otherActive;
  }

  setPermission(permission: Project["permission"], notify = false): void {
    const previous = this.permission;
    this.permission = permission;
    if (permission === "read") {
      if (previous !== "read") this.rejectFlushes(new Error("Project permission changed to read-only"));
      this.destroyUndoManagers();
      this.clearFormatLeaseStates();
    }
    this.updateLocalAwareness();
    if (notify && previous !== permission) for (const listener of this.permissionListeners) listener(permission, previous);
  }

  setActiveFile(filePath: string): void {
    if (this.activeFile === filePath) return;
    this.activeFile = filePath;
    this.awareness.setLocalStateField("cursor", null);
    this.updateLocalAwareness();
  }

  sessions(): ActiveSession[] {
    const sessions: ActiveSession[] = [];
    this.awareness.getStates().forEach((state, clientId) => {
      const remoteUser = state?.user;
      if (!remoteUser || typeof remoteUser.id !== "string" || typeof remoteUser.name !== "string") return;
      sessions.push({
        clientId,
        userId: remoteUser.id,
        username: typeof remoteUser.username === "string" ? remoteUser.username : remoteUser.name,
        name: remoteUser.name,
        avatarStyle: isAvatarStyle(remoteUser.avatarStyle) ? remoteUser.avatarStyle : null,
        color: typeof remoteUser.color === "string" ? remoteUser.color : "#1677c8",
        colorLight: typeof remoteUser.colorLight === "string" ? remoteUser.colorLight : "#1677c833",
        permission: remoteUser.permission === "owner" || remoteUser.permission === "edit" ? remoteUser.permission : "read",
        filePath: typeof state.filePath === "string" ? state.filePath : "",
        editing: Boolean(state.cursor),
        local: clientId === this.doc.clientID
      });
    });
    return sessions.sort((left, right) => Number(right.local) - Number(left.local) || left.name.localeCompare(right.name));
  }

  flush(): Promise<CollaborationSaveReceipt> {
    const socket = this.provider.ws;
    if (!this.provider.synced || !socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Collaboration connection is unavailable"));
    }
    const requestId = clientUuid();
    const draftGeneration = this.draftGeneration;
    const recoveredMarkers = this.localDraftReady ? new Map(this.recoveredDraftMarkers) : new Map<string, string>();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FLUSH);
    encoding.writeVarString(encoder, requestId);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.flushRequests.delete(requestId);
        reject(new Error("Collaboration save timed out"));
      }, 5000);
      this.flushRequests.set(requestId, { resolve, reject, timer, draftGeneration, recoveredMarkers });
      socket.send(encoding.toUint8Array(encoder));
    });
  }

  onFormatLeaseState(listener: (state: FormatLeaseState | null) => void): () => void {
    this.formatLeaseListeners.add(listener);
    for (const state of this.formatLeaseStates()) listener(state);
    return () => this.formatLeaseListeners.delete(listener);
  }

  formatLeaseStates(): FormatLeaseState[] {
    const now = performance.now();
    for (const [filePath, lease] of this.formatLeaseStatesByPath) {
      if (lease.deadline <= now) this.removeFormatLeaseState(filePath);
    }
    return [...this.formatLeaseStatesByPath.values()].map(({ state }) => state);
  }

  async acquireFormatLease(filePath: string): Promise<FormatLease> {
    if (this.permission === "read") throw new Error("Formatting requires write permission");
    const grant = await this.requestFormatLease("acquire", filePath);
    if (grant.status !== "grant" || !grant.token || !Number.isFinite(grant.expiresAt)) {
      throw new Error("Format lease was not granted");
    }
    let token = grant.token;
    let expiresAt = grant.expiresAt;
    let released = false;
    const renew = async (): Promise<void> => {
      if (released) throw new Error("Format lease has already been released");
      const renewed = await this.requestFormatLease("renew", filePath, token);
      if (renewed.status !== "renewed" || !Number.isFinite(renewed.expiresAt)) throw new Error("Format lease renewal failed");
      token = renewed.token || token;
      expiresAt = renewed.expiresAt;
    };
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      const socket = this.provider.ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      try { await this.requestFormatLease("release", filePath, token); }
      catch { /* Disconnect/expiry already releases the in-memory lease. */ }
    };
    return {
      path: filePath,
      get token() { return token; },
      get expiresAt() { return expiresAt; },
      confirm: renew,
      renew,
      release
    };
  }

  /** Retry a failed websocket handshake without discarding the local Yjs doc. */
  reconnect(): void {
    if (this.destroyed) return;
    if (this.resetToEpoch) {
      this.resetDraftForEpoch();
      return;
    }
    if (this.draftCleanup) return;
    this.accessRevoked = false;
    this.authority = null;
    this.rejectFlushes(new Error("Collaboration connection reset"));
    this.provider.disconnect();
    this.provider.connect();
    this.updateLocalAwareness();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.setOwnDraftActivity(false);
    window.clearInterval(this.draftHeartbeatTimer);
    removeStorage(this.ownDraftSessionKey());
    window.removeEventListener("pagehide", this.markDraftTabInactive);
    window.removeEventListener("pageshow", this.markDraftTabActive);
    this.rejectFlushes(new Error("Collaboration connection closed"));
    this.provider.destroy();
    this.persistence.destroy();
    this.draftListeners.clear();
    this.draftResetFailureListeners.clear();
    this.protocolUpgradeListeners.clear();
    this.metadataListeners.clear();
    this.compileStateListeners.clear();
    this.agentReviewListeners.clear();
    this.rejectFormatLeaseRequests(new Error("Collaboration connection closed"));
    this.clearFormatLeaseStates();
    this.formatLeaseListeners.clear();
    this.meta.unobserve(this.metaObserver);
    this.doc.off("afterTransaction", this.localDraftTransactionObserver);
    this.destroyUndoManagers();
    this.doc.destroy();
  }

  private destroyUndoManagers(): void {
    for (const manager of this.undoManagers.values()) disposeFileUndoManager(manager);
    this.undoManagers.clear();
  }

  private notifyCompileStateListeners(): void {
    for (const listener of this.compileStateListeners) listener();
  }

  private rejectFlushes(error: Error): void {
    for (const pending of this.flushRequests.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.flushRequests.clear();
  }

  private requestFormatLease(
    operation: "acquire" | "renew" | "release" | "cancel",
    filePath: string,
    token = ""
  ): Promise<FormatLeaseResponse> {
    const socket = this.provider.ws;
    if (!this.provider.synced || !socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Collaboration connection is unavailable"));
    }
    const requestId = clientUuid();
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FORMAT_LEASE);
    encoding.writeVarString(encoder, operation);
    encoding.writeVarString(encoder, requestId);
    encoding.writeVarString(encoder, filePath);
    encoding.writeVarString(encoder, token);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.formatLeaseRequests.delete(requestId);
        if (operation === "acquire") {
          const cancelSocket = this.provider.ws;
          if (cancelSocket?.readyState === WebSocket.OPEN) {
            const cancel = encoding.createEncoder();
            encoding.writeVarUint(cancel, MESSAGE_FORMAT_LEASE);
            encoding.writeVarString(cancel, "cancel");
            encoding.writeVarString(cancel, requestId);
            encoding.writeVarString(cancel, filePath);
            encoding.writeVarString(cancel, "");
            cancelSocket.send(encoding.toUint8Array(cancel));
          }
        }
        reject(new Error("Format lease request timed out"));
      }, operation === "acquire" ? FORMAT_LEASE_REQUEST_TIMEOUT_MS : 5_000);
      this.formatLeaseRequests.set(requestId, { resolve, reject, timer });
      socket.send(encoding.toUint8Array(encoder));
    });
  }

  private rejectFormatLeaseRequests(error: Error): void {
    for (const pending of this.formatLeaseRequests.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.formatLeaseRequests.clear();
  }

  private clearFormatLeaseStates(): void {
    for (const timer of this.formatLeaseExpiryTimers.values()) window.clearTimeout(timer);
    this.formatLeaseExpiryTimers.clear();
    if (!this.formatLeaseStatesByPath.size) return;
    this.formatLeaseStatesByPath.clear();
    this.notifyFormatLeaseListeners(null);
  }

  private removeFormatLeaseState(filePath: string): void {
    const timer = this.formatLeaseExpiryTimers.get(filePath);
    if (timer !== undefined) window.clearTimeout(timer);
    this.formatLeaseExpiryTimers.delete(filePath);
    this.formatLeaseStatesByPath.delete(filePath);
  }

  private notifyFormatLeaseListeners(state: FormatLeaseState | null): void {
    for (const listener of this.formatLeaseListeners) listener(state);
  }

  private updateLocalAwareness(): void {
    const [color, colorLight] = COLORS[Math.abs(this.doc.clientID) % COLORS.length];
    // Another tab may have changed this account's avatar since we connected.
    // Retain the authoritative value delivered through awareness, including null.
    const currentUser = this.awareness.getLocalState()?.user;
    const avatarStyle = currentUser && Object.hasOwn(currentUser, "avatarStyle") ? currentUser.avatarStyle : this.user.avatarStyle;
    this.awareness.setLocalStateField("user", {
      id: this.user.id,
      username: this.user.username,
      name: this.user.displayName,
      avatarStyle: isAvatarStyle(avatarStyle) ? avatarStyle : null,
      color,
      colorLight,
      permission: this.permission,
      sessionId: String(this.doc.clientID)
    });
    this.awareness.setLocalStateField("filePath", this.activeFile);
  }

  private epochStorageKey(): string {
    return scopedStorageKey(`texlite:collaboration-epoch:${this.user.id}:${this.projectId}`);
  }

  private writableDraftStoragePrefix(): string {
    return `${scopedStorageKey(`texlite:collaboration-writable:${this.user.id}:${this.projectId}`)}:`;
  }

  private ownWritableDraftStorageKey(): string {
    return `${this.writableDraftStoragePrefix()}${this.draftTabId}`;
  }

  private draftSessionPrefix(): string {
    return `${scopedStorageKey(`texlite:collaboration-draft-session:${this.user.id}:${this.projectId}`)}:`;
  }

  private ownDraftSessionKey(): string {
    return `${this.draftSessionPrefix()}${this.draftTabId}`;
  }

  private refreshDraftSession(): void {
    const now = Date.now();
    if (writeStorage(this.ownDraftSessionKey(), String(now))) this.draftSessionRefreshedAt = now;
  }

  private hasOtherDraftSession(): boolean {
    const now = Date.now();
    const prefix = this.draftSessionPrefix();
    const ownKey = this.ownDraftSessionKey();
    if (!readStorage(ownKey)) throw new Error("Local draft ownership is unavailable");
    return storageKeys().some((key) => {
      if (key === ownKey || !key.startsWith(prefix)) return false;
      const lastSeen = Number(readStorage(key));
      if (lastSeen > 0 && now - lastSeen <= WRITABLE_DRAFT_ACTIVE_MAX_AGE_MS) return true;
      removeStorage(key);
      return false;
    });
  }

  private markWritableDraft(): void {
    this.draftGeneration += 1;
    this.draftUpdatedAt = Date.now();
    // A suspended tab may edit before its next heartbeat. Republish its
    // presence and draft immediately when it wakes, as for the first edit.
    if (!this.draftMarkerPresent || this.draftUpdatedAt - this.draftSessionRefreshedAt >= WRITABLE_DRAFT_HEARTBEAT_MS) {
      this.refreshDraftSession();
      this.writeOwnWritableDraftMarker(true);
    }
  }

  private clearWritableDraftMarkers(markers: ReadonlyArray<{ key: string; raw: string }>): void {
    for (const { key, raw } of markers) {
      if (readStorage(key) === raw) removeStorage(key);
    }
    this.draftMarkerPresent = false;
    this.recoveredDraftMarkers.clear();
    // Clean up the short-lived map format used by the initial implementation.
    removeStorage(this.writableDraftStoragePrefix().slice(0, -1));
  }

  private clearOwnWritableDraftMarker(flushedGeneration: number): void {
    const marker = this.readOwnWritableDraftMarker();
    if (!marker || !writableDraftCoveredByFlush(marker.generation, this.draftGeneration, flushedGeneration)) return;
    removeStorage(this.ownWritableDraftStorageKey());
    this.draftMarkerPresent = false;
  }

  private readOwnWritableDraftMarker(): WritableDraftMarker | null {
    return this.readWritableDraftMarker(this.ownWritableDraftStorageKey());
  }

  private readWritableDraftMarkers(): Array<{ key: string; tabId: string; marker: WritableDraftMarker; raw: string }> {
    const prefix = this.writableDraftStoragePrefix();
    const markers: Array<{ key: string; tabId: string; marker: WritableDraftMarker; raw: string }> = [];
    for (const key of storageKeys()) {
      if (!key.startsWith(prefix)) continue;
      const raw = readStorage(key);
      const marker = this.readWritableDraftMarker(key, raw);
      if (marker && raw !== null) markers.push({ key, tabId: key.slice(prefix.length), marker, raw });
    }
    return markers;
  }

  private readWritableDraftMarker(key: string, raw = readStorage(key)): WritableDraftMarker | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const candidate = parsed as Partial<WritableDraftMarker>;
      const now = Date.now();
      if (!Number.isInteger(candidate.generation) || (candidate.generation ?? 0) < 0
        || typeof candidate.updatedAt !== "number" || !Number.isFinite(candidate.updatedAt)
        || candidate.updatedAt <= 0 || now - candidate.updatedAt > WRITABLE_DRAFT_MARKER_MAX_AGE_MS) {
        removeStorage(key);
        return null;
      }
      const activeAt = typeof candidate.activeAt === "number" && Number.isFinite(candidate.activeAt)
        ? Math.max(0, candidate.activeAt)
        : 0;
      return { generation: candidate.generation!, updatedAt: candidate.updatedAt, activeAt };
    } catch {
      removeStorage(key);
      return null;
    }
  }

  private writeOwnWritableDraftMarker(active: boolean): void {
    if (!this.draftMarkerPresent && this.draftUpdatedAt <= 0) return;
    const marker: WritableDraftMarker = {
      generation: this.draftGeneration,
      updatedAt: this.draftUpdatedAt || Date.now(),
      activeAt: active ? Date.now() : 0
    };
    // A refused write only loses this marker; IndexedDB still retains the draft.
    writeStorage(this.ownWritableDraftStorageKey(), JSON.stringify(marker));
    this.draftMarkerPresent = true;
  }

  private setOwnDraftActivity(active: boolean): void {
    if (!this.draftMarkerPresent) return;
    if (!this.readOwnWritableDraftMarker()) {
      this.draftMarkerPresent = false;
      return;
    }
    this.writeOwnWritableDraftMarker(active);
  }

  private resumeOwnDraftActivity(): void {
    // Another tab may have explicitly discarded the shared IndexedDB draft
    // while this page was suspended in the back-forward cache. Do not revive
    // a marker that no longer exists when pageshow restores this instance.
    const marker = this.readOwnWritableDraftMarker();
    if (!marker) {
      this.draftMarkerPresent = false;
      return;
    }
    this.draftGeneration = Math.max(this.draftGeneration, marker.generation);
    this.draftUpdatedAt = marker.updatedAt;
    this.draftMarkerPresent = true;
    this.setOwnDraftActivity(true);
  }
}
