// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";
import { clearDocument } from "y-indexeddb";
import { CollaborativeEditBudgetError, ProjectCollaboration, writableDraftAvailability, writableDraftCoveredByFlush } from "../src/client/collaboration";
import { clearCollaborationDraftCache } from "../src/client/collaborationDraftCache";
import type { User } from "../src/client/types";
import { COLLABORATION_PROTOCOL_VERSION, CollaborationMessageType } from "../src/shared/collaborationProtocol";

const cachedDocuments = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock("../src/client/collaborationDraftCache", () => ({
  clearCollaborationDraftCache: vi.fn(async (_persistence, prepare) => prepare())
}));

vi.mock("y-indexeddb", () => ({
  clearDocument: vi.fn(async () => {}),
  IndexeddbPersistence: class {
    readonly destroy = vi.fn(async () => { this.doc.off("update", this.store); });
    private synced?: () => void;
    private readonly store = () => cachedDocuments.set(this.name, Y.encodeStateAsUpdate(this.doc));
    constructor(readonly name: string, private readonly doc: Y.Doc) { doc.on("update", this.store); }
    on(_event: string, listener: () => void) { this.synced = listener; }
    hydrate() {
      const saved = cachedDocuments.get(this.name);
      if (saved) Y.applyUpdate(this.doc, saved);
      this.synced?.();
    }
  }
}));

const user: User = {
  id: "writer", username: "writer", displayName: "Writer", role: "user",
  disabled: false, mustChangePassword: false, canCreateProjects: true, createdAt: ""
};
const epochKey = "texlite:collaboration-epoch:writer:project";
const markerKeys = () => Object.keys(localStorage).filter((key) => key.startsWith("texlite:collaboration-writable:"));
const sessions: ProjectCollaboration[] = [];

function openProject() {
  const session = new ProjectCollaboration("project", user);
  session.setPermission("edit");
  sessions.push(session);
  return session;
}

function receive(session: ProjectCollaboration, type: number, packet: encoding.Encoder) {
  const handler = session.provider.messageHandlers[type];
  handler(encoding.createEncoder(), decoding.createDecoder(encoding.toUint8Array(packet)), session.provider, true, type);
}

function prepareFlush(session: ProjectCollaboration) {
  const send = vi.fn<(bytes: Uint8Array) => void>();
  Object.assign(session.provider, { ws: { readyState: WebSocket.OPEN, send, close() {} }, synced: true });
  const pending = session.flush();
  const bytes = send.mock.lastCall![0];
  const request = decoding.createDecoder(bytes);
  expect(decoding.readVarUint(request)).toBe(CollaborationMessageType.Flush);
  const receipt = encoding.createEncoder();
  encoding.writeVarString(receipt, decoding.readVarString(request));
  encoding.writeVarUint(receipt, 1);
  encoding.writeVarUint(receipt, 2);
  encoding.writeVarString(receipt, "2026-11-22T00:00:00.000Z");
  encoding.writeVarUint(receipt, 0);
  return { pending, acknowledge: () => receive(session, CollaborationMessageType.Flush, receipt) };
}

function deferredDeletion() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
  localStorage.clear();
  sessionStorage.clear();
  cachedDocuments.clear();
  vi.mocked(clearCollaborationDraftCache).mockReset();
  vi.mocked(clearDocument).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("client collaboration draft generations", () => {
  it("clears a marker only when the flush covers every current local edit", () => {
    expect(writableDraftCoveredByFlush(3, 3, 3)).toBe(true);
    expect(writableDraftCoveredByFlush(2, 3, 3)).toBe(true);
    expect(writableDraftCoveredByFlush(4, 4, 3)).toBe(false);
    expect(writableDraftCoveredByFlush(3, 4, 3)).toBe(false);
  });

  it("distinguishes live tabs from recoverable inactive drafts", () => {
    const now = 1_000_000;
    expect(writableDraftAvailability([
      { tabId: "current", activeAt: now }
    ], "current", now)).toEqual({ recoverable: true, otherActive: false });
    expect(writableDraftAvailability([
      { tabId: "other", activeAt: now }
    ], "current", now)).toEqual({ recoverable: false, otherActive: true });
    expect(writableDraftAvailability([
      { tabId: "other", activeAt: 0 }
    ], "current", now)).toEqual({ recoverable: true, otherActive: false });
    expect(writableDraftAvailability([
      { tabId: "other", activeAt: 1 }
    ], "current", now)).toEqual({ recoverable: true, otherActive: false });
  });

  it("keeps recovery available while another live tab temporarily blocks deletion", () => {
    const now = 200_000;
    expect(writableDraftAvailability([
      { tabId: "current", activeAt: now },
      { tabId: "other", activeAt: now }
    ], "current", now)).toEqual({ recoverable: true, otherActive: true });
  });
});

