import fs from "node:fs";
import { diskText, editorText } from "./sourceLines.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { WebSocket, type RawData } from "ws";
import * as Y from "yjs";
import { makeDiff } from "@sanity/diff-match-patch";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  modifyAwarenessUpdate,
  removeAwarenessStates
} from "y-protocols/awareness";
import type { Config } from "./config.js";
import type { DatabaseConnection, UserRow } from "./db.js";
import { listProjectFilesAsync, outputRoot, resolveRecordedSourcePath, resolveSourcePath, safeRelativePath, sourceRoot, type FileEntry } from "./files.js";
import {
  collaborationProjectAccessFromStatement,
  canEdit,
  prepareCollaborationProjectAccessStatement,
  type CollaborationProjectAccess
} from "./projects.js";
import { reanchorFileComments, type SourceCommentEdit } from "./anchors.js";
import { discardPendingSuggestionApplications, finishSuggestionApplications, hasPendingSuggestionApplication, prepareSuggestionApplication, recoverSuggestionApplications } from "./commentSuggestions.js";
import { HttpError, httpError, SourceFlushError } from "./http.js";
import { createEditHistorySpan, hashText, type EditHistorySegmentInput, type EditHistorySpan, type EditHistoryStep } from "./editHistory.js";
import { isEditableTextFile, isTextContent, MAX_TEXT_EDITOR_BYTES } from "../shared/fileTypes.js";
import { isDrawioFile } from "../shared/drawio.js";
import {
  COLLABORATION_PROTOCOL_VERSION,
  CollaborationMessageType,
  isCollaborationCleanMode,
  isCollaborationCompileStatus,
  type CollaborationSaveReceipt,
  type PersistedSourceSize,
  type SharedCompileState,
  type SharedCompileStates
} from "../shared/collaborationProtocol.js";

export { COLLABORATION_PROTOCOL_VERSION } from "../shared/collaborationProtocol.js";
export type { CollaborationSaveReceipt, SharedCompileState, SharedCompileStates } from "../shared/collaborationProtocol.js";

const {
  Sync: MESSAGE_SYNC,
  Awareness: MESSAGE_AWARENESS,
  QueryAwareness: MESSAGE_QUERY_AWARENESS,
  Flush: MESSAGE_FLUSH,
  Protocol: MESSAGE_PROTOCOL,
  Maintenance: MESSAGE_MAINTENANCE,
  Permission: MESSAGE_PERMISSION,
  CompileStates: MESSAGE_COMPILE_STATES,
  FormatLease: MESSAGE_FORMAT_LEASE,
  AgentReview: MESSAGE_AGENT_REVIEW
} = CollaborationMessageType;
/**
 * Increment this when a wire-level collaboration change cannot be decoded by
 * an older browser. The epoch marker is rotated at the same time, which makes
 * already-open older pages discard their local draft and reload safely.
 */
const VERSIONED_EPOCH_PREFIX = `${COLLABORATION_PROTOCOL_VERSION}:`;
const SOURCE_PREFIX = "source:";
const MAX_PROJECT_SESSIONS = 10;
const MAX_COLLABORATIVE_FILE_BYTES = MAX_TEXT_EDITOR_BYTES;
const DISK_ORIGIN = Symbol("disk");
const HTTP_ORIGIN = Symbol("http");
const META_ORIGIN = Symbol("meta");
const SAVE_DELAY_MS = 750;
const SAVE_MAX_WAIT_MS = 5_000;
const STATE_SAVE_DELAY_MS = 750;
const STATE_SAVE_MAX_WAIT_MS = 5_000;
const SAVE_RETRY_BASE_MS = 2_000;
const SAVE_RETRY_MAX_MS = 16_000;
const ROOM_IDLE_MS = 30_000;
const FORMAT_LEASE_TTL_MS = 45_000;
const MAX_FORMAT_LEASE_WAITERS = MAX_PROJECT_SESSIONS * 2;
// A normal typing burst produces a few small Yjs updates. Keep adjacent
// updates from the same user together without ever merging across another
// collaborator's edit, so the resulting record remains attributable.
const EDIT_SEGMENT_IDLE_MS = 30_000;
const MAX_EDIT_SPANS_PER_STEP = 96;
const MAX_UNDO_HISTORY_PROJECTS = 256;
const MAX_RETIRED_PATHS = 128;
// Completion notifications are useful only to browsers that were already
// present when the operation finished. The database and retained manifests
// are the authority for a later workspace open.
const COMPLETED_COMPILE_STATE_TTL_MS = 60_000;
const EPHEMERAL_META_KEYS = [
  "compileStates",
  "filesEvent",
  "sourceFileSizes",
  "commentsRevision",
  "dictionaryRevision",
  "chktexSettingsRevision",
  "historyWarning"
] as const;
const COLORS = [
  ["#1677c8", "#1677c833"], ["#d65745", "#d6574533"], ["#16866a", "#16866a33"],
  ["#9a58b5", "#9a58b533"], ["#d27b18", "#d27b1833"], ["#3f7d20", "#3f7d2033"],
  ["#be3e7b", "#be3e7b33"], ["#4964c6", "#4964c633"], ["#8a6a14", "#8a6a1433"],
  ["#087f8c", "#087f8c33"]
] as const;

interface Connection {
  socket: WebSocket;
  user: UserRow;
  session: { id: string; expiresAt: number };
  sessionTimer: NodeJS.Timeout | null;
  awarenessClientId: number | null;
  protocolVerified: boolean;
  wantsAgentReview: boolean;
  wantsMetadata: boolean;
  protocolTimer: NodeJS.Timeout | null;
}

interface FormatLease {
  path: string;
  token: string;
  requestId: string;
  connection: Connection;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

interface FormatLeaseWaiter {
  path: string;
  requestId: string;
  connection: Connection;
}

interface ActiveClientSync {
  connection: Connection;
  metaTouched: boolean;
  nonMetaTouched: boolean;
  allUpdates: Uint8Array[];
  serverCorrections: Uint8Array[];
}

interface PreparedDirtyFile {
  next: string;
  previous: string;
  previousLogical: string;
  output: string;
  size: number;
}

interface Room {
  projectId: string;
  doc: Y.Doc;
  awareness: Awareness;
  meta: Y.Map<unknown>;
  connections: Set<Connection>;
  awarenessOwners: Map<number, Connection>;
  allowedPaths: Set<string>;
  persistedContent: Map<string, string>;
  /** Raw line-ending template from an external write (e.g. agent CRLF file) before first flush. */
  pendingExternalDiskContent: Map<string, string>;
  /** Last observed Y.Text contents, used to turn a Yjs delta into text ranges. */
  observedContent: Map<string, string>;
  /** SHA-256 hash matching observedContent, lazily populated on edit-history steps. */
  observedHash: Map<string, string>;
  dirtyPaths: Set<string>;
  /** Author-isolated updates waiting for their corresponding source write. */
  pendingEditSegments: EditHistorySegmentInput[];
  /** Incremental operations retained until source and anchor persistence both succeed. */
  pendingCommentEdits: Map<string, SourceCommentEdit[][]>;
  /** DB anchor baseline retained separately when the source write succeeds first. */
  pendingCommentSources: Map<string, string>;
  textObservers: Map<string, (event: Y.YTextEvent, transaction: Y.Transaction) => void>;
  saveTimer: NodeJS.Timeout | null;
  saveMaxWaitTimer: NodeJS.Timeout | null;
  saveRetryCount: number;
  stateSaveTimer: NodeJS.Timeout | null;
  stateSaveMaxWaitTimer: NodeJS.Timeout | null;
  stateSaveRetryCount: number;
  /** CRDT updates not yet saved to the recovery state file. */
  stateDirty: boolean;
  cleanupTimer: NodeJS.Timeout | null;
  lastModifiedUserId: string | null;
  /** Project metadata update waiting to retry after a transient SQLite failure. */
  pendingProjectMetadata: { updatedAt: string; userId: string } | null;
  /** Completed source writes waiting to emit onPersist after metadata update succeeds. */
  pendingPersistEvents: CollaborationPersistEvent[];
  epoch: string;
  persistedRevision: number;
  persistedAt: string;
  maintenanceReason: string | null;
  snapshotBarrierDepth: number;
  snapshotFlushPending: boolean;
  pendingFlushes: Array<{ connection: Connection; requestId: string }>;
  rejectedPaths: Set<string>;
  discardedSuggestionPaths: Set<string>;
  activeClientSync: ActiveClientSync | null;
  formatLeases: Map<string, FormatLease>;
  formatLeaseWaiters: Map<string, FormatLeaseWaiter[]>;
}

interface RoomBootstrap {
  suggestionsRecovered: boolean;
  moveRecovered: boolean;
  legacyState: boolean;
  doc: Y.Doc;
  recoveredState: boolean;
  epoch: string;
  files: Array<{ path: string; content: string }>;
}

export interface CollaborationPersistEvent {
  projectId: string;
  userId: string | null;
  paths: string[];
  edits: EditHistorySegmentInput[];
  durationMs: number;
}

interface DiskOverride {
  filePath: string;
  isPrefix: boolean;
}

interface ExternalSourceObserver {
  beforeFlush: (paths: readonly string[]) => void;
  written: (paths: readonly string[]) => void;
  moved: (source: string, destination: string) => void;
}

export class CollaborationService {
  private readonly externalSources = new Map<string, ExternalSourceObserver>();
  private readonly rooms = new Map<string, Room>();
  private readonly maintenanceProjects = new Map<string, string>();
  private readonly roomInitializations = new Map<string, Promise<Room>>();
  // Survives idle room eviction. Both dimensions are bounded; an expired
  // cursor forces a conservative reset instead of trusting a reused path.
  private readonly undoHistory = new Map<string, Array<{ revision: string; path: string }>>();
  private readonly projectGenerations = new Map<string, number>();
  private readonly snapshotBarriers = new Map<string, number>();
  private readonly pendingConnections = new Map<string, number>();
  /** Transient server-side status, restored into each newly opened room. */
  private readonly historyWarnings = new Set<string>();
  private closed = false;
  private readonly userByIdStatement;
  private readonly activeSessionStatement;
  private readonly collaborationProjectAccessStatement;
  private readonly projectExistsStatement;
  private readonly pendingMoveStatement;
  private readonly selectDiskOverridesStatement;
  private readonly hasDiskOverridesStatement;
  private readonly insertDiskOverrideStatement;
  private readonly clearDiskOverridesStatement;

  constructor(
    private readonly config: Config,
    private readonly db: DatabaseConnection,
    private readonly onPersist?: (event: CollaborationPersistEvent) => void,
    private readonly onRemovePath?: (projectId: string, filePath: string) => void
  ) {
    // Avatar SVGs are served separately; do not copy one on every editing message.
    this.userByIdStatement = db.prepare<[string], UserRow>(`SELECT id, username, display_name, avatar_style, password_hash,
      role, disabled, must_change_password, can_create_projects, created_at FROM users WHERE id = ?`);
    this.activeSessionStatement = db.prepare<[string, string, string], { expires_at: string }>(
      "SELECT expires_at FROM sessions WHERE id = ? AND user_id = ? AND expires_at > ?");
    this.collaborationProjectAccessStatement = prepareCollaborationProjectAccessStatement(db);
    this.projectExistsStatement = db.prepare<[string], { id: string }>("SELECT id FROM projects WHERE id = ?");
    this.pendingMoveStatement = db.prepare<[string], { move_update: Buffer }>(
      "SELECT move_update FROM collaboration_pending_moves WHERE project_id = ?");
    this.selectDiskOverridesStatement = db.prepare<[string], { file_path: string; is_prefix: number }>(
      "SELECT file_path, is_prefix FROM collaboration_disk_overrides WHERE project_id = ?");
    this.hasDiskOverridesStatement = db.prepare<[string], { present: number }>(
      "SELECT 1 AS present FROM collaboration_disk_overrides WHERE project_id = ? LIMIT 1");
    this.insertDiskOverrideStatement = db.prepare<[string, string, number]>(
      "INSERT OR IGNORE INTO collaboration_disk_overrides (project_id, file_path, is_prefix) VALUES (?, ?, ?)");
    this.clearDiskOverridesStatement = db.prepare<[string]>(
      "DELETE FROM collaboration_disk_overrides WHERE project_id = ?");
  }

  private lookupProjectAccess(projectId: string, user: UserRow): CollaborationProjectAccess | null {
    return collaborationProjectAccessFromStatement(this.collaborationProjectAccessStatement, projectId, user);
  }

  async connect(socket: WebSocket, projectId: string, user: UserRow, sessionId: string): Promise<void> {
    if (this.closed) {
      socket.close(1012, "Collaboration service is shutting down");
      return;
    }
    const generation = this.projectGeneration(projectId);
    let room: Room | undefined;
    let pendingKey: string | undefined;
    try {
      if (!this.lookupProjectAccess(projectId, user)) {
        socket.close(1008, "Project access denied");
        return;
      }
      const maintenanceReason = this.maintenanceProjects.get(projectId);
      if (maintenanceReason) {
        socket.close(1013, `Project is temporarily unavailable: ${maintenanceReason}`);
        return;
      }
      room = this.rooms.get(projectId);
      if (!room) {
        const key = this.pendingConnectionKey(projectId, generation);
        const pending = this.pendingConnections.get(key) ?? 0;
        if (pending >= MAX_PROJECT_SESSIONS) {
          socket.close(1013, "Project collaboration room is full");
          return;
        }
        pendingKey = key;
        this.pendingConnections.set(key, pending + 1);
        room = await this.initializeRoom(projectId, generation);
      }
      const currentMaintenance = this.maintenanceProjects.get(projectId);
      if (this.closed) {
        socket.close(1012, "Collaboration service is shutting down");
      } else if (currentMaintenance) {
        if (this.rooms.get(projectId) === room && room.connections.size === 0) {
          this.destroyRoom(room, false);
        }
        socket.close(1013, `Project is temporarily unavailable: ${currentMaintenance}`);
      } else if (this.projectGeneration(projectId) !== generation || this.rooms.get(projectId) !== room) {
        this.scheduleRoomCleanup(room);
        socket.close(1013, "Collaboration state changed; retry required");
      } else if (socket.readyState === WebSocket.OPEN) {
        this.attachConnection(room, socket, user, sessionId);
      } else {
        this.scheduleRoomCleanup(room);
        socket.close(1000, "Collaboration connection closed during initialization");
      }
    } catch {
      const currentMaintenance = this.maintenanceProjects.get(projectId);
      // An invalidated load may finish after a replacement room was created.
      if (room && this.rooms.get(projectId) === room && room.connections.size === 0) {
        if (currentMaintenance) this.destroyRoom(room, false);
        else this.scheduleRoomCleanup(room);
      }
      if (this.closed) {
        socket.close(1012, "Collaboration service is shutting down");
      } else if (currentMaintenance) {
        socket.close(1013, `Project is temporarily unavailable: ${currentMaintenance}`);
      } else if (this.projectGeneration(projectId) !== generation) {
        socket.close(1013, "Collaboration state changed; retry required");
      } else {
        socket.close(1011, "Unable to initialize collaboration room");
      }
    } finally {
      if (pendingKey !== undefined) {
        const count = (this.pendingConnections.get(pendingKey) ?? 1) - 1;
        if (count > 0) this.pendingConnections.set(pendingKey, count);
        else this.pendingConnections.delete(pendingKey);
      }
    }
  }

  /** Wait for an in-flight cold-room load before reading or replacing sources. */
  async waitForReady(projectId: string): Promise<void> {
    let initialization = this.roomInitializations.get(projectId);
    // After a crash the filesystem alone is not authoritative while an
    // accepted source update is journaled. Recover it before a cold HTTP
    // write/restore can replace the source tree or discard its CRDT base.
    if (!initialization && !this.rooms.has(projectId) && hasPendingSuggestionApplication(this.db, projectId)) {
      initialization = this.initializeRoom(projectId, this.projectGeneration(projectId));
    }
    if (!initialization) return;
    try { this.scheduleRoomCleanup(await initialization); }
    catch (error) {
      if (hasPendingSuggestionApplication(this.db, projectId)) throw error;
      // Without a pending application, source files remain authoritative.
    }
  }

  /** Inside the project queue, recover crash drafts before trusting a cold source tree. */
  async recoverPersistedRoom(projectId: string): Promise<void> {
    if (this.rooms.has(projectId)) return;
    // Avoid loading every file for projects that have never had an editor.
    if (fs.statSync(collaborationStatePath(this.config, projectId), { throwIfNoEntry: false })) {
      await this.prepareSourceEditRoom(projectId);
    }
  }

