import * as Y from "yjs";
import { EditorSelection, Facet, type Extension, type SelectionRange, type StateCommand } from "@codemirror/state";
import { EditorView, ViewPlugin, type KeyBinding, type PluginValue, type ViewUpdate } from "@codemirror/view";
import type { Awareness } from "y-protocols/awareness";
import { YRange, YSyncConfig, yRemoteSelections, yRemoteSelectionsTheme, ySync, ySyncFacet } from "y-codemirror.next";

/**
 * Stateless key stored in Y.UndoManager stackItem.meta so undo/redo selection
 * metadata holds only a relative YRange instead of keying by a ViewPlugin
 * instance (which would pin destroyed EditorView and DOM subtrees whenever an
 * UndoManager outlives an editor mount).
 */
export const Y_COLLAB_SELECTION_META_KEY = Symbol("texlite:yCollabSelection");

interface UndoStackItemEvent {
  stackItem: { meta: Map<unknown, unknown> };
  changedParentTypes: Map<Y.AbstractType<Y.YEvent<any>>, Y.YEvent<any>[]>;
}

const yCollabUndoManagerFacet = Facet.define<Y.UndoManager | null, Y.UndoManager | null>({
  combine: (values) => (values.length ? values[values.length - 1] : null)
});

function createSyncConfig(ytext: Y.Text, awareness: Awareness | null, undoManager?: Y.UndoManager): YSyncConfig {
  // Do not invoke `new YSyncConfig(...)`: y-codemirror.next@0.3.5 allocates an
  // unused `new Y.UndoManager(ytext)` inside the constructor and never destroys
  // it, permanently leaking an afterTransaction listener on the shared Y.Doc on
  // every editor mount (and capturing null-origin applyTextEdits stack items).
  const config = Object.create(YSyncConfig.prototype) as YSyncConfig;
  config.ytext = ytext;
  config.awareness = awareness;
  if (undoManager) config.undoManager = undoManager;
  return config;
}

function selectionToYRange(ytext: Y.Text, range: SelectionRange): YRange {
  const max = ytext.length;
  const anchor = Math.max(0, Math.min(range.anchor, max));
  const head = Math.max(0, Math.min(range.head, max));
  const start = Y.createRelativePositionFromTypeIndex(ytext, anchor, range.assoc);
  return new YRange(start, head === anchor ? start : Y.createRelativePositionFromTypeIndex(ytext, head, range.assoc));
}

function yRangeToSelection(ytext: Y.Text, range: YRange, docLength: number): SelectionRange | null {
  const doc = ytext.doc;
  if (!doc) return null;
  const anchor = Y.createAbsolutePositionFromRelativePosition(range.yanchor, doc);
  const head = Y.createAbsolutePositionFromRelativePosition(range.yhead, doc);
  if (!anchor || !head || anchor.type !== ytext || head.type !== ytext) return null;
  const anchorPos = Math.max(0, Math.min(anchor.index, docLength));
  const headPos = Math.max(0, Math.min(head.index, docLength));
  if (anchorPos === headPos) return EditorSelection.cursor(headPos, head.assoc);
  return EditorSelection.range(anchorPos, headPos);
}

class YCollabUndoPlugin implements PluginValue {
  private readonly view: EditorView;
  private readonly syncConf: YSyncConfig;
  private readonly undoManager: Y.UndoManager;
  private readonly doc: Y.Doc | null;
  private beforeChangeSelection: YRange | null = null;
  private inDocTransaction = 0;
  private selectionPending = false;
  private destroyed = false;

  constructor(view: EditorView) {
    this.view = view;
    this.syncConf = view.state.facet(ySyncFacet);
    const manager = view.state.facet(yCollabUndoManagerFacet);
    if (!manager) throw new Error("yCollabUndoPlugin requires a Y.UndoManager");
    this.undoManager = manager;
    this.doc = this.syncConf.ytext.doc;
    this.storeSelection();
    this.doc?.on("beforeTransaction", this.onBeforeTransaction);
    this.doc?.on("afterTransaction", this.onAfterTransaction);
    this.undoManager.on("stack-item-added", this.onStackItemAdded);
    this.undoManager.on("stack-item-popped", this.onStackItemPopped);
    this.undoManager.addTrackedOrigin(this.syncConf);
  }

  private readonly onBeforeTransaction = () => {
    this.inDocTransaction += 1;
  };