describe("collaboration in the browser", () => {
  it("coalesces touching edits without replacing retained whitespace or text", () => {
    const session = openProject();
    const text = session.getText("main.tex");
    text.insert(0, "abcd   WXYZ");
    const anchor = Y.createRelativePositionFromTypeIndex(text, 5);
    const apply = vi.spyOn(text, "applyDelta");
    session.applyTextEdits("main.tex", [
      { from: 0, to: 2, replacement: "a" }, { from: 2, to: 4, replacement: "b" },
      { from: 7, to: 9, replacement: "Y" }, { from: 9, to: 11, replacement: "Z" }
    ]);
    expect(apply).toHaveBeenCalledExactlyOnceWith([{ delete: 4 }, { insert: "ab" },
      { retain: 3 }, { delete: 4 }, { insert: "YZ" }]);
    expect(text.toString()).toBe("ab   YZ");
    expect(Y.createAbsolutePositionFromRelativePosition(anchor, session.doc)?.index).toBe(3);
  });

  it("budgets inserts created during a dense rewrite of a single local item", () => {
    const session = openProject();
    const text = session.getText("main.tex");
    const source = "ab".repeat(24_000);
    text.insert(0, source);
    const undo = session.getUndoManager("main.tex");
    const edits = Array.from({ length: 24_000 }, (_, index) => ({
      from: index * 2, to: index * 2 + 1, replacement: "x"
    }));
    const apply = vi.spyOn(text, "applyDelta");
    expect(() => session.applyTextEdits("main.tex", edits)).toThrow(CollaborativeEditBudgetError);
    expect(apply).not.toHaveBeenCalled();
    expect(text.toString()).toBe(source);
    expect(undo.undoStack).toHaveLength(0);
  });

  it("rejects overly dense edits on fragmented documents before mutating the source or undo history", () => {
    const session = openProject();
    const text = session.getText("main.tex");
    const line = "  anchored  text..\n";
    const count = 12_000;
    text.insert(0, line.repeat(count));
    // Simulate previous edits making the original client's struct array
    // expensive to split, but without changing the source length.
    text.applyDelta(Array.from({ length: count }, () => [{ retain: 4 }, { delete: 1 }, { insert: "X" }, { retain: 14 }]).flat());
    const before = text.toString();
    const undo = session.getUndoManager("main.tex");
    const edits = Array.from({ length: count }, (_, index) => {
      const from = index * line.length;
      return [{ from, to: from + 2, replacement: "" }, { from: from + 11, to: from + 12, replacement: "" }];
    }).flat();
    expect(() => session.applyTextEdits("main.tex", edits)).toThrow(CollaborativeEditBudgetError);
    expect(text.toString() === before).toBe(true);
    expect(undo.undoStack).toHaveLength(0);
  });

  it("records authoritative access even when the server reports the initial permission", () => {
    const session = openProject();
    expect(session.serverPermission).toBeNull();
    const packet = encoding.createEncoder();
    encoding.writeVarString(packet, user.id);
    encoding.writeVarString(packet, "edit");
    receive(session, CollaborationMessageType.Permission, packet);
    expect(session.serverPermission).toBe("edit");
  });

  it("applies many ordered edits in one Yjs update while keeping the original anchor and undo boundary", () => {
    const session = openProject();
    const text = session.getText("main.tex");
    const body = "  anchored  text\n".repeat(3_000);
    text.insert(0, body);
    const undo = session.getUndoManager("main.tex");
    text.insert(text.length, "earlier typing");
    const anchor = Y.createRelativePositionFromTypeIndex(text, "  anchored  text\n".length * 2_000 + 2);
    const edits = Array.from({ length: 3_000 }, (_, index) => {
      const from = index * "  anchored  text\n".length;
      return [{ from, to: from + 2, replacement: "" }, { from: from + 11, to: from + 12, replacement: "" }];
    }).flat();
    edits.push({ from: text.length, to: text.length, replacement: "\r\n" });
    const changed = vi.fn();
    text.observe(changed);
    session.applyTextEdits("main.tex", edits);
    expect(changed).toHaveBeenCalledOnce();
    expect(text.toString()).toBe("anchored text\n".repeat(3_000) + "earlier typing\n");
    expect(Y.createAbsolutePositionFromRelativePosition(anchor, session.doc)?.index).toBe("anchored text\n".length * 2_000);
    undo.undo();
    expect(text.toString()).toBe(body + "earlier typing");
    undo.undo();
    expect(text.toString()).toBe(body);
  });

  it("does not let a flush in the original tab clear the duplicated tab's offline draft", async () => {
    sessionStorage.setItem("texlite:collaboration-tab:writer:project", "copied-session-storage");
    const original = openProject();
    original.getText("main.tex").insert(0, "Saved from the first tab");
    const flush = prepareFlush(original);
    const duplicate = openProject();
    duplicate.getText("main.tex").insert(0, "Unsaved in the second tab");
    expect(markerKeys()).toHaveLength(2);

    flush.acknowledge();
    await flush.pending;
    original.setPermission("read");
    duplicate.setPermission("read");
    expect(original.hasWritableDraft).toBe(false);
    expect(original.hasOtherWritableDraft).toBe(true);
    expect(await original.discardLocalDraft()).toBe(false);
    expect(clearCollaborationDraftCache).not.toHaveBeenCalled();
    expect(duplicate.hasWritableDraft).toBe(true);
    expect(duplicate.getText("main.tex").toString()).toBe("Unsaved in the second tab");
  });

  it.each([false, true])("recovers a crashed tab after five minutes and protects a renewed marker (renewed: %s)", async (renewed) => {
    const first = openProject();
    first.getText("main.tex").insert(0, "Local draft");
    const [key] = markerKeys();
    const marker = JSON.parse(localStorage.getItem(key)!);
    first.destroy();
    localStorage.setItem(key, JSON.stringify({ ...marker, activeAt: Date.now() - 301_000 }));
    const session = openProject();
    expect(session.hasRecoveredWritableDraft).toBe(false);
    (session.persistence as unknown as { hydrate(): void }).hydrate();
    expect(session.hasRecoveredWritableDraft).toBe(true);
    expect(session.getText("main.tex").toString()).toBe("Local draft");
    const flush = prepareFlush(session);
    if (renewed) localStorage.setItem(key, JSON.stringify({ ...marker, activeAt: Date.now() }));
    flush.acknowledge();
    await flush.pending;
    expect(session.hasWritableDraft).toBe(false);
    expect(session.hasOtherWritableDraft).toBe(renewed);
    expect(markerKeys()).toHaveLength(renewed ? 1 : 0);
  });

  it("only clears recovered markers after a flush sent after IndexedDB hydration", async () => {
    const first = openProject();
    first.getText("main.tex").insert(0, "Offline edit");
    first.destroy();
    const refreshed = openProject();
    const beforeHydration = prepareFlush(refreshed);
    (refreshed.persistence as unknown as { hydrate(): void }).hydrate();
    beforeHydration.acknowledge();
    await beforeHydration.pending;
    expect(refreshed.hasRecoveredWritableDraft).toBe(true);
    expect(markerKeys()).toHaveLength(1);
    const afterHydration = prepareFlush(refreshed);
    afterHydration.acknowledge();
    await afterHydration.pending;
    expect(refreshed.hasWritableDraft).toBe(false);
    expect(markerKeys()).toHaveLength(0);
  });

  it("protects a clean tab and rechecks for new tabs before clearing", async () => {
    const session = openProject();
    session.setPermission("read");
    const cleanPeer = openProject();
    expect(await session.discardLocalDraft()).toBe(false);
    expect(clearCollaborationDraftCache).not.toHaveBeenCalled();
    cleanPeer.destroy();

    const startTransaction = deferredDeletion();
    vi.mocked(clearCollaborationDraftCache).mockImplementationOnce(async (_persistence, prepare) => {
      await startTransaction.promise;
      return prepare();
    });
    const pending = session.discardLocalDraft();
    const newPeer = openProject();
    newPeer.getText("main.tex").insert(0, "Draft created while cleanup waited");
    startTransaction.resolve();
    expect(await pending).toBe(false);
    expect(newPeer.hasWritableDraft).toBe(true);
    expect(session.persistence.destroy).not.toHaveBeenCalled();
  });

  it("keeps the draft until cleanup commits and restores persistence after a rollback", async () => {
    const session = openProject();
    session.getText("main.tex").insert(0, "Local draft");
    session.setPermission("read");
    const initialPersistence = session.persistence;
    vi.mocked(clearCollaborationDraftCache).mockImplementationOnce(async (_persistence, prepare) => {
      expect(prepare()).toBe(true);
      throw new Error("IndexedDB error");
    });
    await expect(session.discardLocalDraft()).rejects.toThrow("IndexedDB error");
    expect(session.hasWritableDraft).toBe(true);
    expect(initialPersistence.destroy).toHaveBeenCalledOnce();
    expect(session.persistence).not.toBe(initialPersistence);
    session.setPermission("edit");
    session.applyTextEdits("main.tex", [{ from: 11, to: 11, replacement: " and more" }]);
    session.destroy();
    const reopened = openProject();
    (reopened.persistence as unknown as { hydrate(): void }).hydrate();
    expect(reopened.getText("main.tex").toString()).toBe("Local draft and more");
    reopened.setPermission("read");

    const deletion = deferredDeletion();
    vi.mocked(clearCollaborationDraftCache).mockImplementationOnce(async (_persistence, prepare) => {
      expect(prepare()).toBe(true);
      await deletion.promise;
      return true;
    });
    const retry = reopened.discardLocalDraft();
    expect(reopened.hasWritableDraft).toBe(true);
    deletion.resolve();
    await expect(retry).resolves.toBe(true);
    expect(reopened.hasWritableDraft).toBe(false);
  });

  it("does not acknowledge a new source epoch or reload until IndexedDB cleanup succeeds", async () => {
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
    const oldEpoch = `${COLLABORATION_PROTOCOL_VERSION}:old`;
    const newEpoch = `${COLLABORATION_PROTOCOL_VERSION}:new`;
    localStorage.setItem(epochKey, oldEpoch);
    const session = openProject();
    session.getText("main.tex").insert(0, "Old source");
    const onFailure = vi.fn();
    session.onDraftResetFailure(onFailure);
    vi.mocked(clearDocument).mockRejectedValueOnce(new Error("IndexedDB error"));
    const packet = encoding.createEncoder();
    encoding.writeVarString(packet, newEpoch);
    receive(session, CollaborationMessageType.Protocol, packet);
    await vi.waitFor(() => expect(onFailure).toHaveBeenLastCalledWith(true));
    expect(localStorage.getItem(epochKey)).toBe(oldEpoch);
    expect(session.hasWritableDraft).toBe(true);
    expect(reload).not.toHaveBeenCalled();

    const deletion = deferredDeletion();
    vi.mocked(clearDocument).mockReturnValueOnce(deletion.promise);
    session.reconnect();
    await vi.waitFor(() => expect(clearDocument).toHaveBeenCalledTimes(2));
    expect(localStorage.getItem(epochKey)).toBe(oldEpoch);
    expect(reload).not.toHaveBeenCalled();
    deletion.resolve();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(localStorage.getItem(epochKey)).toBe(newEpoch);
    expect(session.hasWritableDraft).toBe(false);
  });

  it("shows and expires a remote formatting lease using elapsed time despite a skewed clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T12:30:00.000Z"));
    const session = openProject();
    const packet = encoding.createEncoder();
    for (const field of ["state", "", "main.tex", "", String(Date.now() - 30 * 60_000 + 30_000), "", "other", "Other writer"]) {
      encoding.writeVarString(packet, field);
    }
    encoding.writeVarUint(packet, 30_000);
    const onChange = vi.fn();
    session.onFormatLeaseState(onChange);
    receive(session, CollaborationMessageType.FormatLease, packet);
    vi.setSystemTime(new Date("2026-11-22T16:30:00.000Z"));
    vi.advanceTimersByTime(29_999);
    expect(session.formatLeaseStates()).toMatchObject([{ path: "main.tex", holderName: "Other writer" }]);
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(session.formatLeaseStates()).toEqual([]);
  });

  it("uses direct metadata despite a reader's higher-clientID cache and ignores subsequent Yjs shadows", () => {
    const session = openProject();
    session.setPermission("read");
    const cached = new Y.Doc();
    const server = new Y.Doc();
    cached.clientID = 900;
    server.clientID = 100;
    cached.getMap("texlite:meta").set("commentsRevision", "stale");
    Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(cached), "indexeddb");
    const patches: unknown[] = [];
    session.onMetadata((patch) => patches.push(patch.get("commentsRevision")));
    for (const revision of ["first", "second"]) {
      const packet = encoding.createEncoder();
      encoding.writeVarString(packet, JSON.stringify({
        commentsRevision: revision,
        compileStates: { "main.tex": {
          mainFile: "main.tex", runId: revision, status: "running",
          requestedBy: { id: "writer", username: "writer", name: "Writer" }, updatedAt: "2026-11-22T12:05:00.000Z"
        } }
      }));
      receive(session, CollaborationMessageType.Metadata, packet);
      server.getMap("texlite:meta").set("commentsRevision", revision);
      server.getMap("texlite:meta").set("compileStates", {});
      Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(server), session.provider);
      expect(session.meta.get("commentsRevision")).toBe("stale");
      expect(session.compileStates()["main.tex"]?.runId).toBe(revision);
    }
    expect(patches).toEqual(["first", "second"]);
    cached.destroy(); server.destroy();
  });

  it.each([100, 900])("preserves handshake compileStates across cached tombstones from client %i", (peerId) => {
    const stale = {
      "main.tex": {
        mainFile: "main.tex", runId: "stale-run", status: "running",
        requestedBy: { id: "writer", username: "writer", name: "Writer" }, updatedAt: "2026-11-22T12:00:00.000Z"
      }
    };
    const live = {
      "main.tex": {
        mainFile: "main.tex", runId: "live-run", status: "queued",
        requestedBy: { id: "writer", username: "writer", name: "Writer" }, updatedAt: "2026-11-22T12:05:00.000Z"
      }
    };
    const cached = new Y.Doc();
    cached.clientID = 500;
    cached.getMap("texlite:meta").set("compileStates", stale);
    cachedDocuments.set("texlite:writer:project", Y.encodeStateAsUpdate(cached));
    cached.destroy();

    const session = openProject();
    (session.persistence as unknown as { hydrate(): void }).hydrate();
    expect(session.compileStates()).toEqual({});

    const handshake = encoding.createEncoder();
    encoding.writeVarString(handshake, JSON.stringify(live));
    receive(session, CollaborationMessageType.CompileStates, handshake);
    expect(session.compileStates()).toEqual(live);

    // A quarantined add+delete tombstone from another peer's stale SyncStep2
    // can lose the conflict or delete the cached value. Neither case should
    // erase the handshake compile state.
    const server = new Y.Doc();
    const stalePeer = new Y.Doc();
    stalePeer.clientID = peerId;
    stalePeer.getMap("texlite:meta").set("compileStates", stale);
    const beforeSV = Y.encodeStateVector(server);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(stalePeer));
    server.getMap("texlite:meta").delete("compileStates");
    const tombstone = Y.encodeStateAsUpdate(server, beforeSV);
    stalePeer.destroy();
    server.destroy();

    Y.applyUpdate(session.doc, tombstone, session.provider);
    expect(session.compileStates()).toEqual(live);

    session.provider.emit("status", [{ status: "disconnected" }]);
    expect(session.compileStates()).toEqual({});
  });

  it("releases doc callbacks and retained deletions on path retirement and permission loss", () => {
    const session = openProject();
    const text = session.getText("a.tex");
    const onDestroy = vi.fn();
    session.doc.on("destroy", onDestroy);
    const count = (event: string) => session.doc._observers.get(event)?.size ?? 0;
    const before = [count("destroy"), count("afterTransaction")];
    for (let i = 0; i < 30; i++) {
      session.doc.transact(() => text.insert(0, "x".repeat(4096)), session.provider);
      const manager = session.getUndoManager("a.tex");
      text.delete(0, text.length);
      expect(manager.canUndo()).toBe(true);
      if (i % 2) {
        session.setPermission("read");
        session.setPermission("edit");
      } else session.releaseUndoManagers("a.tex");
      expect(manager.canUndo()).toBe(false);
      expect(manager.canRedo()).toBe(false);
      expect([count("destroy"), count("afterTransaction")]).toEqual(before);
    }
    for (let item = text._start; item; item = item.right) {
      expect(item.keep).toBe(false);
      expect(item.content.getContent()).toEqual([]);
    }
    expect(session.doc._observers.get("destroy")?.has(onDestroy)).toBe(true);
  });

  it("does not resurrect deleted text in a same-name replacement after a missed delete", () => {
    const session = openProject();
    const metadata = (patch: object) => {
      const packet = encoding.createEncoder();
      encoding.writeVarString(packet, JSON.stringify(patch));
      receive(session, CollaborationMessageType.Metadata, packet);
    };
    metadata({ undoRevision: "first", retiredPaths: [] });
    const text = session.getText("a.tex");
    session.doc.transact(() => text.insert(0, "OLD TEXT"), session.provider);
    const original = session.getUndoManager("a.tex");
    const sibling = session.getUndoManager("b.tex");
    session.applyTextEdits("a.tex", [{ from: 0, to: 4, replacement: "" }]);
    expect(original.canUndo()).toBe(true);
    session.provider.emit("status", [{ status: "disconnected" }]);
    metadata({ undoRevision: "first", retiredPaths: [] });
    expect(session.getUndoManager("a.tex")).toBe(original);
    expect(original.canUndo()).toBe(true);
    const server = new Y.Doc();
    try {
      Y.applyUpdate(server, Y.encodeStateAsUpdate(session.doc));
      const replacement = server.getText("source:a.tex");
      replacement.delete(0, replacement.length);
      replacement.insert(0, "NEW FILE");
      session.provider.emit("status", [{ status: "disconnected" }]);
      metadata({ undoRevision: "second", retiredPaths: ["a.tex"],
        filesEvent: { kind: "update", path: "a.tex", revision: "recreated" } });
      Y.applyUpdate(session.doc, Y.encodeStateAsUpdate(server), session.provider);
      expect(original.canUndo()).toBe(false);
      expect(session.getUndoManager("a.tex").undo()).toBeNull();
      expect(text.toString()).toBe("NEW FILE");
      expect(session.getUndoManager("b.tex")).toBe(sibling);
      metadata({ filesEvent: { kind: "move", source: "b.tex", destination: "c.tex", revision: "third" } });
      metadata({ filesEvent: { kind: "update", path: "b.tex", revision: "other" } });
      expect(session.getUndoManager("b.tex")).not.toBe(sibling);
      const manager = session.getUndoManager("a.tex");
      text.insert(0, "edit");
      manager.undo();
      expect(manager.canRedo()).toBe(true);
      metadata({ undoRevision: "unknown", retiredPaths: null });
      expect(manager.canRedo()).toBe(false);
    } finally { server.destroy(); }
  });

  it("destroys and releases cached undo managers for moved or deleted paths only", () => {
    const session = openProject();
    const afterTxCount = () => (session.doc as unknown as { _observers: Map<string, Set<unknown>> })._observers.get("afterTransaction")?.size ?? 0;
    const baseline = afterTxCount();
    const intro = session.getUndoManager("chapters/intro.tex");
    const body = session.getUndoManager("chapters/sub/body.tex");
    const sibling = session.getUndoManager("chapters-extra/notes.tex");
    expect(afterTxCount()).toBe(baseline + 3);
    expect(session.getUndoManager("chapters/intro.tex")).toBe(intro);

    session.releaseUndoManagers("chapters");
    expect(afterTxCount()).toBe(baseline + 1);
    expect(session.getUndoManager("chapters-extra/notes.tex")).toBe(sibling);
    expect(session.getUndoManager("chapters/intro.tex")).not.toBe(intro);
    expect(session.getUndoManager("chapters/sub/body.tex")).not.toBe(body);
  });

  it("clears socket permission authority on disconnect and reconnect, but retains read-only after revocation", () => {
    const session = openProject();
    const receivePermission = (permission: string) => {
      const packet = encoding.createEncoder();
      encoding.writeVarString(packet, user.id);
      encoding.writeVarString(packet, permission);
      receive(session, CollaborationMessageType.Permission, packet);
    };

    receivePermission("edit");
    expect(session.serverPermission).toBe("edit");
    session.provider.emit("status", [{ status: "disconnected" }]);
    expect(session.serverPermission).toBeNull();

    receivePermission("edit");
    session.provider.emit("connection-close", [null, session.provider]);
    expect(session.serverPermission).toBeNull();

    receivePermission("edit");
    session.provider.emit("connection-error", [new Event("error"), session.provider]);
    expect(session.serverPermission).toBeNull();

    receivePermission("edit");
    session.reconnect();
    expect(session.serverPermission).toBeNull();

    receivePermission("revoked");
    expect(session.serverPermission).toBe("read");
    session.provider.emit("status", [{ status: "disconnected" }]);
    expect(session.serverPermission).toBe("read");
    session.reconnect();
    expect(session.serverPermission).toBeNull();
  });
});