  async prepareSourceEditRoom(projectId: string): Promise<void> {
    if (this.closed || this.isMaintaining(projectId)) throw httpError(409, "PROJECT_BUSY");
    const room = await this.initializeRoom(projectId, this.projectGeneration(projectId));
    // Revalidation may reject the HTTP request after hydration. Such a room
    // still needs idle eviction even if no browser ever connects to it.
    this.scheduleRoomCleanup(room);
  }

  /** Exact HTTP range edits share the normal Yjs attribution, anchors and history pipeline. */
  applySourceEdits(projectId: string, files: readonly {
    path: string; before: string; edits: readonly { from: number; to: number; insert: string }[];
  }[], userId: string): void {
    const room = this.rooms.get(projectId);
    if (!room || room.maintenanceReason) throw httpError(409, "PROJECT_BUSY");
    // Check every file before changing any of them. The caller holds runWrite,
    // and this synchronous block cannot interleave incoming WebSocket updates.
    for (const file of files) {
      if (this.activeFormatLease(room, file.path)) throw httpError(409, "PROJECT_BUSY");
      if (!room.allowedPaths.has(file.path) || this.trackedText(room, file.path).toString() !== editorText(file.before)) {
        throw httpError(409, "SEARCH_SOURCE_CHANGED");
      }
    }
    room.doc.transact(() => {
      for (const file of files) {
        const text = this.trackedText(room, file.path);
        // Project search uses the original on-disk UTF-16 offsets. Convert
        // sorted ranges in one pass before applying them in reverse.
        let cursor = 0, offset = 0;
        const position = (end: number) => {
          offset += editorText(file.before.slice(cursor, end)).length;
          cursor = end;
          return offset;
        };
        const edits = file.edits.map(edit => ({ from: position(edit.from), to: position(edit.to), insert: editorText(edit.insert) }));
        for (const edit of edits.reverse()) {
          text.delete(edit.from, edit.to - edit.from);
          if (edit.insert) text.insert(edit.from, edit.insert);
        }
      }
    }, { externalUserId: userId, exact: true });
    const receipt = this.flushRoom(room);
    for (const file of files) this.bumpFiles(room, { kind: "update", path: file.path });
    if (!receipt.ok) throw new SourceFlushError(receipt.failedPaths);
  }

  /** A source-range operation, not an HTTP whole-file replacement. Called inside runWrite. */
  applyCommentSuggestion(projectId: string, filePath: string, commentId: string, userId: string): void {
    const room = this.rooms.get(projectId);
    if (!room || room.maintenanceReason || this.activeFormatLease(room, filePath)) throw httpError(409, "PROJECT_BUSY");
    try {
      // The journal update refers to this durable CRDT base, including a cold room's item IDs.
      room.discardedSuggestionPaths.delete(filePath);
      this.persistRoomState(room);
      const update = prepareSuggestionApplication(this.db, projectId, commentId, room.doc, userId, maxCollaborativeFileBytes(this.config), room.persistedContent.get(filePath));
      Y.applyUpdate(room.doc, update, { externalUserId: userId, exact: true });
      const receipt = this.flushRoom(room);
      if (!receipt.ok) throw new SourceFlushError(receipt.failedPaths);
    } finally { this.scheduleRoomCleanup(room); }
  }

  flushProject(projectId: string): CollaborationSaveReceipt | null {
    const room = this.rooms.get(projectId);
    return room ? this.flushRoom(room) : null;
  }

  /** Active external writers reconcile disk edits before an autosave can overwrite them. */
  observeExternalSources(projectId: string, observer: ExternalSourceObserver): () => void {
    this.externalSources.set(projectId, observer);
    return () => { if (this.externalSources.get(projectId) === observer) this.externalSources.delete(projectId); };
  }

  /** Pull an active external writer's newest disk edits for these files into the room now. */
  reconcileExternalSources(projectId: string, paths: readonly string[]): void {
    this.externalSources.get(projectId)?.beforeFlush(paths);
  }

  /** Apply disk edits as a real attributed Yjs delta, retaining pending human edits and anchors. */
  /** `agent` marks text written by a coding agent on behalf of `userId`; it is recorded in edit history. */
  importExternalText(projectId: string, filePath: string, content: string, userId: string | null, { agent = false }: { agent?: boolean } = {}): boolean {
    const room = this.rooms.get(projectId);
    if (!room || !isCollaborativeTextFile(filePath)) return false;
    room.allowedPaths.add(filePath);
    const text = this.trackedText(room, filePath);
    // A cold room may have hydrated this disk revision before the observer's
    // next scan. Let its caller record that external transition. An identical
    // still-dirty human draft, however, already has its own edit attribution.
    const rawContent = content;
    content = editorText(content);
    if (text.toString() === content) return editorText(room.persistedContent.get(filePath) ?? "") !== content;
    const persisted = room.persistedContent.get(filePath) ?? "";
    if (!persisted.includes("\r")) {
      if (rawContent.includes("\r")) room.pendingExternalDiskContent.set(filePath, rawContent);
      else room.pendingExternalDiskContent.delete(filePath);
    }
    const diffs = makeDiff(text.toString(), content, { checkLines: true, timeout: 1 });
    room.doc.transact(() => {
      let offset = 0;
      for (const [kind, value] of diffs) {
        if (kind === -1) text.delete(offset, value.length);
        else { if (kind === 1) text.insert(offset, value); offset += value.length; }
      }
    }, { externalUserId: userId, ...(agent ? { agent: true } : {}) });
    this.bumpFiles(room, { kind: "update", path: filePath });
    return true;
  }

  /**
   * Prevent collaboration autosaves from changing the source tree while a
   * compiler is copying an immutable snapshot. Yjs updates remain accepted in
   * memory and are flushed when the outermost barrier is released.
   */
  beginSnapshotBarrier(projectId: string): void {
    const depth = (this.snapshotBarriers.get(projectId) ?? 0) + 1;
    this.snapshotBarriers.set(projectId, depth);
    const room = this.rooms.get(projectId);
    if (!room) return;
    room.snapshotBarrierDepth = depth;
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }
  }

  /**
   * Release a snapshot barrier and persist edits that arrived while the
   * source tree was protected. The returned receipt describes the post-barrier
   * disk revision, allowing callers to label a snapshot that predates edits
   * without treating that consistent snapshot as invalid.
   */
  endSnapshotBarrier(projectId: string): CollaborationSaveReceipt | null {
    const depth = this.snapshotBarriers.get(projectId) ?? 0;
    if (depth <= 0) return this.rooms.get(projectId) ? this.currentReceipt(this.rooms.get(projectId)!) : null;
    const nextDepth = depth - 1;
    if (nextDepth > 0) {
      this.snapshotBarriers.set(projectId, nextDepth);
      const nestedRoom = this.rooms.get(projectId);
      if (nestedRoom) nestedRoom.snapshotBarrierDepth = nextDepth;
      return nestedRoom ? this.currentReceipt(nestedRoom) : null;
    }
    this.snapshotBarriers.delete(projectId);
    const room = this.rooms.get(projectId);
    if (!room) return null;
    room.snapshotBarrierDepth = 0;
    let receipt: CollaborationSaveReceipt;
    try {
      const shouldFlush = room.snapshotFlushPending || this.roomNeedsFlush(room);
      room.snapshotFlushPending = false;
      receipt = shouldFlush ? this.flushRoom(room) : this.currentReceipt(room);
    } catch (error) {
      // A state-file or source-file I/O failure must still complete any
      // browser flush requests waiting behind the barrier. The caller should
      // receive the original server error, while editors receive a durable
      // negative receipt instead of timing out.
      receipt = this.currentReceipt(room, false, [...room.dirtyPaths, ...room.rejectedPaths]);
      room.rejectedPaths.clear();
      this.resolvePendingFlushes(room, receipt);
      this.scheduleRoomCleanup(room);
      throw error;
    }
    this.resolvePendingFlushes(room, receipt);
    this.scheduleRoomCleanup(room);
    return receipt;
  }

  stats(): { rooms: number; sessions: number; dirtyFiles: number; initializing: number } {
    let sessions = 0;
    let dirtyFiles = 0;
    for (const room of this.rooms.values()) {
      sessions += room.connections.size;
      dirtyFiles += room.dirtyPaths.size;
    }
    return { rooms: this.rooms.size, sessions, dirtyFiles, initializing: this.roomInitializations.size };
  }

  updateFile(projectId: string, filePathInput: string, content: string, userId: string): void {
    this.externalSources.get(projectId)?.written([filePathInput]);
    const room = this.rooms.get(projectId);
    if (!room) {
      this.invalidateProject(projectId);
      if (isCollaborativeTextFile(filePathInput)) {
        const filePath = safeRelativePath(filePathInput);
        const next = editorText(content);
        this.preparePersistedStatePatch(projectId, [{ filePath, isPrefix: false }], (doc) => {
          const name = typeName(filePath);
          const existed = doc.share.has(name);
          const text = doc.getText(name);
          if (existed && text.toString() === next) return false;
          let changed = false;
          doc.transact(() => { changed = replaceText(text, next); }, HTTP_ORIGIN);
          return changed;
        })();
      }
      return;
    }
    if (!isCollaborativeTextFile(filePathInput)) {
      this.invalidateProject(projectId);
      return;
    }
    const filePath = safeRelativePath(filePathInput);
    room.allowedPaths.add(filePath);
    room.persistedContent.set(filePath, content);
    room.pendingExternalDiskContent.delete(filePath);
    room.dirtyPaths.delete(filePath);
    room.doc.transact(() => replaceText(this.trackedText(room, filePath), editorText(content)), HTTP_ORIGIN);
    room.lastModifiedUserId = userId;
    room.persistedRevision += 1;
    room.persistedAt = new Date().toISOString();
    this.persistRoomState(room, [{ filePath, isPrefix: false }]);
    this.bumpFiles(room, { kind: "update", path: filePath });
  }

  /**
   * Mark a project as undergoing an exclusive source-tree operation. Existing
   * clients are told to stop editing and are disconnected when the operation
   * completes by endMaintenance(), which forces a fresh Yjs epoch.
   */
  beginMaintenance(projectId: string, reason: string): void {
    const normalizedReason = reason.slice(0, 200);
    const existingMaintenance = this.maintenanceProjects.get(projectId);
    if (existingMaintenance) throw new Error("Project is already undergoing a maintenance operation");
    const room = this.rooms.get(projectId);
    if (room?.maintenanceReason) throw new Error("Project is already undergoing a maintenance operation");
    this.maintenanceProjects.set(projectId, normalizedReason);
    if (!room) return;
    room.maintenanceReason = normalizedReason;
    const message = maintenanceMessage(room.maintenanceReason);
    for (const connection of room.connections) {
      send(connection.socket, message);
      // Close immediately after the notice. This prevents local edits from
      // accumulating while a source-tree replacement is in flight; the epoch
      // reset in endMaintenance will make the client reload authoritative data.
      connection.socket.close(4002, `Project maintenance: ${normalizedReason}`);
    }
  }

  endMaintenance(projectId: string, preserveRoom = false): void {
    this.maintenanceProjects.delete(projectId);
    const room = this.rooms.get(projectId);
    if (room) room.maintenanceReason = null;
    if (preserveRoom) {
      if (room && !room.connections.size) this.scheduleRoomCleanup(room);
      return;
    }
    // A project-level replacement cannot safely merge edits made while the
    // operation was in flight. Resetting the epoch makes every client reload
    // the authoritative source tree instead of replaying stale local drafts.
    this.resetProject(projectId);
  }

  notifyPermissionChanged(projectId: string, userId: string, permission: "read" | "edit" | "owner" | "revoked"): void {
    const room = this.rooms.get(projectId);
    if (room) this.notifyRoomPermissionChanged(room, userId, permission, "Project access revoked");
  }

  disconnectUser(userId: string, reason = "User access revoked"): void {
    for (const room of this.rooms.values()) this.notifyRoomPermissionChanged(room, userId, "revoked", reason);
  }

  disconnectSession(sessionId: string): void {
    this.disconnectSessions((connection) => connection.session.id === sessionId);
  }

  disconnectOtherSessions(userId: string, retainedSessionId: string): void {
    this.disconnectSessions((connection) => connection.user.id === userId
      && connection.session.id !== retainedSessionId);
  }

  private disconnectSessions(matches: (connection: Connection) => boolean): void {
    for (const room of this.rooms.values()) {
      const affected = [...room.connections].filter(matches);
      // Mark every affected socket closing before releasing leases/presence.
      for (const connection of affected) connection.socket.close(1008, "Authentication expired");
      for (const connection of affected) this.disconnect(room, connection);
    }
  }

  private notifyRoomPermissionChanged(room: Room, userId: string, permission: "read" | "edit" | "owner" | "revoked", reason: string): void {
    const connections = [...room.connections].filter((connection) => connection.user.id === userId);
    if (!connections.length) return;
    const message = permissionMessage(userId, permission);

    if (permission === "revoked") {
      // Start closing every affected socket before room cleanup can broadcast
      // presence or lease changes. Do not wait for the peer's close handshake.
      for (const connection of connections) {
        send(connection.socket, message);
        connection.socket.close(1008, reason);
      }
      for (const connection of connections) this.disconnect(room, connection);
      return;
    }

    for (const connection of connections) {
      if (permission === "read") this.releaseFormatLeasesForConnection(room, connection);
      else if (connection.protocolVerified) {
        // Re-sync before unlocking edits so updates dropped while read-only
        // cannot leave later edits stranded behind a missing Yjs clock.
        this.sendSyncStep1(room, connection.socket);
      }
      send(connection.socket, message);
    }
  }

  currentRevision(projectId: string): number | null {
    return this.rooms.get(projectId)?.persistedRevision ?? null;
  }

  /** Return the durable collaborative text currently held by a live room. */
  fileContent(projectId: string, filePathInput: string): string | null {
    const room = this.rooms.get(projectId);
    if (!room) return null;
    const filePath = safeRelativePath(filePathInput);
    if (!room.allowedPaths.has(filePath)) return null;
    return this.renderRoomDiskText(room, filePath, this.trackedText(room, filePath).toString());
  }

  /** Return the last durable on-disk text known to a live room. */
  persistedFileContent(projectId: string, filePathInput: string): string | null {
    const room = this.rooms.get(projectId);
    if (!room) return null;
    const filePath = safeRelativePath(filePathInput);
    if (!room.allowedPaths.has(filePath)) return null;
    return room.persistedContent.get(filePath) ?? null;
  }

  /**
   * Returns the current source-tree epoch.  Exclusive filesystem operations
   * increment this value, allowing callers to cheaply distinguish a request
   * admitted before and after a project replacement without reading files.
   */
  currentGeneration(projectId: string): number {
    return this.projectGeneration(projectId);
  }

  hasPendingChanges(projectId: string): boolean {
    const room = this.rooms.get(projectId);
    return Boolean(room && roomHasPendingChanges(room));
  }

  isMaintaining(projectId: string): boolean {
    return this.maintenanceProjects.has(projectId);
  }

  canReadCachedSources(projectId: string, revision: number | null): boolean {
    const room = this.rooms.get(projectId);
    return !this.externalSources.has(projectId) && !this.isMaintaining(projectId)
      && this.isStable(projectId, revision) && (!room || !this.roomNeedsFlush(room));
  }

  isStable(projectId: string, revision: number | null): boolean {
    const room = this.rooms.get(projectId);
    return room
      ? room.maintenanceReason === null && room.persistedRevision === revision && !roomHasPendingChanges(room)
      : revision === null;
  }

  needsMoveRecovery(projectId: string, source: string, destination: string): boolean {
    return !this.rooms.has(projectId) && isCollaborativeTextFile(source) && !isCollaborativeTextFile(destination)
      && fs.existsSync(collaborationStatePath(this.config, projectId));
  }

  movePath(projectId: string, source: string, destination: string, userId: string): void {
    this.prepareMovePath(projectId, source, destination, userId)();
  }