  private readonly onAfterTransaction = (transaction: Y.Transaction) => {
    this.inDocTransaction = Math.max(0, this.inDocTransaction - 1);
    // ySync runs before this plugin. Its local transaction finishes inside
    // the same ViewUpdate, which will capture the new selection below.
    if (this.destroyed) return;
    // Reading YTextEvent.delta can enqueue a second, empty transaction.
    // Remember the original change until the last afterTransaction fires.
    const ytext = this.syncConf.ytext as unknown as Y.AbstractType<Y.YEvent<any>>;
    if (transaction.origin !== this.syncConf && transaction.changed.has(ytext)) this.selectionPending = true;
    if (this.inDocTransaction === 0 && this.selectionPending) {
      this.selectionPending = false;
      if (!this.undoManager.undoing && !this.undoManager.redoing) this.storeSelection();
    }
  };

  private readonly onStackItemAdded = ({ stackItem, changedParentTypes }: UndoStackItemEvent) => {
    if (this.destroyed) return;
    const ytext = this.syncConf.ytext as unknown as Y.AbstractType<Y.YEvent<any>>;
    if (changedParentTypes.has(ytext) && this.beforeChangeSelection
      && !stackItem.meta.has(Y_COLLAB_SELECTION_META_KEY)) {
      stackItem.meta.set(Y_COLLAB_SELECTION_META_KEY, this.beforeChangeSelection);
    }
  };

  private readonly onStackItemPopped = ({ stackItem }: UndoStackItemEvent) => {
    if (this.destroyed) return;
    const saved = stackItem.meta.get(Y_COLLAB_SELECTION_META_KEY);
    if (!(saved instanceof YRange)) return;
    const selection = yRangeToSelection(this.syncConf.ytext, saved, this.view.state.doc.length);
    if (!selection) return;
    this.view.dispatch(this.view.state.update({
      selection,
      effects: [EditorView.scrollIntoView(selection)]
    }));
    this.storeSelection();
  };

  private storeSelection(): void {
    this.beforeChangeSelection = selectionToYRange(this.syncConf.ytext, this.view.state.selection.main);
  }

  update(update: ViewUpdate): void {
    if (this.inDocTransaction > 0 || this.undoManager.undoing || this.undoManager.redoing) return;
    if (update.selectionSet || update.docChanged) this.storeSelection();
  }

  destroy(): void {
    this.destroyed = true;
    this.doc?.off("beforeTransaction", this.onBeforeTransaction);
    this.doc?.off("afterTransaction", this.onAfterTransaction);
    this.undoManager.off("stack-item-added", this.onStackItemAdded);
    this.undoManager.off("stack-item-popped", this.onStackItemPopped);
    this.undoManager.removeTrackedOrigin(this.syncConf);
    this.beforeChangeSelection = null;
  }
}

const yCollabUndoPlugin = ViewPlugin.fromClass(YCollabUndoPlugin);

export const yCollabUndo: StateCommand = ({ state }) => {
  if (state.readOnly) return true;
  state.facet(yCollabUndoManagerFacet)?.undo();
  return true;
};

export const yCollabRedo: StateCommand = ({ state }) => {
  if (state.readOnly) return true;
  state.facet(yCollabUndoManagerFacet)?.redo();
  return true;
};

export const yCollabUndoKeymap: readonly KeyBinding[] = [
  { key: "Mod-z", run: yCollabUndo, preventDefault: true },
  { key: "Mod-y", mac: "Mod-Shift-z", run: yCollabRedo, preventDefault: true },
  { key: "Mod-Shift-z", run: yCollabRedo, preventDefault: true }
];

/**
 * Collaborative CodeMirror binding built on y-codemirror.next's sync and remote
 * selection plugins without leaking per-mount Y.UndoManager instances or
 * retaining destroyed EditorView instances in UndoManager stack metadata.
 */
export function yCollabBinding(
  ytext: Y.Text,
  awareness: Awareness | null,
  options: { undoManager?: Y.UndoManager | false } = {}
): Extension {
  const undoManager = options.undoManager || undefined;
  const syncConfig = createSyncConfig(ytext, awareness, undoManager);
  const extensions: Extension[] = [
    ySyncFacet.of(syncConfig),
    ySync
  ];
  if (awareness) {
    extensions.push(yRemoteSelectionsTheme, yRemoteSelections);
  }
  if (undoManager) {
    extensions.push(
      yCollabUndoManagerFacet.of(undoManager),
      yCollabUndoPlugin,
      EditorView.domEventHandlers({
        beforeinput(event, view) {
          if (event.inputType === "historyUndo") return yCollabUndo(view);
          if (event.inputType === "historyRedo") return yCollabRedo(view);
          return false;
        }
      })
    );
  }
  return extensions;
}