  /** Stage the cold-room delta in the path transaction. Publish only after commit. */
  prepareMovePath(projectId: string, sourceInput: string, destinationInput: string, userId: string): () => void {
    const source = safeRelativePath(sourceInput);
    const destination = safeRelativePath(destinationInput);
    const overrides = pathAndPrefixOverrides(source, destination);
    const room = this.rooms.get(projectId);
    if (!room) {
      const publish = this.preparePersistedStatePatch(projectId, overrides, (doc, existingOverrides) =>
        this.movePersistedPaths(projectId, doc, source, destination, existingOverrides), true);
      return () => {
        this.invalidateProject(projectId);
        this.externalSources.get(projectId)?.moved(source, destination);
        this.retireUndoPath(projectId, source);
        publish();
      };
    }
    // Read promoted files while a sharing violation can still roll back the
    // filesystem rename and its metadata. Publishing runs after COMMIT.
    const promotedRaw = !room.allowedPaths.has(source) && isCollaborativeTextFile(destination)
      ? this.readDiskRawText(projectId, destination)
      : null;
    // A live room was flushed by runWrite before the filesystem rename.
    // Cover a crash between committing the new paths and publishing the move.
    this.recordDiskOverrides(projectId, overrides);
    return () => {
      this.externalSources.get(projectId)?.moved(source, destination);
      this.flushRoom(room);
      const moved = [...room.allowedPaths]
        .filter((filePath) => filePath === source || filePath.startsWith(`${source}/`))
        .map((oldPath) => ({
          oldPath,
          nextPath: oldPath === source ? destination : `${destination}${oldPath.slice(source.length)}`,
          content: this.trackedText(room, oldPath).toString(),
          persisted: room.persistedContent.get(oldPath)
        }));
      const clearNonCollaborativeDestination = moved.length === 0
        && promotedRaw === null
        && room.doc.share.has(typeName(destination));
      const retiredPaths = new Set<string>(
        moved.filter((item) => !isCollaborativeTextFile(item.nextPath)).map((item) => item.oldPath)
      );
      if (retiredPaths.size > 0) {
        room.pendingEditSegments = room.pendingEditSegments.filter((edit) => !retiredPaths.has(edit.filePath));
      }
      room.doc.transact(() => {
        for (const item of moved) {
          replaceText(this.trackedText(room, item.oldPath), "");
          room.allowedPaths.delete(item.oldPath);
          room.persistedContent.delete(item.oldPath);
          room.observedHash.delete(item.oldPath);
          room.dirtyPaths.delete(item.oldPath);
          room.pendingExternalDiskContent.delete(item.oldPath);
          room.pendingCommentSources.delete(item.oldPath);
          room.pendingCommentEdits.delete(item.oldPath);
        }
        for (const item of moved) {
          if (!isCollaborativeTextFile(item.nextPath)) {
            if (room.doc.share.has(typeName(item.nextPath))) {
              replaceText(this.trackedText(room, item.nextPath), "");
            }
            room.allowedPaths.delete(item.nextPath);
            room.persistedContent.delete(item.nextPath);
            room.observedHash.delete(item.nextPath);
            room.dirtyPaths.delete(item.nextPath);
            room.pendingExternalDiskContent.delete(item.nextPath);
            room.pendingCommentSources.delete(item.nextPath);
            room.pendingCommentEdits.delete(item.nextPath);
            continue;
          }
          replaceText(this.trackedText(room, item.nextPath), item.content);
          room.allowedPaths.add(item.nextPath);
          room.persistedContent.set(item.nextPath, item.persisted ?? item.content);
          room.observedHash.delete(item.nextPath);
          room.dirtyPaths.delete(item.nextPath);
          room.pendingExternalDiskContent.delete(item.nextPath);
          room.pendingCommentSources.delete(item.nextPath);
          room.pendingCommentEdits.delete(item.nextPath);
        }
        if (promotedRaw !== null) {
          replaceText(this.trackedText(room, destination), editorText(promotedRaw));
          room.allowedPaths.add(destination);
          room.persistedContent.set(destination, promotedRaw);
          room.observedHash.delete(destination);
          room.dirtyPaths.delete(destination);
          room.pendingExternalDiskContent.delete(destination);
          room.pendingCommentSources.delete(destination);
          room.pendingCommentEdits.delete(destination);
        } else if (clearNonCollaborativeDestination) {
          replaceText(this.trackedText(room, destination), "");
          room.allowedPaths.delete(destination);
          room.persistedContent.delete(destination);
          room.observedHash.delete(destination);
          room.dirtyPaths.delete(destination);
          room.pendingExternalDiskContent.delete(destination);
          room.pendingCommentSources.delete(destination);
          room.pendingCommentEdits.delete(destination);
        }
      }, HTTP_ORIGIN);
      room.lastModifiedUserId = userId;
      room.persistedRevision += 1;
      room.persistedAt = new Date().toISOString();
      const revision = this.retireUndoPath(projectId, source);
      if (room.stateDirty) this.persistRoomState(room);
      else this.clearRecoveryRecords(projectId);
      this.bumpFiles(room, { kind: "move", source, destination }, revision);
    };
  }

  removePath(projectId: string, filePathInput: string): void {
    const filePath = safeRelativePath(filePathInput).replace(/\/$/, "");
    const overrides = pathAndPrefixOverrides(filePath);
    this.externalSources.get(projectId)?.written([filePath]);
    this.onRemovePath?.(projectId, filePath);
    const revision = this.retireUndoPath(projectId, filePath);
    const room = this.rooms.get(projectId);
    if (!room) {
      this.invalidateProject(projectId);
      this.preparePersistedStatePatch(projectId, overrides, (doc) => {
        const removed = [...doc.share.keys()].filter((name) => {
          if (!name.startsWith(SOURCE_PREFIX)) return false;
          const candidate = name.slice(SOURCE_PREFIX.length);
          return candidate === filePath || candidate.startsWith(`${filePath}/`);
        });
        if (!removed.length) return false;
        let changed = false;
        doc.transact(() => {
          for (const name of removed) {
            if (replaceText(doc.getText(name), "")) changed = true;
          }
        }, HTTP_ORIGIN);
        return changed;
      })();
      return;
    }
    const removed = [...room.allowedPaths].filter((candidate) => candidate === filePath || candidate.startsWith(`${filePath}/`));
    room.pendingEditSegments = room.pendingEditSegments.filter((edit) =>
      edit.filePath !== filePath && !edit.filePath.startsWith(`${filePath}/`));
    room.doc.transact(() => {
      for (const candidate of removed) {
        replaceText(this.trackedText(room, candidate), "");
        room.allowedPaths.delete(candidate);
        room.persistedContent.delete(candidate);
        room.observedHash.delete(candidate);
        room.pendingExternalDiskContent.delete(candidate);
        room.dirtyPaths.delete(candidate);
      }
    }, HTTP_ORIGIN);
    room.persistedRevision += 1;
    room.persistedAt = new Date().toISOString();
    this.persistRoomState(room, overrides);
    this.bumpFiles(room, { kind: "delete", path: filePath }, revision);
  }

  invalidateSourceTree(projectId: string, filePathInput?: string): void {
    this.externalSources.get(projectId)?.written(filePathInput ? [filePathInput] : []);
    this.invalidateProject(projectId);
    const room = this.rooms.get(projectId);
    if (!room) return;
    const filePath = filePathInput ? safeRelativePath(filePathInput) : "";
    this.bumpFiles(room, { kind: "update", path: filePath });
  }

  setHistoryWarning(projectId: string, warning: boolean): void {
    if (warning) this.historyWarnings.add(projectId);
    else this.historyWarnings.delete(projectId);
    const room = this.rooms.get(projectId);
    if (!room || room.meta.get("historyWarning") === warning) return;
    room.doc.transact(() => room.meta.set("historyWarning", warning), META_ORIGIN);
  }

  signalComments(projectId: string): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    room.doc.transact(() => room.meta.set("commentsRevision", randomUUID()), META_ORIGIN);
  }

  /** An invalidation only, never the review contents or another user's activity. */
  signalAgentReview(projectId: string, authors: ReadonlySet<string>): void {
    const room = this.rooms.get(projectId);
    if (!room || !authors.size) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AGENT_REVIEW);
    const packet = encoding.toUint8Array(encoder);
    const now = Date.now();
    for (const connection of room.connections) {
      if (connection.wantsAgentReview && authors.has(connection.user.id) && connection.session.expiresAt > now
        && this.lookupProjectAccess(projectId, connection.user)) send(connection.socket, packet);
    }
  }

  /** Refresh visible identities without disconnecting editors or touching source. */
  updateUserAvatar(user: UserRow): void {
    const affected = new Set((this.db.prepare(`SELECT project_id FROM comments WHERE author_id = ?
      UNION SELECT c.project_id FROM comment_replies r JOIN comments c ON c.id = r.comment_id WHERE r.author_id = ?`)
      .all(user.id, user.id) as Array<{ project_id: string }>).map((row) => row.project_id));
    for (const room of this.rooms.values()) {
      const updates: Array<{ id: number; clock: number; state: Record<string, unknown> }> = [];
      for (const connection of room.connections) {
        if (connection.user.id !== user.id) continue;
        connection.user = user;
        const id = connection.awarenessClientId;
        const state = id === null ? null : room.awareness.getStates().get(id);
        if (id === null || !state) continue;
        updates.push({ id, clock: (room.awareness.meta.get(id)?.clock ?? 0) + 1,
          state: { ...state, user: { ...state.user, avatarStyle: user.avatar_style ?? null } } });
      }
      if (updates.length) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, updates.length);
        for (const update of updates) {
          encoding.writeVarUint(encoder, update.id);
          encoding.writeVarUint(encoder, update.clock);
          encoding.writeVarString(encoder, JSON.stringify(update.state));
        }
        applyAwarenessUpdate(room.awareness, encoding.toUint8Array(encoder), META_ORIGIN);
      }
      if (affected.has(room.projectId)) this.signalComments(room.projectId);
    }
  }

  signalDictionary(projectId: string): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    room.doc.transact(() => room.meta.set("dictionaryRevision", randomUUID()), META_ORIGIN);
  }

  signalCompilerSettings(projectId: string): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    // Reuse the settings invalidation key already understood by older clients.
    room.doc.transact(() => room.meta.set("chktexSettingsRevision", randomUUID()), META_ORIGIN);
  }

  refreshCompileStates(projectId: string): void {
    const room = this.rooms.get(projectId);
    if (room) this.sanitizeCompileStates(room);
  }

  signalCompileState(projectId: string, state: SharedCompileState): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    const current = room.meta.get("compileStates");
    const states = current && typeof current === "object" && !Array.isArray(current)
      ? { ...current as SharedCompileStates }
      : {};
    states[state.mainFile] = state;
    const retained = Object.fromEntries(Object.entries(states)
      .sort((left, right) => Date.parse(right[1].updatedAt) - Date.parse(left[1].updatedAt))
      .slice(0, 20));
    room.doc.transact(() => room.meta.set("compileStates", retained), META_ORIGIN);
  }

  /**
   * Keep collaboration compile metadata strictly ephemeral and database
   * backed. A browser can replay old IndexedDB updates after reconnecting;
   * completed states must therefore not override the retained-PDF lookup for
   * a newly opened workspace.
   */
  private sanitizeCompileStates(room: Room): void {
    const current = room.meta.get("compileStates");
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      if (current !== undefined) room.doc.transact(() => room.meta.delete("compileStates"), META_ORIGIN);
      return;
    }
    const retained: SharedCompileStates = {};
    let changed = false;
    const checkedAt = Date.now();
    const findRun = this.db.prepare(`SELECT id, status, main_file FROM compile_runs
      WHERE id = ? AND project_id = ?`);
    const findLatestRun = this.db.prepare(`SELECT id, status FROM compile_runs
      WHERE project_id = ? AND main_file = ? ORDER BY created_at DESC LIMIT 1`);
    for (const [mainFile, value] of Object.entries(current as Record<string, unknown>)) {
      if (!isSharedCompileState(mainFile, value)) {
        changed = true;
        continue;
      }
      if (value.status === "queued" || value.status === "running") {
        const run = findRun.get(value.runId, room.projectId) as {
          id: string; status: string; main_file: string;
        } | undefined;
        if (!run || run.main_file !== mainFile || (run.status !== "queued" && run.status !== "running")) {
          changed = true;
          continue;
        }
      } else {
        const updatedAt = Date.parse(value.updatedAt);
        const fresh = Number.isFinite(updatedAt)
          && updatedAt <= checkedAt + COMPLETED_COMPILE_STATE_TTL_MS
          && checkedAt - updatedAt <= COMPLETED_COMPILE_STATE_TTL_MS;
        if (!fresh) {
          changed = true;
          continue;
        }
        if (value.status !== "cleaned") {
          const run = findRun.get(value.runId, room.projectId) as {
            id: string; status: string; main_file: string;
          } | undefined;
          const latest = findLatestRun.get(room.projectId, mainFile) as {
            id: string; status: string;
          } | undefined;
          if (!run || run.main_file !== mainFile || run.status !== value.status
            || !latest || latest.id !== value.runId || latest.status !== value.status) {
            changed = true;
            continue;
          }
        }
      }
      retained[mainFile] = value;
    }
    if (!changed && Object.keys(retained).length === Object.keys(current).length) return;
    room.doc.transact(() => {
      if (Object.keys(retained).length) room.meta.set("compileStates", retained);
      else room.meta.delete("compileStates");
    }, META_ORIGIN);
  }

  private sendCompileStates(room: Room, socket: WebSocket): void {
    const payload = this.compileStatesForClient(room);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_COMPILE_STATES);
    encoding.writeVarString(encoder, JSON.stringify(payload));
    send(socket, encoding.toUint8Array(encoder));
  }

  /**
   * Include active database runs even when no live room existed when the run
   * was queued. This keeps the handshake authoritative without making every
   * compile request persist a duplicate Yjs metadata update.
   */
  private compileStatesForClient(room: Room): SharedCompileStates {
    const current = room.meta.get("compileStates");
    const states: SharedCompileStates = isCompileStateMap(current) ? { ...current } : {};
    const activeRuns = this.db.prepare(`SELECT run.id, run.main_file, run.status, run.requested_by,
      run.created_at, user.username AS requested_by_username, user.display_name AS requested_by_name
      FROM compile_runs run LEFT JOIN users user ON user.id = run.requested_by
      WHERE run.project_id = ? AND run.status IN ('queued', 'running')
      ORDER BY CASE run.status WHEN 'running' THEN 0 ELSE 1 END, run.created_at DESC`).all(room.projectId) as Array<{
        id: string; main_file: string; status: "queued" | "running"; requested_by: string | null;
        created_at: string; requested_by_username: string | null; requested_by_name: string | null;
      }>;
    for (const run of activeRuns) {
      if (states[run.main_file]?.status === "running" && run.status === "queued") continue;
      states[run.main_file] = {
        mainFile: run.main_file,
        runId: run.id,
        status: run.status,
        requestedBy: {
          id: run.requested_by ?? "deleted-user",
          username: run.requested_by_username ?? "deleted-user",
          name: run.requested_by_name ?? "Deleted User"
        },
        updatedAt: run.created_at
      };
    }
    return Object.fromEntries(Object.entries(states)
      .sort((left, right) => Date.parse(right[1].updatedAt) - Date.parse(left[1].updatedAt))
      .slice(0, 20));
  }

  private clearRecoveredMetadata(room: Room): boolean {
    let changed = false;
    room.doc.transact(() => {
      for (const key of new Set<string>([...EPHEMERAL_META_KEYS, ...room.meta.keys()])) {
        if (!room.meta.has(key)) continue;
        room.meta.delete(key);
        changed = true;
      }
    }, META_ORIGIN);
    return changed;
  }

  resetProject(projectId: string): void {
    this.invalidateProject(projectId);
    this.snapshotBarriers.delete(projectId);
    const room = this.rooms.get(projectId);
    if (room) {
      for (const connection of room.connections) connection.socket.close(4001, "Project version changed; reload required");
      this.destroyRoom(room, false);
    }
    // Once the database row is gone, the durable directory cleanup job
    // owns these files. A locked epoch must not fail a committed deletion.
    if (!this.projectExistsStatement.get(projectId)) return;
    fs.rmSync(collaborationStatePath(this.config, projectId), { force: true });
    fs.rmSync(collaborationEpochPath(this.config, projectId), { force: true });
    this.clearRecoveryRecords(projectId);
  }

  /**
   * Align persisted collaboration state with authoritative disk files left by
   * an interrupted external writer (such as a crashed coding agent).
   */
  resetAfterExternalRecovery(projectId: string): void {
    if (hasPendingSuggestionApplication(this.db, projectId)) {
      const target = collaborationStatePath(this.config, projectId);
      let persistedState: Buffer | null = null;
      try {
        persistedState = fs.readFileSync(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!persistedState) return;
      const doc = new Y.Doc();
      try {
        try {
          Y.applyUpdate(doc, collaborationStateUpdate(persistedState), DISK_ORIGIN);
        } catch {
          return;
        }
        recoverSuggestionApplications(this.db, projectId, doc, true);
        // Only accept a journaled suggestion when authoritative disk content
        // still matches the replayed Yjs text; otherwise discard the stale
        // journal back to pending (including deletion suggestions whose
        // replacement_text is "") before discarding collaboration.bin.
        const mismatchedPaths = new Set<string>();
        doc.transact(() => {
          for (const name of doc.share.keys()) {
            if (!name.startsWith(SOURCE_PREFIX)) continue;
            const filePath = name.slice(SOURCE_PREFIX.length);
            const text = doc.getText(name);
            if (text.toString().includes("\r")) normalizeRecoveredText(text);
            const disk = this.readCollaborativeDiskText(projectId, filePath);
            if (disk === null || disk !== text.toString()) {
              mismatchedPaths.add(filePath);
              replaceText(text, disk ?? "");
            }
          }
        }, DISK_ORIGIN);
        discardPendingSuggestionApplications(this.db, projectId, mismatchedPaths);
        finishSuggestionApplications(this.db, projectId, doc, mismatchedPaths);
      } finally {
        doc.destroy();
      }
    }
    this.resetProject(projectId);
  }

  destroy(): void {
    this.closed = true;
    for (const room of [...this.rooms.values()]) this.destroyRoom(room);
    this.roomInitializations.clear();
    this.snapshotBarriers.clear();
    this.pendingConnections.clear();
    this.historyWarnings.clear();
    this.undoHistory.clear();
  }

  private initializeRoom(projectId: string, generation: number): Promise<Room> {
    const existing = this.rooms.get(projectId);
    if (existing) return Promise.resolve(existing);
    const pending = this.roomInitializations.get(projectId);
    if (pending) return pending;
    const request = this.loadRoomBootstrap(projectId)
      .then((bootstrap) => {
        if (this.closed || this.projectGeneration(projectId) !== generation || this.maintenanceProjects.has(projectId)) {
          bootstrap.doc.destroy();
          throw new Error("Collaboration room initialization was invalidated");
        }
        return this.createRoom(projectId, bootstrap);
      })
      .finally(() => {
        if (this.roomInitializations.get(projectId) === request) this.roomInitializations.delete(projectId);
      });
    this.roomInitializations.set(projectId, request);
    return request;
  }

  /** Read the potentially large source tree without blocking the event loop. */
  private async loadRoomBootstrap(projectId: string): Promise<RoomBootstrap> {
    let doc = new Y.Doc();
    try {
      let recoveredState = false;
      let legacyState = false;
      let persistedState: Buffer | null = null;
      try {
        persistedState = await fs.promises.readFile(collaborationStatePath(this.config, projectId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (persistedState) {
        try {
          legacyState = !persistedState.subarray(0, STATE_FORMAT.length).equals(STATE_FORMAT);
          Y.applyUpdate(doc, collaborationStateUpdate(persistedState), DISK_ORIGIN);
          recoveredState = true;
        } catch {
          // Malformed Yjs data is recoverable because source files remain the
          // authority. Start with a pristine document in case applyUpdate()
          // partially mutated the original before rejecting the payload.
          doc.destroy();
          doc = new Y.Doc();
        }
      }
      const pendingMove = this.pendingMoveStatement.get(projectId);
      if (pendingMove && recoveredState) Y.applyUpdate(doc, pendingMove.move_update, DISK_ORIGIN);
      const suggestionsRecovered = recoverSuggestionApplications(this.db, projectId, doc, recoveredState);
      const epoch = await collaborationEpochAsync(this.config, projectId, recoveredState);
      const files = await this.readCollaborativeFiles(projectId);
      return { doc, recoveredState, epoch, files, suggestionsRecovered, moveRecovered: !!pendingMove && recoveredState, legacyState };
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  /**
   * Recheck file metadata after reading. This closes the small race where an
   * upload or autosave changes a file while the cold room is being hydrated.
   */
  private async readCollaborativeFiles(projectId: string): Promise<Array<{ path: string; content: string }>> {
    const assertSourceRoot = async (): Promise<void> => {
      const stats = await fs.promises.lstat(sourceRoot(this.config, projectId));
      if (stats.isSymbolicLink()) throw new Error("Collaborative source root cannot be a symbolic link");
      if (!stats.isDirectory()) throw new Error("Collaborative source root is not a directory");
    };
    let lastFailure = "Unable to obtain a stable collaborative source snapshot";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assertSourceRoot();
      const entries = (await listProjectFilesAsync(this.config, projectId))
        .filter((entry) => entry.type === "file" && isCollaborativeTextFile(entry.path)
          && (entry.size ?? 0) <= maxCollaborativeFileBytes(this.config));
      const files: Array<{ path: string; content: string }> = [];
      const failedPaths: string[] = [];
      for (let offset = 0; offset < entries.length; offset += 8) {
        const batch = entries.slice(offset, offset + 8);
        const loaded = await Promise.all(batch.map(async (entry) => {
          try {
            const bytes = await fs.promises.readFile(resolveSourcePath(this.config, projectId, entry.path));
            if (!isTextContent(bytes)) return null;
            return { path: entry.path, content: bytes.toString("utf8") };
          } catch {
            failedPaths.push(entry.path);
            return null;
          }
        }));
        files.push(...loaded.filter((file): file is { path: string; content: string } => file !== null));
      }
      const currentEntries = (await listProjectFilesAsync(this.config, projectId))
        .filter((entry) => entry.type === "file" && isCollaborativeTextFile(entry.path)
          && (entry.size ?? 0) <= maxCollaborativeFileBytes(this.config));
      await assertSourceRoot();
      const before = entries.map(collaborativeEntrySignature).sort().join("\n");
      const after = currentEntries.map(collaborativeEntrySignature).sort().join("\n");
      if (before === after && failedPaths.length === 0) return files;
      if (failedPaths.length) lastFailure = `Unable to read collaborative source files: ${failedPaths.join(", ")}`;
    }
    throw new Error(lastFailure);
  }

  private createRoom(projectId: string, bootstrap: RoomBootstrap): Room {
    const existing = this.rooms.get(projectId);
    if (existing) {
      bootstrap.doc.destroy();
      return existing;
    }
    // Until registration, this call owns both the document and the awareness
    // interval. No connection or idle timer can clean up a failed hydration.
    let room: Room | undefined;
    try {
      room = this.allocateRoom(projectId, bootstrap);
      this.hydrateRoom(room, bootstrap);
      this.rooms.set(projectId, room);
      return room;
    } catch (error) {
      if (room) this.disposeRoom(room);
      else bootstrap.doc.destroy();
      throw error;
    }
  }

  private allocateRoom(projectId: string, bootstrap: RoomBootstrap): Room {
    return {
      projectId,
      doc: bootstrap.doc,
      awareness: new Awareness(bootstrap.doc),
      meta: bootstrap.doc.getMap("texlite:meta"),
      connections: new Set(),
      awarenessOwners: new Map(),
      allowedPaths: new Set(),
      persistedContent: new Map(),
      pendingExternalDiskContent: new Map(),
      observedContent: new Map(),
      observedHash: new Map(),
      dirtyPaths: new Set(),
      pendingEditSegments: [],
      pendingCommentEdits: new Map(),
      pendingCommentSources: new Map(),
      textObservers: new Map(),
      saveTimer: null,
      saveMaxWaitTimer: null,
      saveRetryCount: 0,
      stateSaveTimer: null,
      stateSaveMaxWaitTimer: null,
      stateSaveRetryCount: 0,
      stateDirty: true,
      cleanupTimer: null,
      lastModifiedUserId: null,
      pendingProjectMetadata: null,
      pendingPersistEvents: [],
      epoch: bootstrap.epoch,
      persistedRevision: 0,
      persistedAt: new Date().toISOString(),
      maintenanceReason: this.maintenanceProjects.get(projectId) ?? null,
      snapshotBarrierDepth: this.snapshotBarriers.get(projectId) ?? 0,
      snapshotFlushPending: false,
      pendingFlushes: [],
      rejectedPaths: new Set(),
      discardedSuggestionPaths: new Set(),
      activeClientSync: null,
      formatLeases: new Map(),
      formatLeaseWaiters: new Map()
    };
  }

  private hydrateRoom(room: Room, bootstrap: RoomBootstrap): void {
    const { projectId } = room;
    room.awareness.setLocalState(null);
    // A recovered Yjs document may contain metadata from a process that no
    // longer exists. The database/source tree are authoritative after a
    // restart; clear the markers before any browser can sync them back.
    const recoveredMetadataChanged = bootstrap.recoveredState && this.clearRecoveredMetadata(room);
    // History bookkeeping is not stored in a project Yjs document, but a
    // temporary failure must remain visible if its room was idled out before
    // the editor reconnects.
    if (this.historyWarnings.has(projectId)) {
      room.doc.transact(() => room.meta.set("historyWarning", true), META_ORIGIN);
    }
    this.sanitizeCompileStates(room);
    let recoveredDirty = false;
    let normalizedRecovery = false;
    let recoveredStateSynced = bootstrap.moveRecovered;
    const diskOverrides = bootstrap.recoveredState ? this.loadDiskOverrides(projectId) : [];
    const diskPaths = new Set<string>();
    room.doc.transact(() => {
      for (const file of bootstrap.files) {
        diskPaths.add(file.path);
        room.allowedPaths.add(file.path);
        room.persistedContent.set(file.path, file.content);
        const name = typeName(file.path);
        // Yjs decodes top-level shared types lazily; the source: namespace is
        // the stable identifier before getText() materializes the public type.
        const hasRecoveredText = bootstrap.recoveredState && room.doc.share.has(name);
        const text = this.trackedText(room, file.path);
        const content = editorText(file.content);
        if (hasRecoveredText && text.toString().includes("\r")) {
          normalizedRecovery = true;
          // Apply one forward delta so Yjs doesn't rescan from the beginning
          // for each line, while keeping IDs for all unchanged text.
          normalizeRecoveredText(text);
        }
        const diskAuthoritative = this.externalSources.has(projectId) || matchesDiskOverride(diskOverrides, file.path);
        if (hasRecoveredText && text.toString() !== content && !diskAuthoritative) {
          room.dirtyPaths.add(file.path);
          recoveredDirty = true;
        } else if (replaceText(text, content) && bootstrap.recoveredState) {
          recoveredStateSynced = true;
          if (bootstrap.suggestionsRecovered) room.discardedSuggestionPaths.add(file.path);
        }
        room.observedContent.set(file.path, text.toString());
      }
      for (const name of room.doc.share.keys()) {
        if (!name.startsWith(SOURCE_PREFIX)) continue;
        const filePath = name.slice(SOURCE_PREFIX.length);
        if (!diskPaths.has(filePath)) {
          const text = room.doc.getText(name);
          if (replaceText(text, "") && bootstrap.recoveredState) recoveredStateSynced = true;
          if (bootstrap.suggestionsRecovered) room.discardedSuggestionPaths.add(filePath);
          room.observedContent.set(filePath, text.toString());
        }
      }
    }, DISK_ORIGIN);
    const rejectedRecoveredPaths = this.rejectOversizedTexts(room);
    recoveredDirty = room.dirtyPaths.size > 0;
    room.meta.observe((event, transaction) => {
      // Only publish actual server events, never the repair of a replayed update.
      if (transaction.origin !== META_ORIGIN || room.activeClientSync) return;
      const packet = metadataMessage(room, event.changes.keys.keys());
      const now = Date.now();
      for (const peer of room.connections) {
        if (peer.wantsMetadata && peer.session.expiresAt > now) send(peer.socket, packet);
      }
    });
    const metaType = room.meta as unknown as Y.AbstractType<Y.YEvent<any>>;
    room.doc.on("afterTransaction", (transaction) => {
      const activeSync = room.activeClientSync;
      if (!activeSync || transaction.origin !== activeSync.connection) return;
      if (transaction.changed.has(metaType) || transaction.changedParentTypes.has(metaType)) {
        activeSync.metaTouched = true;
      }
      for (const type of transaction.changed.keys()) {
        if (!isWithinMeta(type, metaType)) {
          activeSync.nonMetaTouched = true;
          break;
        }
      }
    });
    room.doc.on("update", (update, origin) => {
      const activeSync = room.activeClientSync;
      if (activeSync?.metaTouched) {
        activeSync.allUpdates.push(update);
        if (origin !== activeSync.connection) activeSync.serverCorrections.push(update);
      } else {
        this.broadcast(room, syncUpdateMessage(update), isConnectionOrigin(origin) ? origin : null);
      }
      // Compile state, file-list revisions, and comment/dictionary revision
      // markers are ephemeral metadata. They are reconstructed from SQLite
      // and the source tree after a restart, so do not encode and synchronously
      // rewrite the complete Yjs document for every metadata-only event.
      // Schedule source flush before state-only persistence so equal-delay
      // timers coalesce into one flushReleasedRoom() pass (while stateSaveTimer
      // still runs independently behind a snapshot barrier).
      if (origin !== DISK_ORIGIN && origin !== HTTP_ORIGIN && origin !== META_ORIGIN
        && !(activeSync && origin === activeSync.connection && !activeSync.nonMetaTouched)) {
        if (origin && typeof origin === "object" && "user" in origin) {
          room.lastModifiedUserId = (origin as Connection).user.id;
        }
        if (isExternalOrigin(origin) && origin.externalUserId) room.lastModifiedUserId = origin.externalUserId;
        this.scheduleSave(room);
      }
      if (origin !== META_ORIGIN) this.scheduleStateSave(room);
    });
    room.awareness.on("update", ({ added, updated, removed }: {
      added: number[]; updated: number[]; removed: number[];
    }, origin: unknown) => {
      const changed = [...added, ...updated, ...removed];
      if (!changed.length) return;
      this.broadcast(room, awarenessMessage(encodeAwarenessUpdate(room.awareness, changed)), null);
      if (origin && typeof origin === "object" && "socket" in origin) {
        const connection = origin as Connection;
        for (const clientId of [...added, ...updated]) room.awarenessOwners.set(clientId, connection);
        for (const clientId of removed) {
          if (room.awarenessOwners.get(clientId) === connection) room.awarenessOwners.delete(clientId);
        }
      }
    });
    // Persist a corrected state even when an oversized recovered document was
    // reverted to the source file and no source write remains dirty.
    if (recoveredDirty || rejectedRecoveredPaths.length > 0 || bootstrap.suggestionsRecovered) this.flushRoom(room);
    else if (recoveredStateSynced) this.persistRoomState(room);
    else {
      if (recoveredMetadataChanged || normalizedRecovery || bootstrap.legacyState) this.scheduleStateSave(room);
      if (!bootstrap.recoveredState || diskOverrides.length > 0) this.clearRecoveryRecords(projectId);
    }
  }

  private attachConnection(room: Room, socket: WebSocket, user: UserRow, sessionId: string): void {
    if (this.closed) {
      socket.close(1012, "Collaboration service is shutting down");
      return;
    }
    if (this.rooms.get(room.projectId) !== room) {
      socket.close(1013, "Collaboration state changed; retry required");
      return;
    }
    if (socket.readyState !== WebSocket.OPEN) {
      this.scheduleRoomCleanup(room);
      return;
    }
    // A room can take time to initialize. Recheck before sending any data.
    const active = this.activeSessionStatement.get(sessionId, user.id, new Date().toISOString());
    const account = this.userByIdStatement.get(user.id);
    if (!active || !account || account.disabled || account.must_change_password) {
      socket.close(1008, "Authentication expired");
      this.scheduleRoomCleanup(room);
      return;
    }
    if (!this.lookupProjectAccess(room.projectId, account)) {
      socket.close(1008, "Project access denied");
      this.scheduleRoomCleanup(room);
      return;
    }
    const maintenanceReason = this.maintenanceProjects.get(room.projectId) ?? room.maintenanceReason;
    if (maintenanceReason) {
      socket.close(1013, `Project is temporarily unavailable: ${maintenanceReason}`);
      if (room.connections.size === 0) this.destroyRoom(room, false);
      return;
    }
    if (room.connections.size >= MAX_PROJECT_SESSIONS) {
      socket.close(1013, "Project collaboration room is full");
      return;
    }
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }
    const session = { id: sessionId, expiresAt: Date.parse(active.expires_at) };
    const connection: Connection = {
      socket, user: account, session, sessionTimer: null, awarenessClientId: null, protocolVerified: false,
      wantsAgentReview: false, wantsMetadata: false, protocolTimer: null
    };
    const onMessage = (data: RawData) => {
      try {
        this.handleMessage(room, connection, rawData(data));
      } catch {
        socket.close(1003, "Invalid collaboration message");
      }
    };
    const onDisconnect = () => this.disconnect(room, connection);
    const expire = () => {
      const remaining = session.expiresAt - Date.now();
      if (remaining > 0) {
        // Node's timeout limit is shorter than some configured sessions.
        connection.sessionTimer = setTimeout(expire, Math.min(remaining, 2 ** 31 - 1));
        connection.sessionTimer.unref();
      } else {
        socket.close(1008, "Authentication expired");
        this.disconnect(room, connection);
      }
    };
    room.connections.add(connection);
    try {
      socket.binaryType = "arraybuffer";
      socket.on("message", onMessage);
      socket.on("close", onDisconnect);
      socket.on("error", onDisconnect);
      connection.protocolTimer = setTimeout(() => {
        if (!connection.protocolVerified) socket.close(4001, "Reload required");
      }, 10_000);
      expire();
      if (room.connections.has(connection)) send(socket, protocolMessage(room.epoch));
    } catch (error) {
      // A failed handshake may never produce a close event.
      this.disconnect(room, connection);
      socket.off("message", onMessage);
      socket.off("close", onDisconnect);
      socket.off("error", onDisconnect);
      throw error;
    }
  }

  private trackedText(room: Room, filePath: string): Y.Text {
    const text = room.doc.getText(typeName(filePath));
    if (room.textObservers.has(filePath)) return text;
    // Initialize observedContent before attaching the observer so the very first
    // mutation on a newly created or moved empty file sees its true pre-edit
    // baseline instead of post-mutation text.toString().
    room.observedContent.set(filePath, text.toString());
    room.observedHash.delete(filePath);
    const observer = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
      const before = room.observedContent.get(filePath) ?? "";
      const after = text.toString();
      if (transaction.origin === DISK_ORIGIN || transaction.origin === HTTP_ORIGIN || transaction.origin === META_ORIGIN) {
        // Non-collaborative mutations deliberately reset the source chain.
        // They are represented by recovery snapshots, not by a guessed user
        // edit record; keeping this mirror current prevents later edits from
        // being mapped across such a replacement.
        room.observedContent.set(filePath, after);
        if (before !== after) room.observedHash.delete(filePath);
        room.pendingCommentEdits.delete(filePath);
        if (transaction.origin === HTTP_ORIGIN) room.pendingCommentSources.delete(filePath);
        return;
      }
      if (!room.allowedPaths.has(filePath)) {
        // A client can still have the old Y.Text bound briefly after another
        // session deletes or moves a file. Correct any late update immediately;
        // otherwise the editor would appear writable even though the content
        // can no longer be persisted to a source path.
        room.doc.transact(() => replaceText(text, ""), DISK_ORIGIN);
        return;
      }
      let nextHash: string | undefined;
      if (isConnectionOrigin(transaction.origin) && before !== after) {
        const connection = transaction.origin;
        nextHash = this.recordEditStep(room, filePath, connection.user.id, event, before, after, this.activeFormatLease(room, filePath)?.connection === connection);
      }
      if (isExternalOrigin(transaction.origin) && transaction.origin.externalUserId && before !== after) {
        nextHash = this.recordEditStep(room, filePath, transaction.origin.externalUserId, event, before, after, false, transaction.origin.agent === true);
      }
      if (before !== after) {
        const edits: SourceCommentEdit[] = [];
        let offset = 0;
        let pending: SourceCommentEdit | null = null;
        for (const delta of event.delta) {
          if (delta.retain) {
            if (pending) edits.push(pending);
            pending = null;
            offset += delta.retain;
          } else if (delta.delete || typeof delta.insert === "string") {
            pending ??= { from: offset, to: offset, insert: "", insertLength: 0,
              inferred: isExternalOrigin(transaction.origin) && transaction.origin.exact !== true };
            if (delta.delete) { offset += delta.delete; pending.to = offset; }
            if (typeof delta.insert === "string") {
              pending.insert += delta.insert;
              pending.insertLength += delta.insert.length;
            }
          }
        }
        if (pending) edits.push(pending);
        const batches = room.pendingCommentEdits.get(filePath) ?? [];
        batches.push(edits);
        room.pendingCommentEdits.set(filePath, batches);
      }
      room.observedContent.set(filePath, after);
      if (nextHash !== undefined) room.observedHash.set(filePath, nextHash);
      else if (before !== after) room.observedHash.delete(filePath);
      room.dirtyPaths.add(filePath);
    };
    text.observe(observer);
    room.textObservers.set(filePath, observer);
    return text;
  }

  /**
   * Keep live collaborative changes in short, author-isolated segments. The
   * segment is only handed to the history service after `flushRoom()` has
   * made the matching source content durable.
   */
  private recordEditStep(
    room: Room,
    filePath: string,
    authorId: string,
    event: Y.YTextEvent,
    before: string,
    after: string,
    formatted = false,
    hasAgent = false
  ): string | undefined {
    const spans = editSpansFromYDelta(event.delta, before, after);
    if (!spans.length) return undefined;
    const createdAt = new Date().toISOString();
    const kind: EditHistorySegmentInput["kind"] = formatted ? "format" : "edit";
    const beforeHash = room.observedHash.get(filePath) ?? hashText(before);
    const afterHash = hashText(after);
    const step: EditHistoryStep = {
      beforeHash,
      afterHash,
      createdAt,
      spans
    };
    const previous = room.pendingEditSegments.at(-1);
    const previousTime = previous ? Date.parse(previous.updatedAt) : Number.NaN;
    if (previous
      && previous.filePath === filePath
      && previous.authorId === authorId
      && previous.kind === kind
      // Agent and direct edits by the same user stay in separate segments.
      && Boolean(previous.hasAgent) === hasAgent
      && previous.afterHash === step.beforeHash
      && Number.isFinite(previousTime)
      && Date.parse(createdAt) - previousTime <= EDIT_SEGMENT_IDLE_MS) {
      previous.steps.push(step);
      previous.afterHash = step.afterHash;
      previous.updatedAt = createdAt;
      return afterHash;
    }
    room.pendingEditSegments.push({
      filePath,
      authorId,
      kind,
      ...(hasAgent ? { hasAgent: true } : {}),
      beforeHash: step.beforeHash,
      afterHash: step.afterHash,
      createdAt,
      updatedAt: createdAt,
      steps: [step]
    });
    return afterHash;
  }

  private handleMessage(room: Room, connection: Connection, bytes: Uint8Array): void {
    if (!room.connections.has(connection)) return;
    const refreshedUser = this.userByIdStatement.get(connection.user.id);
    if (!refreshedUser || refreshedUser.disabled || refreshedUser.must_change_password
      || !this.activeSessionStatement.get(connection.session.id, refreshedUser.id, new Date().toISOString())) {
      connection.socket.close(1008, "Project access revoked");
      this.disconnect(room, connection);
      return;
    }
    connection.user = refreshedUser;
    const current = this.lookupProjectAccess(room.projectId, refreshedUser);
    if (!current) {
      connection.socket.close(1008, "Project access revoked");
      this.disconnect(room, connection);
      return;
    }
    const decoder = decoding.createDecoder(bytes);
    const messageType = decoding.readVarUint(decoder);
    if (room.maintenanceReason && messageType !== MESSAGE_PROTOCOL && messageType !== MESSAGE_QUERY_AWARENESS) {
      return;
    }
    if (messageType === MESSAGE_PROTOCOL) {
      const epoch = decoding.readVarString(decoder);
      const clientProtocolVersion = decoding.hasContent(decoder)
        ? decoding.readVarUint(decoder)
        : null;
      if (epoch !== room.epoch) {
        connection.socket.close(4001, "Collaboration state changed; reload required");
        return;
      }
      // A pre-versioning client cannot safely decode the durable FLUSH
      // response introduced in the previous release. Send a protocol marker
      // that deliberately differs from the room epoch; the existing client
      // handler treats it as a state change and reloads before it can edit.
      // New clients append their version to the otherwise-compatible handshake.
      if (clientProtocolVersion !== COLLABORATION_PROTOCOL_VERSION) {
        send(connection.socket, protocolMessage(`${room.epoch}:reload`));
        connection.socket.close(4001, "Collaboration protocol upgrade required");
        return;
      }
      if (!connection.protocolVerified) {
        connection.protocolVerified = true;
        connection.wantsAgentReview = decoding.hasContent(decoder) && decoding.readVarUint(decoder) === 1;
        if (connection.protocolTimer) clearTimeout(connection.protocolTimer);
        connection.protocolTimer = null;
        this.sanitizeCompileStates(room);
        // Access may have changed between fetching the project and opening
        // this socket. Publish current access before sending the Yjs state.
        send(connection.socket, permissionMessage(refreshedUser.id, current.permission));
        connection.wantsMetadata = decoding.hasContent(decoder) && decoding.readVarUint(decoder) === 1;
        if (connection.wantsMetadata) {
          // Compile states follow separately with database-only runs included.
          const cursor = decoding.hasContent(decoder) ? decoding.readVarString(decoder) : "";
          const keys = EPHEMERAL_META_KEYS.filter((key) => key !== "compileStates");
          send(connection.socket, metadataMessage(room, keys, this.undoSnapshot(room.projectId, cursor)));
        }
        this.sendSyncStep1(room, connection.socket);
        this.sendCompileStates(room, connection.socket);
        this.sendAwareness(room, connection.socket);
        this.sendFormatLeaseStates(room, connection);
      }
      return;
    }
    if (!connection.protocolVerified) return;
    if (messageType === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      const syncType = decoding.readVarUint(decoder);
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        syncProtocol.readSyncStep1(decoder, encoder, room.doc);
      } else if (syncType === syncProtocol.messageYjsSyncStep2) {
        // Read-only browsers may still carry a stale IndexedDB document. Do
        // not apply their source updates, but always send the authoritative
        // ephemeral compile state back to them.
        if (canEdit(current)) {
          this.applyClientSyncUpdate(room, connection, () => syncProtocol.readSyncStep2(decoder, room.doc, connection));
        }
        if (!connection.wantsMetadata && this.historyWarnings.has(room.projectId)) {
          room.doc.transact(() => room.meta.set("historyWarning", true), META_ORIGIN);
        }
        this.sanitizeCompileStates(room);
        this.sendCompileStates(room, connection.socket);
      } else if (canEdit(current)) {
        if (syncType === syncProtocol.messageYjsUpdate) {
          this.applyClientSyncUpdate(room, connection, () => syncProtocol.readUpdate(decoder, room.doc, connection));
        }
      }
      if (encoding.length(encoder) > 1) send(connection.socket, encoding.toUint8Array(encoder));
      return;
    }
    if (messageType === MESSAGE_QUERY_AWARENESS) {
      this.sendAwareness(room, connection.socket);
      return;
    }
    if (messageType === MESSAGE_FLUSH) {
      const requestId = decoding.readVarString(decoder).slice(0, 128);
      if (!canEdit(current)) return;
      if (this.hasSnapshotBarrier(room)) {
        // Do not report the intentionally deferred flush as a failure. The
        // request is completed by endSnapshotBarrier() after the source tree
        // is released and the pending edits have been persisted.
        room.pendingFlushes.push({ connection, requestId });
        room.snapshotFlushPending = this.roomNeedsRetrySave(room) || room.rejectedPaths.size > 0 || room.snapshotFlushPending;
        return;
      }
      let receipt: CollaborationSaveReceipt;
      try {
        receipt = this.flushRoom(room);
      } catch {
        receipt = this.currentReceipt(room, false, [...room.dirtyPaths, ...room.rejectedPaths]);
        room.rejectedPaths.clear();
      }
      this.sendFlushReceipt(connection, requestId, receipt);
      return;
    }
    if (messageType === MESSAGE_FORMAT_LEASE) {
      this.handleFormatLeaseMessage(room, connection, decoder, current);
      return;
    }
    if (messageType !== MESSAGE_AWARENESS) return;
    const update = decoding.readVarUint8Array(decoder);
    const clientIds = awarenessClientIds(update);
    if (clientIds.length !== 1) return;
    const clientId = clientIds[0];
    const owner = room.awarenessOwners.get(clientId);
    if ((connection.awarenessClientId !== null && connection.awarenessClientId !== clientId) || (owner && owner !== connection)) return;
    connection.awarenessClientId = clientId;
    const [color, colorLight] = COLORS[Math.abs(clientId) % COLORS.length];
    const sanitized = modifyAwarenessUpdate(update, (state) => state === null ? null : {
      cursor: state && typeof state === "object" ? state.cursor ?? null : null,
      filePath: state && typeof state.filePath === "string" ? state.filePath.slice(0, 1024) : "",
      user: {
        id: connection.user.id,
        username: connection.user.username,
        name: connection.user.display_name,
        avatarStyle: connection.user.avatar_style ?? null,
        color,
        colorLight,
        permission: current.permission,
        sessionId: String(clientId)
      }
    });
    applyAwarenessUpdate(room.awareness, sanitized, connection);
  }

  /**
   * Apply a client Yjs sync/update packet while keeping `texlite:meta` strictly
   * server-authored. A reconnecting browser with an older IndexedDB cache can
   * replay obsolete `filesEvent`, `historyWarning`, compile states, or revision
   * markers after a cold room restart; restore the authoritative map before any
   * peer sees the update and send the corrective update back to the sender.
   */
  private applyClientSyncUpdate(room: Room, connection: Connection, apply: () => void): void {
    const authoritativeMeta = room.meta.size > 0 ? new Map<string, unknown>(room.meta.entries()) : null;
    const activeSync: ActiveClientSync = {
      connection,
      metaTouched: false,
      nonMetaTouched: false,
      allUpdates: [],
      serverCorrections: []
    };
    room.activeClientSync = activeSync;
    let applied = false;
    try {
      apply();
      applied = true;
    } finally {
      if (activeSync.metaTouched) {
        room.doc.transact(() => {
          for (const key of [...room.meta.keys()]) {
            if (!authoritativeMeta?.has(key)) room.meta.delete(key);
          }
          if (authoritativeMeta) {
            for (const [key, value] of authoritativeMeta) {
              if (!room.meta.has(key) || room.meta.get(key) !== value) {
                room.meta.set(key, value);
              }
            }
          }
        }, META_ORIGIN);
      }
      room.activeClientSync = null;
    }
    if (!applied || !activeSync.metaTouched) return;
    if (activeSync.serverCorrections.length > 0) {
      const correction = activeSync.serverCorrections.length === 1
        ? activeSync.serverCorrections[0]
        : Y.mergeUpdates(activeSync.serverCorrections);
      send(connection.socket, syncUpdateMessage(correction));
    }
    if (room.connections.size > 1 && activeSync.allUpdates.length > 0) {
      const broadcastUpdate = activeSync.allUpdates.length === 1
        ? activeSync.allUpdates[0]
        : Y.mergeUpdates(activeSync.allUpdates);
      this.broadcast(room, syncUpdateMessage(broadcastUpdate), connection);
    }
  }

  private disconnect(room: Room, connection: Connection): void {
    if (!room.connections.delete(connection)) return;
    this.releaseFormatLeasesForConnection(room, connection);
    room.pendingFlushes = room.pendingFlushes.filter((pending) => pending.connection !== connection);
    if (connection.protocolTimer) clearTimeout(connection.protocolTimer);
    if (connection.sessionTimer) clearTimeout(connection.sessionTimer);
    connection.protocolTimer = null;
    if (connection.awarenessClientId !== null) {
      removeAwarenessStates(room.awareness, [connection.awarenessClientId], connection);
      room.awarenessOwners.delete(connection.awarenessClientId);
    }
    this.scheduleRoomCleanup(room);
  }

  private sendSyncStep1(room: Room, socket: WebSocket): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, room.doc);
    send(socket, encoding.toUint8Array(encoder));
  }

  private sendAwareness(room: Room, socket: WebSocket): void {
    const clients = [...room.awareness.getStates().keys()];
    if (clients.length) send(socket, awarenessMessage(encodeAwarenessUpdate(room.awareness, clients)));
  }

  private broadcast(room: Room, message: Uint8Array, except: Connection | null): void {
    const now = Date.now();
    for (const connection of room.connections) {
      if (connection !== except && connection.session.expiresAt > now) send(connection.socket, message);
    }
  }

  /**
   * Serialize access to one source file while a browser-side formatter is
   * calculating and applying its replacement. This is intentionally an
   * in-memory room primitive: the lease is advisory to the live collaboration
   * room, while the Yjs update + flush ordering remains the authoritative
   * durability boundary. A disconnected holder can never keep a lease alive.
   */
  private handleFormatLeaseMessage(
    room: Room,
    connection: Connection,
    decoder: decoding.Decoder,
    currentProject: CollaborationProjectAccess
  ): void {
    const operation = decoding.hasContent(decoder) ? decoding.readVarString(decoder).slice(0, 16) : "";
    const requestId = decoding.hasContent(decoder) ? decoding.readVarString(decoder).slice(0, 128) : "";
    const rawPath = decoding.hasContent(decoder) ? decoding.readVarString(decoder) : "";
    const token = decoding.hasContent(decoder) ? decoding.readVarString(decoder).slice(0, 128) : "";
    let filePath: string;
    try {
      filePath = safeRelativePath(rawPath);
    } catch {
      this.sendFormatLeaseResponse(connection, "denied", requestId, rawPath, "invalid path");
      return;
    }
    if (!requestId || !isCollaborativeTextFile(filePath) || !room.allowedPaths.has(filePath)) {
      this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "file is not format-able");
      return;
    }
    if (!canEdit(currentProject)) {
      this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "write permission is required");
      return;
    }
    if (operation === "acquire") {
      const current = this.activeFormatLease(room, filePath);
      if (!current) {
        // Expiring a lease may have immediately granted the next queued
        // request. Do not overwrite that grant with this new request.
        if (room.formatLeases.has(filePath)) {
          const waiters = room.formatLeaseWaiters.get(filePath) ?? [];
          if (waiters.length >= MAX_FORMAT_LEASE_WAITERS) {
            this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "too many formatters are waiting");
            return;
          }
          waiters.push({ path: filePath, requestId, connection });
          room.formatLeaseWaiters.set(filePath, waiters);
          return;
        }
        this.grantFormatLease(room, { path: filePath, requestId, connection });
        return;
      }
      if (current.connection === connection) {
        this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "this session already holds the lease");
        return;
      }
      const waiters = room.formatLeaseWaiters.get(filePath) ?? [];
      if (waiters.some((waiter) => waiter.connection === connection && waiter.requestId === requestId)) return;
      if (waiters.length >= MAX_FORMAT_LEASE_WAITERS) {
        this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "too many formatters are waiting");
        return;
      }
      waiters.push({ path: filePath, requestId, connection });
      room.formatLeaseWaiters.set(filePath, waiters);
      return;
    }
    if (operation === "renew") {
      const lease = this.activeFormatLease(room, filePath);
      if (!lease || lease.connection !== connection || lease.token !== token) {
        this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "format lease is no longer valid");
        return;
      }
      this.extendFormatLease(room, lease);
      this.sendFormatLeaseResponse(connection, "renewed", requestId, filePath, "", lease.expiresAt, lease.token);
      this.broadcastFormatLeaseState(room, lease);
      return;
    }
    if (operation === "release") {
      const lease = this.activeFormatLease(room, filePath);
      if (!lease || lease.connection !== connection || lease.token !== token) {
        this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "format lease is no longer valid");
        return;
      }
      this.releaseFormatLease(room, lease);
      this.sendFormatLeaseResponse(connection, "released", requestId, filePath);
      return;
    }
    if (operation === "cancel") {
      const waiters = room.formatLeaseWaiters.get(filePath) ?? [];
      const remaining = waiters.filter((waiter) => !(waiter.connection === connection && waiter.requestId === requestId));
      if (remaining.length) room.formatLeaseWaiters.set(filePath, remaining);
      else room.formatLeaseWaiters.delete(filePath);
      // A timeout may race with the server granting the request. In that
      // window the request is no longer in the waiter queue, so also revoke a
      // matching active lease instead of leaving it until the TTL expires.
      const active = this.activeFormatLease(room, filePath);
      if (active?.connection === connection && active.requestId === requestId) {
        this.releaseFormatLease(room, active);
      }
      this.sendFormatLeaseResponse(connection, "released", requestId, filePath);
      return;
    }
    this.sendFormatLeaseResponse(connection, "denied", requestId, filePath, "unknown format lease operation");
  }

  private activeFormatLease(room: Room, filePath: string): FormatLease | null {
    const lease = room.formatLeases.get(filePath);
    if (!lease) return null;
    if (lease.expiresAt > Date.now()) return lease;
    this.releaseFormatLease(room, lease);
    return null;
  }

  private grantFormatLease(room: Room, waiter: FormatLeaseWaiter): boolean {
    if (!room.connections.has(waiter.connection) || waiter.connection.socket.readyState !== WebSocket.OPEN) return false;
    const lease: FormatLease = {
      path: waiter.path,
      token: randomUUID(),
      requestId: waiter.requestId,
      connection: waiter.connection,
      expiresAt: Date.now() + FORMAT_LEASE_TTL_MS,
      timer: setTimeout(() => this.expireFormatLease(room, waiter.path), FORMAT_LEASE_TTL_MS + 25)
    };
    room.formatLeases.set(waiter.path, lease);
    this.sendFormatLeaseResponse(waiter.connection, "grant", waiter.requestId, lease.path, "", lease.expiresAt, lease.token);
    this.broadcastFormatLeaseState(room, lease);
    return true;
  }

  private extendFormatLease(room: Room, lease: FormatLease): void {
    clearTimeout(lease.timer);
    lease.expiresAt = Date.now() + FORMAT_LEASE_TTL_MS;
    lease.timer = setTimeout(() => this.expireFormatLease(room, lease.path), FORMAT_LEASE_TTL_MS + 25);
  }

  private expireFormatLease(room: Room, filePath: string): void {
    const lease = room.formatLeases.get(filePath);
    if (!lease) return;
    if (lease.expiresAt > Date.now()) {
      lease.timer = setTimeout(() => this.expireFormatLease(room, filePath), lease.expiresAt - Date.now() + 25);
      return;
    }
    this.releaseFormatLease(room, lease);
  }

  private releaseFormatLease(room: Room, lease: FormatLease): void {
    if (room.formatLeases.get(lease.path) !== lease) return;
    clearTimeout(lease.timer);
    room.formatLeases.delete(lease.path);
    this.broadcastFormatLeaseState(room, null, lease.path);
    this.grantNextFormatLease(room, lease.path);
  }

  private grantNextFormatLease(room: Room, filePath: string): void {
    if (room.formatLeases.has(filePath)) return;
    const waiters = room.formatLeaseWaiters.get(filePath);
    if (!waiters?.length) {
      room.formatLeaseWaiters.delete(filePath);
      return;
    }
    while (waiters.length) {
      const waiter = waiters.shift()!;
      if (!room.connections.has(waiter.connection) || waiter.connection.socket.readyState !== WebSocket.OPEN) continue;
      // Keep all later requests in the room queue while the first valid
      // waiter owns the lease. The previous implementation deleted the map
      // before granting and silently dropped every later waiter.
      if (waiters.length) room.formatLeaseWaiters.set(filePath, waiters);
      else room.formatLeaseWaiters.delete(filePath);
      if (this.grantFormatLease(room, waiter)) return;
    }
    room.formatLeaseWaiters.delete(filePath);
  }

  private releaseFormatLeasesForConnection(room: Room, connection: Connection): void {
    const pathsToGrant = new Set<string>();
    for (const [filePath, lease] of room.formatLeases) {
      if (lease.connection !== connection) continue;
      pathsToGrant.add(filePath);
      clearTimeout(lease.timer);
      room.formatLeases.delete(filePath);
      this.broadcastFormatLeaseState(room, null, filePath);
    }
    for (const [filePath, waiters] of room.formatLeaseWaiters) {
      const remaining = waiters.filter((waiter) => waiter.connection !== connection);
      if (remaining.length) room.formatLeaseWaiters.set(filePath, remaining);
      else room.formatLeaseWaiters.delete(filePath);
    }
    for (const filePath of pathsToGrant) this.grantNextFormatLease(room, filePath);
  }

  private sendFormatLeaseResponse(
    connection: Connection,
    status: "grant" | "renewed" | "released" | "denied",
    requestId: string,
    filePath: string,
    reason = "",
    expiresAt = 0,
    token = ""
  ): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FORMAT_LEASE);
    encoding.writeVarString(encoder, status);
    encoding.writeVarString(encoder, requestId);
    encoding.writeVarString(encoder, filePath);
    encoding.writeVarString(encoder, token);
    encoding.writeVarString(encoder, expiresAt > 0 ? String(expiresAt) : "");
    encoding.writeVarString(encoder, reason.slice(0, 256));
    send(connection.socket, encoding.toUint8Array(encoder));
  }

  private broadcastFormatLeaseState(room: Room, lease: FormatLease | null, filePath = lease?.path ?? ""): void {
    this.broadcast(room, formatLeaseStateMessage(lease, filePath), null);
  }

  private sendFormatLeaseStates(room: Room, connection: Connection): void {
    for (const lease of room.formatLeases.values()) {
      if (lease.expiresAt > Date.now()) send(connection.socket, formatLeaseStateMessage(lease, lease.path));
    }
  }

  private hasSnapshotBarrier(room: Room): boolean {
    return room.snapshotBarrierDepth > 0 || (this.snapshotBarriers.get(room.projectId) ?? 0) > 0;
  }

  private roomNeedsFlush(room: Room): boolean {
    return this.roomNeedsRetrySave(room)
      || room.rejectedPaths.size > 0
      || hasPendingSuggestionApplication(this.db, room.projectId);
  }

  private roomNeedsRetrySave(room: Room): boolean {
    return roomHasPendingChanges(room)
      || room.discardedSuggestionPaths.size > 0
      || room.pendingProjectMetadata !== null
      || room.pendingPersistEvents.length > 0;
  }

  private roomNeedsRetention(room: Room): boolean {
    return room.connections.size > 0
      || this.hasSnapshotBarrier(room)
      || room.snapshotFlushPending
      || room.stateDirty
      || room.rejectedPaths.size > 0
      || this.roomNeedsRetrySave(room);
  }

  private scheduleRoomCleanup(room: Room): void {
    if (this.closed || this.rooms.get(room.projectId) !== room) return;
    if (this.hasSnapshotBarrier(room)) return;
    if (room.connections.size === 0 && !room.cleanupTimer) {
      room.cleanupTimer = setTimeout(() => {
        room.cleanupTimer = null;
        this.destroyRoom(room, !this.maintenanceProjects.has(room.projectId) && !room.maintenanceReason);
      }, ROOM_IDLE_MS);
    }
  }

  private clearSaveTimers(room: Room): void {
    if (room.saveTimer) clearTimeout(room.saveTimer);
    if (room.saveMaxWaitTimer) clearTimeout(room.saveMaxWaitTimer);
    room.saveTimer = null;
    room.saveMaxWaitTimer = null;
  }

  private clearStateSaveTimers(room: Room): void {
    if (room.stateSaveTimer) clearTimeout(room.stateSaveTimer);
    if (room.stateSaveMaxWaitTimer) clearTimeout(room.stateSaveMaxWaitTimer);
    room.stateSaveTimer = null;
    room.stateSaveMaxWaitTimer = null;
  }

  private scheduleSave(room: Room): void {
    if (this.closed) return;
    room.saveRetryCount = 0;
    if (room.saveTimer) clearTimeout(room.saveTimer);
    room.saveTimer = setTimeout(() => this.runScheduledSave(room), SAVE_DELAY_MS);
    if (!room.saveMaxWaitTimer) {
      room.saveMaxWaitTimer = setTimeout(() => this.runScheduledSave(room), SAVE_MAX_WAIT_MS);
    }
  }

  private scheduleSaveRetry(room: Room): void {
    if (this.closed || this.hasSnapshotBarrier(room)) return;
    this.clearSaveTimers(room);
    const delay = Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_BASE_MS * (2 ** Math.min(room.saveRetryCount, 4)));
    room.saveRetryCount = Math.min(room.saveRetryCount + 1, 4);
    room.saveTimer = setTimeout(() => this.runScheduledSave(room), delay);
  }

  private runScheduledSave(room: Room): void {
    this.clearSaveTimers(room);
    if (this.closed || this.rooms.get(room.projectId) !== room) return;
    try {
      this.flushRoom(room);
    } catch {
      room.rejectedPaths.clear();
    }
  }

  private scheduleStateSave(room: Room): void {
    room.stateDirty = true;
    if (this.closed) return;
    room.stateSaveRetryCount = 0;
    if (room.stateSaveTimer) clearTimeout(room.stateSaveTimer);
    room.stateSaveTimer = setTimeout(() => this.runScheduledStateSave(room), STATE_SAVE_DELAY_MS);
    if (!room.stateSaveMaxWaitTimer) {
      room.stateSaveMaxWaitTimer = setTimeout(() => this.runScheduledStateSave(room), STATE_SAVE_MAX_WAIT_MS);
    }
  }

  private scheduleStateSaveRetry(room: Room): void {
    if (this.closed) return;
    this.clearStateSaveTimers(room);
    const delay = Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_BASE_MS * (2 ** Math.min(room.stateSaveRetryCount, 4)));
    room.stateSaveRetryCount = Math.min(room.stateSaveRetryCount + 1, 4);
    room.stateSaveTimer = setTimeout(() => this.runScheduledStateSave(room), delay);
  }

  private runScheduledStateSave(room: Room): void {
    this.clearStateSaveTimers(room);
    if (this.closed || this.rooms.get(room.projectId) !== room) return;
    try {
      this.persistRoomState(room);
    } catch {
      if (this.closed || this.rooms.get(room.projectId) !== room) return;
      if (room.stateDirty || room.discardedSuggestionPaths.size > 0) this.scheduleStateSaveRetry(room);
    }
  }

  private persistRoomState(room: Room, overrides?: readonly DiskOverride[], skipOversizeCheck = false): void {
    if (!skipOversizeCheck) this.rejectOversizedTexts(room);
    this.clearStateSaveTimers(room);
    if (room.discardedSuggestionPaths.size > 0) {
      // Roll back invalidated suggestion journals BEFORE overwriting
      // collaboration.bin so a later DB error cannot lose the discard state.
      if (discardPendingSuggestionApplications(this.db, room.projectId, room.discardedSuggestionPaths)) {
        this.signalComments(room.projectId);
      }
      room.discardedSuggestionPaths.clear();
    }
    if (!room.stateDirty) {
      room.stateSaveRetryCount = 0;
      return;
    }
    if (overrides?.length) this.recordDiskOverrides(room.projectId, overrides);
    writeCollaborationStateAtomic(collaborationStatePath(this.config, room.projectId), Y.encodeStateAsUpdate(room.doc));
    room.stateDirty = false;
    room.stateSaveRetryCount = 0;
    this.clearRecoveryRecords(room.projectId);
  }

  private loadDiskOverrides(projectId: string): DiskOverride[] {
    return this.selectDiskOverridesStatement.all(projectId).map((row) => ({
      filePath: row.file_path,
      isPrefix: row.is_prefix === 1
    }));
  }

  private recordDiskOverrides(projectId: string, overrides: readonly DiskOverride[]): void {
    if (!overrides.length || !this.projectExistsStatement.get(projectId)) return;
    this.db.transaction(() => {
      for (const entry of overrides) {
        this.insertDiskOverrideStatement.run(projectId, entry.filePath, entry.isPrefix ? 1 : 0);
      }
    })();
  }

  private clearRecoveryRecords(projectId: string): void {
    if (this.pendingMoveStatement.get(projectId)) {
      this.db.prepare("DELETE FROM collaboration_pending_moves WHERE project_id = ?").run(projectId);
    }
    if (this.hasDiskOverridesStatement.get(projectId)) this.clearDiskOverridesStatement.run(projectId);
  }

  private reconcileDiskOverridesIntoDoc(
    projectId: string,
    doc: Y.Doc,
    existingOverrides: readonly DiskOverride[],
    handledByCurrentOp: readonly DiskOverride[]
  ): boolean {
    const targets: Array<{ filePath: string; content: string }> = [];
    for (const name of doc.share.keys()) {
      if (!name.startsWith(SOURCE_PREFIX)) continue;
      const filePath = name.slice(SOURCE_PREFIX.length);
      if (!matchesDiskOverride(existingOverrides, filePath)) continue;
      if (matchesDiskOverride(handledByCurrentOp, filePath)) continue;
      targets.push({ filePath, content: this.readCollaborativeDiskText(projectId, filePath) ?? "" });
    }
    if (!targets.length) return false;
    let changed = false;
    doc.transact(() => {
      for (const target of targets) {
        if (replaceText(doc.getText(typeName(target.filePath)), target.content)) changed = true;
      }
    }, HTTP_ORIGIN);
    return changed;
  }

  /**
   * Keep an unloaded project's persisted Yjs snapshot aligned with cold-room
   * HTTP or external source mutations so the next room load cannot treat stale
   * collaboration.bin entries as unsaved edits and revert newer disk files.
   */
  private preparePersistedStatePatch(
    projectId: string,
    overrides: readonly DiskOverride[],
    mutate: (doc: Y.Doc, existingOverrides: readonly DiskOverride[]) => boolean,
    moving = false
  ): () => void {
    const target = collaborationStatePath(this.config, projectId);
    // A move can still roll back its filesystem rename and database transaction.
    // Other writes have already committed and must be protected even if reading fails.
    let persistedState: Buffer;
    try {
      persistedState = fs.readFileSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!moving) this.recordDiskOverrides(projectId, overrides);
        throw error;
      }
      this.clearRecoveryRecords(projectId);
      return () => {};
    }
    if (!moving) this.recordDiskOverrides(projectId, overrides);
    const doc = new Y.Doc();
    try {
      const legacyState = !persistedState.subarray(0, STATE_FORMAT.length).equals(STATE_FORMAT);
      try {
        Y.applyUpdate(doc, collaborationStateUpdate(persistedState), DISK_ORIGIN);
      } catch {
        // Corrupt persisted state cannot be patched. Remove it and rotate the
        // epoch so the next load starts cleanly from disk, unless a pending
        // suggestion journal still needs recovery to report the gap.
        if (!hasPendingSuggestionApplication(this.db, projectId)) {
          fs.rmSync(target, { force: true });
          fs.rmSync(collaborationEpochPath(this.config, projectId), { force: true });
          this.clearRecoveryRecords(projectId);
        }
        return () => {};
      }
      const pending = this.pendingMoveStatement.get(projectId);
      if (pending) Y.applyUpdate(doc, pending.move_update, DISK_ORIGIN);
      const deltas: Uint8Array[] = pending ? [pending.move_update] : [];
      if (moving) doc.on("update", (delta: Uint8Array) => deltas.push(delta));
      if (legacyState) {
        doc.transact(() => {
          for (const name of doc.share.keys()) {
            if (!name.startsWith(SOURCE_PREFIX)) continue;
            const text = doc.getText(name);
            if (text.toString().includes("\r")) normalizeRecoveredText(text);
          }
        }, DISK_ORIGIN);
      }
      const existingOverrides = this.loadDiskOverrides(projectId);
      const mutated = mutate(doc, existingOverrides);
      const reconciled = existingOverrides.length > 0
        && this.reconcileDiskOverridesIntoDoc(projectId, doc, existingOverrides, overrides);
      if (!mutated && !reconciled && !pending) {
        this.clearRecoveryRecords(projectId);
        return () => {};
      }
      if (moving) {
        // Yjs updates replay idempotently even if the process stops after rename
        // but before journal cleanup. Collapse chained moves into one delta.
        const update = Buffer.from(Y.mergeUpdates(deltas));
        this.db.transaction(() => {
          this.db.prepare("INSERT OR REPLACE INTO collaboration_pending_moves (project_id, move_update) VALUES (?, ?)")
            .run(projectId, update);
          this.clearDiskOverridesStatement.run(projectId);
        })();
      }
      const state = Y.encodeStateAsUpdate(doc);
      return () => {
        writeCollaborationStateAtomic(target, state);
        this.clearRecoveryRecords(projectId);
      };
    } finally {
      doc.destroy();
    }
  }

  private movePersistedPaths(
    projectId: string,
    doc: Y.Doc,
    source: string,
    destination: string,
    existingOverrides: readonly DiskOverride[]
  ): boolean {
    const moved: Array<{ oldPath: string; nextPath: string; content: string }> = [];
    const movedNextPaths = new Set<string>();
    for (const name of doc.share.keys()) {
      if (!name.startsWith(SOURCE_PREFIX)) continue;
      const oldPath = name.slice(SOURCE_PREFIX.length);
      if (oldPath !== source && !oldPath.startsWith(`${source}/`)) continue;
      const nextPath = oldPath === source ? destination : `${destination}${oldPath.slice(source.length)}`;
      // A non-collaborative source can have a stale shared type or tombstone
      // from an earlier rename. Only disk carries its current contents.
      const diskAuthoritative = !isCollaborativeTextFile(oldPath)
        || matchesDiskOverride(existingOverrides, oldPath) || this.externalSources.has(projectId);
      let content = "";
      if (isCollaborativeTextFile(nextPath)) {
        content = diskAuthoritative
          ? (this.readCollaborativeDiskText(projectId, nextPath) ?? "")
          : doc.getText(name).toString();
      } else if (oldPath === source && !diskAuthoritative) {
        // Direct callers must also flush a draft before retiring its Y.Text.
        const raw = this.readDiskRawText(projectId, nextPath);
        if (raw !== null && editorText(raw) !== doc.getText(name).toString()) throw new SourceFlushError([oldPath]);
      }
      moved.push({ oldPath, nextPath, content });
      movedNextPaths.add(nextPath);
    }
    // A destination path may already carry a tombstone in collaboration.bin
    // from an earlier deletion even when the moved source was never in doc.share.
    const destinationTargets: Array<{ filePath: string; content: string }> = [];
    for (const name of doc.share.keys()) {
      if (!name.startsWith(SOURCE_PREFIX)) continue;
      const filePath = name.slice(SOURCE_PREFIX.length);
      if (filePath !== destination && !filePath.startsWith(`${destination}/`)) continue;
      if (movedNextPaths.has(filePath)) continue;
      destinationTargets.push({ filePath, content: this.readCollaborativeDiskText(projectId, filePath) ?? "" });
    }
    const existingNextPaths = new Set(moved.map((item) => item.nextPath).filter((nextPath) => doc.share.has(typeName(nextPath))));
    if (!moved.length && !destinationTargets.length) return false;
    let changed = false;
    doc.transact(() => {
      for (const item of moved) {
        if (replaceText(doc.getText(typeName(item.oldPath)), "")) changed = true;
      }
      for (const item of moved) {
        const nextName = typeName(item.nextPath);
        if (!isCollaborativeTextFile(item.nextPath)) {
          if (existingNextPaths.has(item.nextPath) && replaceText(doc.getText(nextName), "")) changed = true;
          continue;
        }
        if (item.content || existingNextPaths.has(item.nextPath)) {
          if (replaceText(doc.getText(nextName), item.content)) changed = true;
        } else {
          const disk = this.readCollaborativeDiskText(projectId, item.nextPath);
          if (disk !== null && disk !== "") {
            // Preserve an unsaved empty-file crash draft across a cold rename:
            // Yjs omits brand-new shared types with zero items from updates.
            const nextText = doc.getText(nextName);
            nextText.insert(0, " ");
            nextText.delete(0, 1);
            changed = true;
          }
        }
      }
      for (const target of destinationTargets) {
        if (replaceText(doc.getText(typeName(target.filePath)), target.content)) changed = true;
      }
    }, HTTP_ORIGIN);
    return changed;
  }

  private readDiskRawText(projectId: string, filePath: string): string | null {
    let absolute: string | null;
    try {
      absolute = resolveRecordedSourcePath(this.config, projectId, filePath);
    } catch (error) {
      if (error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
      throw error;
    }
    if (!absolute) return null;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absolute);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxCollaborativeFileBytes(this.config)) return null;
    const bytes = fs.readFileSync(absolute);
    if (!isTextContent(bytes)) return null;
    return bytes.toString("utf8");
  }

  private readCollaborativeDiskText(projectId: string, filePath: string): string | null {
    if (!isCollaborativeTextFile(filePath)) return null;
    const raw = this.readDiskRawText(projectId, filePath);
    return raw === null ? null : editorText(raw);
  }

  private renderRoomDiskText(room: Room, filePath: string, next: string): string {
    const previous = room.persistedContent.get(filePath) ?? "";
    const externalTemplate = room.pendingExternalDiskContent.get(filePath);
    if (externalTemplate && !previous.includes("\r")) {
      return diskText(next, externalTemplate);
    }
    return diskText(next, previous, room.pendingCommentEdits.get(filePath));
  }

  private flushRoom(room: Room): CollaborationSaveReceipt {
    if (this.hasSnapshotBarrier(room)) {
      this.clearSaveTimers(room);
      if (this.roomNeedsFlush(room)) {
        room.snapshotFlushPending = true;
      }
      return this.currentReceipt(room);
    }
    try {
      return this.flushReleasedRoom(room);
    } catch (error) {
      // Project operations can interrupt a pending autosave just like a browser
      // flush. Keep an existing retry deadline, or replace a cancelled timer.
      if (!this.closed && this.rooms.get(room.projectId) === room && !room.saveTimer) {
        if (this.roomNeedsRetrySave(room)) this.scheduleSaveRetry(room);
        else if (room.stateDirty && !room.stateSaveTimer) this.scheduleStateSaveRetry(room);
      }
      throw error;
    }
  }

  private flushReleasedRoom(room: Room): CollaborationSaveReceipt {
    this.externalSources.get(room.projectId)?.beforeFlush([...room.dirtyPaths]);
    const startedAt = performance.now();
    const prepared = new Map<string, PreparedDirtyFile>();
    this.rejectOversizedTexts(room, prepared);
    this.persistRoomState(room, undefined, true);
    this.clearSaveTimers(room);
    let changed = false;
    const changedPaths: string[] = [];
    const sourceFileSizes: PersistedSourceSize[] = [];
    const failedPaths: string[] = [...room.rejectedPaths];
    // State-only saves can reject edits before this flush. A subsequent edit
    // on the same path still needs its history until the write succeeds.
    const finalizedPaths = new Set(failedPaths.filter((path) => !room.dirtyPaths.has(path)));
    const dirtyPaths = [...room.dirtyPaths];
    for (const filePath of dirtyPaths) {
      if (!room.allowedPaths.has(filePath)) {
        room.dirtyPaths.delete(filePath);
        finalizedPaths.add(filePath);
        continue;
      }
      const entry = prepared.get(filePath);
      const next = entry ? entry.next : (room.observedContent.get(filePath) ?? this.trackedText(room, filePath).toString());
      const previous = entry ? entry.previous : (room.persistedContent.get(filePath) ?? "");
      const previousLogical = entry ? entry.previousLogical : editorText(previous);
      if (next === previousLogical) {
        room.dirtyPaths.delete(filePath);
        finalizedPaths.add(filePath);
        continue;
      }
      const output = entry ? entry.output : this.renderRoomDiskText(room, filePath, next);
      const size = entry ? entry.size : Buffer.byteLength(output, "utf8");
      if (size > maxCollaborativeFileBytes(this.config)) {
        failedPaths.push(filePath);
        continue;
      }
      const absolute = resolveSourcePath(this.config, room.projectId, filePath);
      try {
        fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
      } catch {
        failedPaths.push(filePath);
        continue;
      }
      const temporary = `${absolute}.collaboration-${process.pid}-${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, output, { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temporary, absolute);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        failedPaths.push(filePath);
        continue;
      }
      if (!room.pendingCommentSources.has(filePath)) room.pendingCommentSources.set(filePath, previous);
      room.persistedContent.set(filePath, output);
      room.pendingExternalDiskContent.delete(filePath);
      room.dirtyPaths.delete(filePath);
      finalizedPaths.add(filePath);
      changed = true;
      changedPaths.push(filePath);
      if (room.connections.size) {
        try { sourceFileSizes.push({ path: filePath, size, mtimeMs: fs.statSync(absolute).mtimeMs }); }
        catch { /* Size notifications must not affect source durability. */ }
      }
    }
    let commentsUpdated = false;
    for (const [filePath, previous] of room.pendingCommentSources) {
      if (!room.allowedPaths.has(filePath)) {
        room.pendingCommentSources.delete(filePath);
        room.pendingCommentEdits.delete(filePath);
        continue;
      }
      // New edits whose source write failed must not be applied to DB anchors
      // ahead of the durable file. Retain the complete chain for a later retry.
      if (room.dirtyPaths.has(filePath)) continue;
      const next = room.persistedContent.get(filePath)!;
      try { reanchorFileComments(this.db, room.projectId, filePath, previous, next, room.pendingCommentEdits.get(filePath)); }
      catch { failedPaths.push(filePath); continue; }
      room.pendingCommentSources.delete(filePath);
      room.pendingCommentEdits.delete(filePath);
      commentsUpdated = true;
    }
    const persistedPaths = new Set(changedPaths);
    const edits = room.pendingEditSegments.filter((segment) => persistedPaths.has(segment.filePath));
    // A reverted edit or rejected oversized file did not produce a durable
    // source revision, so it must not become a misleading edit-history row.
    if (finalizedPaths.size > 0) {
      for (const filePath of finalizedPaths) {
        if (!room.pendingCommentSources.has(filePath)) room.pendingCommentEdits.delete(filePath);
        room.pendingExternalDiskContent.delete(filePath);
      }
      room.pendingEditSegments = room.pendingEditSegments.filter((segment) => !finalizedPaths.has(segment.filePath));
    }
    if (changed && room.lastModifiedUserId) {
      room.pendingProjectMetadata = { updatedAt: new Date().toISOString(), userId: room.lastModifiedUserId };
    }
    if (changed && this.onPersist) {
      room.pendingPersistEvents.push({
        projectId: room.projectId,
        userId: room.lastModifiedUserId,
        paths: changedPaths,
        edits,
        durationMs: performance.now() - startedAt
      });
    }
    if (commentsUpdated) this.signalComments(room.projectId);
    if (room.pendingProjectMetadata) {
      try {
        // A member can disappear or another operation can touch the project
        // while a save is pending. A newer timestamp supersedes this update
        // but the corresponding history events still need to be delivered.
        const { updatedAt, userId } = room.pendingProjectMetadata;
        this.db.prepare(`UPDATE projects SET updated_at = ?, last_modified_by = (SELECT id FROM users WHERE id = ?)
          WHERE id = ? AND updated_at <= ?`).run(updatedAt, userId, room.projectId, updatedAt);
        room.pendingProjectMetadata = null;
      } catch {
        // Keep metadata and edit-history persistence queued for bounded retry
        // without aborting notifications for source writes that already landed.
      }
    }
    if ((!room.pendingProjectMetadata || this.closed) && room.pendingPersistEvents.length > 0) {
      const pendingEvents = room.pendingPersistEvents.splice(0);
      if (this.onPersist) {
        for (const event of pendingEvents) {
          try { this.onPersist(event); }
          catch { /* Source durability must not depend on optional history bookkeeping. */ }
        }
      }
    }
    const ok = failedPaths.length === 0
      && !roomHasPendingChanges(room)
      && room.pendingProjectMetadata === null
      && room.pendingPersistEvents.length === 0;
    if (ok) {
      if (finishSuggestionApplications(this.db, room.projectId, room.doc, room.discardedSuggestionPaths)) {
        this.signalComments(room.projectId);
      }
      room.discardedSuggestionPaths.clear();
    }
    if (changed) room.persistedRevision += 1;
    if (ok) {
      room.persistedAt = new Date().toISOString();
      room.saveRetryCount = 0;
    } else if (!room.saveTimer && this.roomNeedsRetrySave(room)) {
      // Retry failed source, anchor, or project metadata writes even if the user stops typing.
      this.scheduleSaveRetry(room);
    }
    const receipt = this.currentReceipt(room, ok, [...new Set(failedPaths)]);
    if (changedPaths.length) this.externalSources.get(room.projectId)?.written(changedPaths);
    if (sourceFileSizes.length) {
      // Keep this separate from structural events: autosave must not replace
      // a pending move/delete notification or trigger a full tree reload.
      room.doc.transact(() => room.meta.set("sourceFileSizes", sourceFileSizes), META_ORIGIN);
    }
    room.rejectedPaths.clear();
    return receipt;
  }

  private currentReceipt(room: Room, ok = true, failedPaths: string[] = []): CollaborationSaveReceipt {
    return {
      revision: room.persistedRevision,
      persistedAt: room.persistedAt,
      ok: ok && !roomHasPendingChanges(room) && room.pendingProjectMetadata === null && room.pendingPersistEvents.length === 0,
      failedPaths: [...new Set([...failedPaths, ...room.pendingCommentSources.keys()])]
    };
  }

  private undoSnapshot(projectId: string, cursor: string) {
    const history = this.undoHistory.get(projectId) ?? [{ revision: randomUUID(), path: "" }];
    this.undoHistory.delete(projectId);
    this.undoHistory.set(projectId, history);
    if (this.undoHistory.size > MAX_UNDO_HISTORY_PROJECTS) this.undoHistory.delete(this.undoHistory.keys().next().value!);
    const index = history.findIndex((item) => item.revision === cursor);
    return {
      undoRevision: history[history.length - 1].revision,
      retiredPaths: !cursor ? [] : index < 0 ? null : [...new Set(history.slice(index + 1).map((item) => item.path))]
    };
  }

  private retireUndoPath(projectId: string, path: string): string {
    const revision = randomUUID();
    const history = this.undoHistory.get(projectId);
    if (history) {
      history.push({ revision, path });
      // Retain the cursor immediately preceding the oldest replayable change.
      if (history.length > MAX_RETIRED_PATHS + 1) history.shift();
    }
    return revision;
  }

  private bumpFiles(room: Room, event: Record<string, string>, revision: string = randomUUID()): void {
    room.doc.transact(() => room.meta.set("filesEvent", { ...event, revision }), META_ORIGIN);
  }

  private destroyRoom(room: Room, persist = true): void {
    if (this.rooms.get(room.projectId) !== room) return;
    if (persist) {
      if (!this.closed && (room.connections.size > 0 || this.hasSnapshotBarrier(room))) {
        // Keep active rooms and barrier-protected rooms in memory; disconnect()
        // or endSnapshotBarrier() will flush pending edits and re-arm cleanup.
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
        if (this.hasSnapshotBarrier(room) && (this.roomNeedsRetrySave(room) || room.rejectedPaths.size > 0)) {
          room.snapshotFlushPending = true;
        }
        return;
      }
      try { this.flushRoom(room); }
      catch { try { this.persistRoomState(room); } catch { /* Keep shutdown best-effort. */ } }
      if (this.closed && (room.stateDirty || room.discardedSuggestionPaths.size > 0)) {
        // On shutdown while a snapshot barrier is active, flushRoom() returns
        // without mutating source files; still persist collaboration.bin best-effort.
        try { this.persistRoomState(room); } catch { /* Keep shutdown best-effort. */ }
      }
      if (this.closed && room.pendingPersistEvents.length > 0 && this.onPersist) {
        for (const event of room.pendingPersistEvents.splice(0)) {
          try { this.onPersist(event); } catch { /* Keep shutdown best-effort. */ }
        }
      }
      if (!this.closed && this.roomNeedsRetention(room)) {
        // Idle eviction must not discard dirty edits, CRDT state, anchor baselines,
        // or pending metadata/history retries while transient failures remain.
        if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
        room.cleanupTimer = null;
        if (!this.hasSnapshotBarrier(room) && !room.saveTimer && this.roomNeedsRetrySave(room)) {
          this.scheduleSaveRetry(room);
        }
        if (!room.stateSaveTimer && (room.stateDirty || room.discardedSuggestionPaths.size > 0) && !room.saveTimer) {
          this.scheduleStateSaveRetry(room);
        }
        this.scheduleRoomCleanup(room);
        return;
      }
    }
    this.disposeRoom(room);
    this.rooms.delete(room.projectId);
  }

  private disposeRoom(room: Room): void {
    if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    this.clearSaveTimers(room);
    this.clearStateSaveTimers(room);
    for (const connection of room.connections) {
      if (connection.protocolTimer) clearTimeout(connection.protocolTimer);
      if (connection.sessionTimer) clearTimeout(connection.sessionTimer);
      connection.protocolTimer = null;
    }
    room.connections.clear();
    for (const lease of room.formatLeases.values()) clearTimeout(lease.timer);
    room.formatLeases.clear();
    room.formatLeaseWaiters.clear();
    room.pendingFlushes.splice(0);
    room.pendingProjectMetadata = null;
    room.pendingPersistEvents.splice(0);
    room.pendingExternalDiskContent.clear();
    room.observedHash.clear();
    room.rejectedPaths.clear();
    room.discardedSuggestionPaths.clear();
    room.awarenessOwners.clear();
    for (const [filePath, observer] of room.textObservers) {
      room.doc.getText(typeName(filePath)).unobserve(observer);
    }
    room.awareness.destroy();
    room.doc.destroy();
  }

  private rejectOversizedTexts(room: Room, prepared?: Map<string, PreparedDirtyFile>): string[] {
    const rejected: string[] = [];
    const limit = maxCollaborativeFileBytes(this.config);
    for (const filePath of [...room.dirtyPaths]) {
      if (!room.allowedPaths.has(filePath)) continue;
      const text = this.trackedText(room, filePath);
      const next = room.observedContent.get(filePath) ?? text.toString();
      const previous = room.persistedContent.get(filePath) ?? "";
      const previousLogical = editorText(previous);
      if (next === previousLogical) {
        prepared?.set(filePath, { next, previous, previousLogical, output: previous, size: 0 });
        continue;
      }
      const output = this.renderRoomDiskText(room, filePath, next);
      const size = Buffer.byteLength(output, "utf8");
      if (size <= limit) {
        prepared?.set(filePath, { next, previous, previousLogical, output, size });
        continue;
      }
      room.doc.transact(() => replaceText(text, previousLogical), DISK_ORIGIN);
      room.dirtyPaths.delete(filePath);
      room.pendingExternalDiskContent.delete(filePath);
      if (!room.pendingCommentSources.has(filePath)) room.pendingCommentEdits.delete(filePath);
      room.rejectedPaths.add(filePath);
      room.discardedSuggestionPaths.add(filePath);
      rejected.push(filePath);
    }
    if (rejected.length > 0) {
      const rejectedSet = new Set(rejected);
      room.pendingEditSegments = room.pendingEditSegments.filter((segment) => !rejectedSet.has(segment.filePath));
    }
    return rejected;
  }

  private sendFlushReceipt(connection: Connection, requestId: string, receipt: CollaborationSaveReceipt): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_FLUSH);
    encoding.writeVarString(encoder, requestId);
    encoding.writeVarUint(encoder, receipt.ok ? 1 : 0);
    encoding.writeVarUint(encoder, receipt.revision);
    encoding.writeVarString(encoder, receipt.persistedAt);
    encoding.writeVarUint(encoder, receipt.failedPaths?.length ?? 0);
    for (const failed of receipt.failedPaths ?? []) encoding.writeVarString(encoder, failed);
    send(connection.socket, encoding.toUint8Array(encoder));
  }

  private resolvePendingFlushes(room: Room, receipt: CollaborationSaveReceipt): void {
    const pending = room.pendingFlushes.splice(0);
    for (const request of pending) {
      if (room.connections.has(request.connection)) this.sendFlushReceipt(request.connection, request.requestId, receipt);
    }
  }

  private projectGeneration(projectId: string): number {
    return this.projectGenerations.get(projectId) ?? 0;
  }

  private pendingConnectionKey(projectId: string, generation: number): string {
    return `${projectId}\0${generation}`;
  }

  private invalidateProject(projectId: string): void {
    this.projectGenerations.set(projectId, this.projectGeneration(projectId) + 1);
    this.roomInitializations.delete(projectId);
  }
}

function roomHasPendingChanges(room: Room): boolean {
  return room.dirtyPaths.size > 0 || room.pendingCommentSources.size > 0;
}

export function collaborationStatePath(config: Config, projectId: string): string {
  return path.join(outputRoot(config, projectId), ".texlite", "collaboration.bin");
}

// Older servers decode the first field as a varuint. An overflowing prefix
// makes them rebuild from disk instead of treating editor LF as unsaved edits.
const STATE_FORMAT = Buffer.from([255, 255, 255, 255, 255, 255, 255, 255, 1]);

export function collaborationStateUpdate(state: Buffer): Buffer {
  return state.subarray(0, STATE_FORMAT.length).equals(STATE_FORMAT) ? state.subarray(STATE_FORMAT.length) : state;
}

function writeCollaborationStateAtomic(target: string, state: Uint8Array): void {
  const temporary = `${target}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, Buffer.concat([STATE_FORMAT, state]), { mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function normalizeRecoveredText(text: Y.Text): void {
  const source = text.toString();
  const delta: Array<{ retain: number } | { delete: number } | { insert: string }> = [];
  let start = 0;
  for (const match of source.matchAll(/\r/g)) {
    if (match.index > start) delta.push({ retain: match.index - start });
    delta.push({ delete: 1 });
    if (source[match.index + 1] !== "\n") delta.push({ insert: "\n" });
    start = match.index + 1;
  }
  text.applyDelta(delta);
}

export function collaborationEpochPath(config: Config, projectId: string): string {
  return path.join(outputRoot(config, projectId), ".texlite", "collaboration.epoch");
}

export function maxCollaborativeFileBytes(config: Config): number {
  return Math.min(config.maxUploadBytes, MAX_COLLABORATIVE_FILE_BYTES);
}

export function isCollaborativeTextFile(filePath: string): boolean {
  return isEditableTextFile(filePath) && !isDrawioFile(filePath);
}

function collaborativeEntrySignature(entry: FileEntry): string {
  return `${entry.path}\0${entry.size ?? 0}\0${entry.mtimeMs ?? 0}`;
}

async function collaborationEpochAsync(config: Config, projectId: string, recoveredState: boolean): Promise<string> {
  const target = collaborationEpochPath(config, projectId);
  if (recoveredState) {
    try {
      const existing = (await fs.promises.readFile(target, "utf8")).trim();
      if (new RegExp(`^${COLLABORATION_PROTOCOL_VERSION}:[a-f0-9-]{36}$`, "i").test(existing)) return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Generate a fresh epoch when the previous marker is missing.
    }
  }
  const epoch = `${VERSIONED_EPOCH_PREFIX}${randomUUID()}`;
  const temporary = `${target}.${process.pid}-${randomUUID()}.tmp`;
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await fs.promises.writeFile(temporary, epoch, { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(temporary, target);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
  return epoch;
}

function typeName(filePath: string): string {
  return `${SOURCE_PREFIX}${filePath}`;
}

function replaceText(text: Y.Text, content: string): boolean {
  if (text.toString() === content) return false;
  if (text.length) text.delete(0, text.length);
  if (content) text.insert(0, content);
  return true;
}

/**
 * Turn Y.Text's transaction delta into reversible positional replacements.
 * The history service bounds total storage, not individual replacement text.
 */
function editSpansFromYDelta(delta: readonly unknown[], before: string, after: string): EditHistorySpan[] {
  if (before === after) return [];
  let beforeOffset = 0;
  let afterOffset = 0;
  let invalid = false;
  const spans: EditHistorySpan[] = [];
  let pending: { beforeStart: number; afterStart: number; deleted: string; inserted: string } | null = null;
  const flushPending = () => {
    if (!pending) return;
    const deletedLength = pending.deleted.length;
    const insertedLength = pending.inserted.length;
    if (deletedLength || insertedLength) {
      spans.push(createEditHistorySpan(
        pending.beforeStart, pending.afterStart,
        pending.deleted, pending.inserted
      ));
    }
    pending = null;
  };
  const startPending = () => {
    if (!pending) pending = { beforeStart: beforeOffset, afterStart: afterOffset, deleted: "", inserted: "" };
    return pending;
  };

  for (const raw of delta) {
    if (!raw || typeof raw !== "object") { invalid = true; break; }
    const operation = raw as { retain?: unknown; delete?: unknown; insert?: unknown };
    if (typeof operation.retain === "number" && Number.isInteger(operation.retain) && operation.retain >= 0) {
      flushPending();
      beforeOffset += operation.retain;
      afterOffset += operation.retain;
      continue;
    }
    if (typeof operation.delete === "number" && Number.isInteger(operation.delete) && operation.delete >= 0) {
      const length = operation.delete;
      if (beforeOffset + length > before.length) { invalid = true; break; }
      startPending().deleted += before.slice(beforeOffset, beforeOffset + length);
      beforeOffset += length;
      continue;
    }
    if (typeof operation.insert === "string") {
      startPending().inserted += operation.insert;
      afterOffset += operation.insert.length;
      continue;
    }
    invalid = true;
    break;
  }
  flushPending();
  // Yjs normally emits retains for all unchanged text. Be defensive about
  // omitted trailing retains, then reject anything whose coordinate model does
  // not reconstruct the actual strings.
  const beforeRemaining = before.length - beforeOffset;
  const afterRemaining = after.length - afterOffset;
  if (beforeRemaining === afterRemaining && beforeRemaining >= 0) {
    beforeOffset = before.length;
    afterOffset = after.length;
  }
  if (invalid || beforeOffset !== before.length || afterOffset !== after.length || spans.length > MAX_EDIT_SPANS_PER_STEP) {
    return [wholeDocumentEditSpan(before, after)];
  }
  return spans.length ? spans : [wholeDocumentEditSpan(before, after)];
}

function wholeDocumentEditSpan(before: string, after: string): EditHistorySpan {
  const prefix = commonPrefixLength(before, after);
  const suffix = commonSuffixLength(before, after, prefix);
  return createEditHistorySpan(
    prefix, prefix,
    before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)
  );
}

function commonPrefixLength(left: string, right: string): number {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (index < max && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return index;
}

function commonSuffixLength(left: string, right: string, prefixLength: number): number {
  const max = Math.min(left.length, right.length) - prefixLength;
  let index = 0;
  while (index < max && left.charCodeAt(left.length - 1 - index) === right.charCodeAt(right.length - 1 - index)) index += 1;
  return index;
}

function syncUpdateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function awarenessMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

function permissionMessage(userId: string, permission: "read" | "edit" | "owner" | "revoked"): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_PERMISSION);
  encoding.writeVarString(encoder, userId);
  encoding.writeVarString(encoder, permission);
  return encoding.toUint8Array(encoder);
}

function protocolMessage(epoch: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_PROTOCOL);
  encoding.writeVarString(encoder, epoch);
  return encoding.toUint8Array(encoder);
}

function isConnectionOrigin(origin: unknown): origin is Connection {
  return Boolean(origin && typeof origin === "object" && "socket" in origin);
}

function metadataMessage(room: Room, keys: Iterable<string>, snapshot?: { undoRevision: string; retiredPaths: string[] | null }): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, CollaborationMessageType.Metadata);
  const patch = Object.fromEntries(Array.from(keys, (key) => [key, room.meta.get(key) ?? null]));
  encoding.writeVarString(encoder, JSON.stringify({ ...patch, ...snapshot }));
  return encoding.toUint8Array(encoder);
}

function isWithinMeta(type: Y.AbstractType<Y.YEvent<any>>, meta: Y.AbstractType<Y.YEvent<any>>): boolean {
  let current: Y.AbstractType<Y.YEvent<any>> | null = type;
  while (current) {
    if (current === meta) return true;
    current = current.parent;
  }
  return false;
}

function isExternalOrigin(origin: unknown): origin is { externalUserId: string | null; exact?: boolean; agent?: boolean } {
  return Boolean(origin && typeof origin === "object" && "externalUserId" in origin);
}

function pathAndPrefixOverrides(...paths: string[]): DiskOverride[] {
  const result: DiskOverride[] = [];
  for (const filePath of paths) {
    result.push({ filePath, isPrefix: false }, { filePath, isPrefix: true });
  }
  return result;
}

function matchesDiskOverride(overrides: readonly DiskOverride[], filePath: string): boolean {
  for (const entry of overrides) {
    if (!entry.isPrefix && entry.filePath === filePath) return true;
    if (entry.isPrefix && filePath.startsWith(`${entry.filePath}/`)) return true;
  }
  return false;
}

function isSharedCompileState(mainFile: string, value: unknown): value is SharedCompileState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Partial<SharedCompileState>;
  const requestedBy = state.requestedBy;
  return state.mainFile === mainFile
    && typeof state.runId === "string" && state.runId.length > 0
    && isCollaborationCompileStatus(state.status)
    && (state.status !== "cleaned" || isCollaborationCleanMode(state.cleanMode))
    && (state.stale === undefined || typeof state.stale === "boolean")
    && typeof state.updatedAt === "string"
    && Boolean(requestedBy && typeof requestedBy === "object"
      && typeof requestedBy.id === "string" && typeof requestedBy.username === "string"
      && typeof requestedBy.name === "string");
}

function isCompileStateMap(value: unknown): value is SharedCompileStates {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([mainFile, state]) => isSharedCompileState(mainFile, state));
}

function maintenanceMessage(reason: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_MAINTENANCE);
  encoding.writeVarString(encoder, reason);
  return encoding.toUint8Array(encoder);
}

function formatLeaseStateMessage(lease: FormatLease | null, filePath: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_FORMAT_LEASE);
  encoding.writeVarString(encoder, "state");
  encoding.writeVarString(encoder, "");
  encoding.writeVarString(encoder, filePath);
  encoding.writeVarString(encoder, "");
  encoding.writeVarString(encoder, lease ? String(lease.expiresAt) : "");
  encoding.writeVarString(encoder, "");
  encoding.writeVarString(encoder, lease?.connection.user.id ?? "");
  encoding.writeVarString(encoder, lease?.connection.user.display_name ?? "");
  // Keep the legacy timestamp above so cached clients can still read the
  // packet. New clients time the indicator without comparing wall clocks.
  encoding.writeVarUint(encoder, lease ? Math.max(0, lease.expiresAt - Date.now()) : 0);
  return encoding.toUint8Array(encoder);
}

function awarenessClientIds(update: Uint8Array): number[] {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  const result: number[] = [];
  for (let index = 0; index < count; index += 1) {
    result.push(decoding.readVarUint(decoder));
    decoding.readVarUint(decoder);
    decoding.readVarString(decoder);
  }
  return result;
}

function rawData(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function send(socket: WebSocket, message: Uint8Array): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(message);
}
