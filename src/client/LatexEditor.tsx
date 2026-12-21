import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Annotation, Compartment, EditorState, type Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration, type DecorationSet, EditorView, keymap,
  highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars, tooltips
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching, foldGutter, foldKeymap,
  indentOnInput, syntaxHighlighting
} from "@codemirror/language";
import {
  acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap
} from "@codemirror/autocomplete";
import { yCollabBinding, yCollabUndoKeymap } from "./yCollabBinding";
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { Comment, LatexCompletionIndex } from "./types";
import { editorFontStack, type EditorPreferences } from "./editorPreferences";
import { editorColorScheme, editorGenericHighlightStyle, selectedSyntaxHighlighting } from "./editorThemeExtension";
import { useTheme, type Theme } from "./theme";
import { editorSearch, editorSearchKeymap, openEditorSearch } from "./editorSearchPanel";
import { editorSearchOverview } from "./editorSearchOverview";
import { bibtexCompletionSource, bibtexHighlightStyle, bibtexLanguage, bstLanguage, createBibtexEditorExtensions, latexLanguage, localizedBibtexMessages } from "./latexLanguage";
import { supportsLatexMathHover } from "./latexMath";
import { latexHighlightStyle, latexSemanticHighlighting } from "./latex/highlighting";
import { latexMathHover } from "./mathHover";
import { latexCitationHover, type CitationHoverLabels } from "./citationHover";
import { citationAuthorLabels } from "./citationAuthors";
import { latexReferenceHover } from "./latexReferenceHover";
import { deleteLatexEscapedPair, enterLatexEnvironmentBody, latexAutoPairInput, latexDollarPairState, latexSkippedBracePair } from "./latexAutoPairs";
import { latexPairLiteralIndex } from "./latexPairLiteralIndex";
import { enterAfterCompleteLatexCommand, latexCompletions } from "./latexCompletions";
import { isLatexEditorFile, loadTextFileLanguage } from "./textLanguages";
import { loadVimSupport } from "./vimLoader";
import { selectionLineActions, type SelectionLineAction } from "./selectionLineActions";
import { setSourceComments, sourceCommentAnchorForId, sourceCommentDecorations, sourceCommentMarksForFile } from "./sourceCommentDecorations";
import type { LatexReference } from "../shared/latexReferences";
import { isLatexReferenceKind } from "../shared/latexReferenceCommands";
import { latexReferenceMarks, referenceNavigationSettings, type ReferenceNavigationSettings } from "./latexReferenceMarks";
import type { SpellCheckIssue } from "./spellCheck";
import { browserSpellCheckIgnores } from "./browserSpellCheck";
import { SpellSuggestionsMenu, type WritingSuggestionAnchor } from "./SpellSuggestionsMenu";
import type { AgentChange } from "../shared/agentProtocol";
import { agentChangeMarks, agentChangeStart, setAgentChangeMarks } from "./agents/agentChangeMarks";
import { sourceHash } from "./sourceHash";
import type { SourceJump } from "./workspace/useSyncTeX";
import type { SourceCursorMemory, SourceViewport } from "./workspace/sourceCursorMemory";
export type { SpellCheckIssue } from "./spellCheck";

interface Props {
  value: string;
  projectId: string;
  filePath: string;
  mainFile: string;
  readOnly: boolean;
  comments: Comment[];
  focusComment: Comment | null;
  preferences: EditorPreferences;
  nativeSpellCheck: boolean;
  dictionaryWords?: readonly string[];
  completionIndex: LatexCompletionIndex | null;
  spellCheckIssues: SpellCheckIssue[];
  spellCheckRevision?: number;
  liveDocumentRevisionRef?: { readonly current: number };
  spellCheckJump: SpellCheckJump | null;
  jumpTo: SourceJump | null;
  onSourceJumpHandled?: (nonce: number) => void;
  searchRequest: number;
  onSearchRequestHandled?: (nonce: number) => void;
  onVimActiveFileChange?: (filePath: string | null) => void;
  collaboration?: { text: Y.Text; awareness: Awareness; undoManager?: Y.UndoManager };
  onChange: (value: string) => void;
  onSelection: (selectedText: string, startOffset: number, endOffset: number) => void;
  onAddComment: (selectedText: string, startOffset: number, endOffset: number, source: string) => void;
  onSelectionHistory: SelectionLineAction;
  onCommentClick: (commentId: string, toggle?: boolean) => void;
  onSpellCheckReplace: (issue: SpellCheckIssue, replacement: string) => void;
  onReferenceNavigate: (reference: LatexReference) => void;
  onCursor: (line: number, column: number, offset: number) => void;
  cursorMemory?: SourceCursorMemory;
  cursorSourceReady?: boolean;
  /** Unreviewed coding-agent changes in this file, with the source revision they refer to. */
  agentChanges?: { sourceHash: string; changes: AgentChange[] } | null;
  activeAgentChangeId?: string | null;
  /** Scroll to this change (without taking focus) once its marks are placed. */
  agentChangeReveal?: { id: string; nonce: number } | null;
  /** The editor's text differs from the revision the changes refer to. */
  onAgentChangesStale?: () => void;
  /** Open a change in the agent panel's review (shows a button after each change). */
  onOpenAgentChange?: (id: string) => void;
}

interface SpellSuggestionMenu {
  issues: SpellCheckIssue[];
  anchor: WritingSuggestionAnchor;
}

export interface SpellCheckJump {
  from: number;
  to: number;
  nonce: number;
}

const externalDocumentUpdate = Annotation.define<boolean>();

const setSpellCheckIssues = StateEffect.define<SpellCheckIssue[]>();
const spellCheckIssueMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let mapped = value.map(transaction.changes);
    if (transaction.docChanged) mapped = Decoration.none;
    for (const effect of transaction.effects) {
      if (effect.is(setSpellCheckIssues)) mapped = buildSpellCheckIssueDecorations(effect.value, transaction.state.doc.length);
    }
    return mapped;
  },
  provide: (field) => EditorView.decorations.from(field)
});

const setActiveSpellCheckIssue = StateEffect.define<{ from: number; to: number } | null>();
const activeSpellCheckMark = Decoration.mark({ class: "cm-spell-error-active" });
const activeSpellCheckIssueMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let mapped = value.map(transaction.changes);
    if (transaction.docChanged) mapped = Decoration.none;
    for (const effect of transaction.effects) {
      if (!effect.is(setActiveSpellCheckIssue)) continue;
      const issue = effect.value;
      mapped = issue && issue.to > issue.from
        ? Decoration.set([activeSpellCheckMark.range(issue.from, issue.to)])
        : Decoration.none;
    }
    return mapped;
  },
  provide: (field) => EditorView.decorations.from(field)
});

const disabledVim: Extension = [];

/** The parts of an editor that depend on whether it can be edited right now. */
function editabilityExtensions(readOnly: boolean, hasCollaborativeUndo: boolean) {
  return [EditorState.readOnly.of(readOnly), ...(hasCollaborativeUndo ? [
    readOnly ? blockNativeHistory : keymap.of(yCollabUndoKeymap)
  ] : [])];
}

// Block native Undo/Redo (e.g. the browser's Edit menu) while read-only so it
// never falls through to browser-managed input history.
const blockNativeHistory = Prec.high(EditorView.domEventHandlers({
  beforeinput(event) {
    return event.inputType === "historyUndo" || event.inputType === "historyRedo";
  }
}));

function referenceFromElement(element: EventTarget | null): LatexReference | null {
  if (!(element instanceof HTMLElement)) return null;
  const target = element.closest<HTMLElement>("[data-latex-reference-kind][data-latex-reference-key]");
  const kind = target?.dataset.latexReferenceKind;
  const key = target?.dataset.latexReferenceKey;
  if (!isLatexReferenceKind(kind) || !key) return null;
  return {
    kind,
    key,
    from: Number(target.dataset.latexReferenceFrom) || 0,
    to: Number(target.dataset.latexReferenceTo) || 0,
    command: target.dataset.latexReferenceCommand ?? ""
  };
}

function sourcePosition(state: EditorState, line: number, column: number) {
  const target = state.doc.line(Math.min(line, state.doc.lines));
  return Math.min(target.to, target.from + column - 1);
}

function readSourceViewport(editor: EditorView): SourceViewport {
  const scroller = editor.scrollDOM;
  const top = Math.max(0, scroller.scrollTop);
  const left = scroller.scrollLeft;
  const rect = scroller.getBoundingClientRect();
  const viewportTop = rect.top + scroller.clientTop * editor.scaleY;
  const position = editor.posAndSideAtCoords({
    x: Math.max(rect.left, editor.contentDOM.getBoundingClientRect().left) + 1,
    y: viewportTop + 0.5
  });
  if (!position) return { top, left };
  const coords = editor.coordsAtPos(position.pos, position.assoc);
  if (!coords) return { top, left };
  const line = editor.state.doc.lineAt(position.pos);
  return { top, left, anchor: {
    line: line.number, column: position.pos - line.from + 1, side: position.assoc,
    offset: (coords.top - viewportTop) / editor.scaleY
  } };
}

export function LatexEditor({
  value, projectId, filePath, mainFile, readOnly, comments, focusComment, preferences, completionIndex, jumpTo, onSourceJumpHandled, searchRequest, onSearchRequestHandled,
  nativeSpellCheck, dictionaryWords, spellCheckIssues, spellCheckRevision = 0, liveDocumentRevisionRef, spellCheckJump, collaboration, onChange, onSelection, onAddComment, onSelectionHistory, onCommentClick, onSpellCheckReplace, onReferenceNavigate, onCursor,
  agentChanges = null, activeAgentChangeId = null, agentChangeReveal = null, onAgentChangesStale, onOpenAgentChange, onVimActiveFileChange,
  cursorMemory, cursorSourceReady = true
}: Props) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const undoManager = collaboration?.undoManager;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const restoredCursorView = useRef<EditorView | null>(null);
  const pendingViewportRestore = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSelectionRef = useRef(onSelection);
  const onAddCommentRef = useRef(onAddComment);
  const onSelectionHistoryRef = useRef(onSelectionHistory);
  const onCommentClickRef = useRef(onCommentClick);
  const onSpellCheckReplaceRef = useRef(onSpellCheckReplace);
  const onReferenceNavigateRef = useRef(onReferenceNavigate);
  const onCursorRef = useRef(onCursor);
  const spellCheckIssuesRef = useRef(spellCheckIssues);
  const spellCheckRevisionRef = useRef(spellCheckRevision);
  const liveDocumentRevisionRefProp = useRef(liveDocumentRevisionRef);
  const handledSpellCheckJumpNonce = useRef<number | null>(null);
  const handledSearchRequest = useRef(0);
  const onSearchRequestHandledRef = useRef(onSearchRequestHandled);
  onSearchRequestHandledRef.current = onSearchRequestHandled;
  const completionIndexRef = useRef(completionIndex);
  const appearance = useRef(new Compartment());
  const nativeSpellIgnores = useRef(new Compartment());
  const nativeSpellIgnoresExtension = useMemo(() => nativeSpellCheck
    ? browserSpellCheckIgnores(isLatexEditorFile(filePath), dictionaryWords ?? []) : [], [nativeSpellCheck, filePath, dictionaryWords]);
  const appliedNativeSpellIgnores = useRef<{ view: EditorView; extension: Extension } | null>(null);
  const appliedComments = useRef<{ view: EditorView; comments: Comment[]; filePath: string } | null>(null);
  const referenceNavigation = useRef(new Compartment());
  const mathHover = useRef(new Compartment());
  const citationHover = useRef(new Compartment());
  const vimMode = useRef(new Compartment());
  const editability = useRef(new Compartment());
  const editabilityExtension = useMemo(() => editabilityExtensions(readOnly, Boolean(undoManager)), [readOnly, undoManager]);
  const displayExtensions = useMemo<Array<[Compartment, Extension]>>(() => [
    [appearance.current, editorAppearance(preferences, nativeSpellCheck, theme)],
    [referenceNavigation.current, isLatexEditorFile(filePath) ? referenceNavigationSettings.of(referenceNavigationOptions(t, preferences.citationHover)) : []],
    [citationHover.current, preferences.citationHover && isLatexEditorFile(filePath) ? latexCitationHover({
      projectId, filePath, mainFile, labels: citationHoverLabels(t)
    }) : []],
    [mathHover.current, preferences.mathPreviewOnHover && supportsLatexMathHover(filePath) ? latexMathHover({
      loading: t("editor.mathPreviewLoading"), unavailable: t("editor.mathPreviewUnavailable"), preview: t("editor.mathPreview")
    }) : []]
  ], [preferences, nativeSpellCheck, projectId, filePath, mainFile, i18n.resolvedLanguage, theme, t]);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const auxiliaryLanguage = useRef(new Compartment());
  const tooltipLayer = useRef<HTMLDivElement | null>(null);
  const [languageLoadFailed, setLanguageLoadFailed] = useState(false);
  const [languageRetry, setLanguageRetry] = useState(0);
  const vimStatusCleanup = useRef<(() => void) | null>(null);
  const onVimActiveFileChangeRef = useRef(onVimActiveFileChange);
  onVimActiveFileChangeRef.current = onVimActiveFileChange;
  const [vimStatus, setVimStatus] = useState("");
  const [vimLoadState, setVimLoadState] = useState<"off" | "loading" | "working" | "error">("off");
  const [vimRetry, setVimRetry] = useState(0);
  const [spellSuggestionMenu, setSpellSuggestionMenu] = useState<SpellSuggestionMenu | null>(null);
  onChangeRef.current = onChange;
  onSelectionRef.current = onSelection;
  onAddCommentRef.current = onAddComment;
  onSelectionHistoryRef.current = onSelectionHistory;
  onCommentClickRef.current = onCommentClick;
  onSpellCheckReplaceRef.current = onSpellCheckReplace;
  onReferenceNavigateRef.current = onReferenceNavigate;
  onCursorRef.current = onCursor;
  spellCheckIssuesRef.current = spellCheckIssues;
  spellCheckRevisionRef.current = spellCheckRevision;
  liveDocumentRevisionRefProp.current = liveDocumentRevisionRef;
  completionIndexRef.current = completionIndex;

  // Tooltips (hover previews, completion, diagnostics) render in a layer in
  // <body>, not inside the isolated editor host, so a neighbouring panel such
  // as the PDF viewer cannot cover them. The layer sits below workspace
  // menus, drawers and dialogs (see `.editor-tooltip-layer`). It is declared
  // before the editor so it exists when the view is created.
  useEffect(() => {
    const layer = document.createElement("div");
    layer.className = "editor-tooltip-layer";
    document.body.append(layer);
    tooltipLayer.current = layer;
    return () => {
      layer.remove();
      if (tooltipLayer.current === layer) tooltipLayer.current = null;
    };
  }, []);

  useEffect(() => {
    if (!host.current) return;
    const positionWriter = cursorMemory?.track(filePath);
    const isBibtexFile = /\.bib$/i.test(filePath);
    const isBstFile = /\.bst$/i.test(filePath);
    const isLatexFile = isLatexEditorFile(filePath);
    const state = EditorState.create({
      doc: collaboration?.text.toString() ?? value,
      extensions: [
        tooltips(tooltipLayer.current ? { parent: tooltipLayer.current } : {}),
        selectionLineActions({
          commentLabel: t("editor.addComment"), historyLabel: t("selectionHistory.title"),
          onComment: (...args) => onAddCommentRef.current(...args),
          onHistory: (...args) => onSelectionHistoryRef.current(...args)
        }),
        foldGutter(), ...(collaboration ? [] : [history()]), drawSelection(), selectedSyntaxHighlighting, highlightActiveLine(), highlightActiveLineGutter(), highlightSpecialChars(),
        isBibtexFile ? [bibtexLanguage, ...createBibtexEditorExtensions(localizedBibtexMessages(t))] : isBstFile ? bstLanguage : isLatexFile ? latexLanguage : auxiliaryLanguage.current.of([]),
        ...(isLatexFile ? [syntaxHighlighting(latexHighlightStyle), latexSemanticHighlighting] : [syntaxHighlighting(editorGenericHighlightStyle)]),
        ...(isBibtexFile ? [syntaxHighlighting(bibtexHighlightStyle)] : []),
        ...(isBibtexFile ? [] : [bracketMatching(), ...(isLatexFile ? [Prec.high(EditorView.inputHandler.of(latexAutoPairInput)), latexPairLiteralIndex, latexDollarPairState, latexSkippedBracePair] : [])]),
        closeBrackets(), indentOnInput(), sourceCommentDecorations({
          label: t("editor.openSourceComment"), onOpen: (id, toggle) => onCommentClickRef.current(id, toggle)
        }), spellCheckIssueMarks.init((state) => {
          const live = liveDocumentRevisionRefProp.current;
          if (live && live.current !== spellCheckRevisionRef.current) return Decoration.none;
          return buildSpellCheckIssueDecorations(spellCheckIssuesRef.current, state.doc.length);
        }),
        activeSpellCheckIssueMarks, agentChangeMarks,
        ...displayExtensions.map(([slot, extension]) => slot.of(extension)),
        ...(isLatexFile ? [latexReferenceMarks, latexReferenceHover] : []),
        editorSearch(t), editorSearchOverview, EditorState.phrases.of(searchPhrases(t)),
        // Ahead of the snippet keymap, so Tab in a snippet field accepts an open list first.
        Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion },
          ...(isLatexFile ? [{ key: "Enter", run: enterAfterCompleteLatexCommand }] : [])])),
        autocompletion({
          override: isBibtexFile ? [bibtexCompletionSource] : isLatexFile ? [(context) => latexCompletions(context, t, completionIndexRef.current)] : undefined,
          activateOnTyping: true
        }),
        vimMode.current.of(disabledVim),
        // Tab indents; Escape then Tab, or Ctrl-M, leaves the editor by keyboard.
        keymap.of([...(isLatexFile ? [{ key: "Backspace", run: deleteLatexEscapedPair }] : []), ...closeBracketsKeymap, ...completionKeymap,
          ...(isLatexFile ? [{ key: "Enter", run: enterLatexEnvironmentBody }] : []), ...editorSearchKeymap, ...foldKeymap,
          ...defaultKeymap, indentWithTab, ...(collaboration ? [] : historyKeymap)]),
        ...(collaboration ? [yCollabBinding(collaboration.text, collaboration.awareness, { undoManager: undoManager ?? false })] : []),
        editability.current.of(editabilityExtension),
        nativeSpellIgnores.current.of(nativeSpellIgnoresExtension),
        EditorView.domEventHandlers({
          mousedown(event, editor) {
            const reference = referenceFromElement(event.target);
            if (!reference || !(event.ctrlKey || event.metaKey)) return false;
            const current = editor.plugin(latexReferenceMarks)?.resolve(reference);
            if (!current) return false;
            event.preventDefault();
            onReferenceNavigateRef.current(current);
            return true;
          },
          contextmenu(event, editor) {
            const element = (event.target as HTMLElement).closest<HTMLElement>("[data-spell-error]");
            if (!element) return false;
            const from = Number(element.dataset.spellFrom);
            const to = Number(element.dataset.spellTo);
            const issues = spellCheckIssuesRef.current.filter((candidate) => candidate.from === from && candidate.to === to);
            if (!issues.length) return false;
            event.preventDefault();
            // Use the clicked visual line, including wrapped diagnostic spans,
            // rather than a guessed menu size or the mouse's vertical position.
            const clicked = editor.posAtCoords({ x: event.clientX, y: event.clientY });
            const position = Math.max(from, Math.min(clicked ?? from, to));
            const rect = editor.coordsAtPos(position) ?? element.getBoundingClientRect();
            setSpellSuggestionMenu({ issues, anchor: { left: rect.left, top: rect.top, bottom: rect.bottom } });
            return true;
          },
          blur(_event, editor) {
            const range = editor.state.selection.main;
            onSelectionRef.current(editor.state.sliceDoc(range.from, range.to), range.from, range.to);
            collaboration?.awareness.setLocalStateField("cursor", null);
            return false;
          }
        }),
        EditorView.updateListener.of((update) => {
          const loadedExternalDocument = update.transactions.some(
            (transaction) => transaction.annotation(externalDocumentUpdate)
          );
          // In collaborative workspaces yCollab writes to the same Y.Text
          // observed by ProjectWorkspace. Let that observer materialize the
          // source once, rather than converting the complete CodeMirror
          // document here and again in the Y.Text observer.
          if (update.docChanged && !loadedExternalDocument && !collaboration) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.docChanged) setSpellSuggestionMenu(null);
          if (update.selectionSet || update.docChanged) {
            const range = update.state.selection.main;
            onSelectionRef.current(update.state.sliceDoc(range.from, range.to), range.from, range.to);
            const cursorLine = update.state.doc.lineAt(range.head);
            const column = range.head - cursorLine.from + 1;
            // A file move clears the old Y.Text before the matching files event
            // arrives. Don't let that implicit caret reset overwrite its record.
            if (restoredCursorView.current === update.view && (update.selectionSet || update.state.doc.length)) {
              positionWriter?.remember(cursorLine.number, column);
            }
            onCursorRef.current(cursorLine.number, column, range.head);
          }
        })
      ]
    });
    const editor = new EditorView({ state, parent: host.current });
    view.current = editor;
    appliedNativeSpellIgnores.current = { view: editor, extension: nativeSpellIgnoresExtension };
    const canSaveViewport = () => positionWriter?.isCurrent() && restoredCursorView.current === editor
      && pendingViewportRestore.current !== editor && editor.scrollDOM.clientHeight > 0 && editor.state.doc.length > 0;
    const rememberViewport = (viewport: SourceViewport) => {
      if (!canSaveViewport()) return;
      const head = editor.state.selection.main.head;
      const line = editor.state.doc.lineAt(head);
      positionWriter?.remember(line.number, head - line.from + 1, viewport);
    };
    const onScroll = () => {
      if (!canSaveViewport()) return;
      editor.requestMeasure({
        key: positionWriter,
        read: () => canSaveViewport() ? readSourceViewport(editor) : null,
        write: (viewport) => { if (viewport) rememberViewport(viewport); }
      });
    };
    if (positionWriter) editor.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    editor.dispatch({ effects: setSourceComments.of(sourceCommentMarksForFile(comments, filePath)) });
    appliedComments.current = { view: editor, comments, filePath };
    return () => {
      vimStatusCleanup.current?.();
      vimStatusCleanup.current = null;
      if (canSaveViewport()) rememberViewport(readSourceViewport(editor));
      positionWriter?.close();
      editor.scrollDOM.removeEventListener("scroll", onScroll);
      editor.destroy();
      view.current = null;
      appliedNativeSpellIgnores.current = null;
      appliedComments.current = null;
      restoredCursorView.current = null;
      pendingViewportRestore.current = null;
    };
  }, [filePath, i18n.resolvedLanguage, collaboration?.text, undoManager, cursorMemory]);

  // A dropped connection also makes the editor read-only. Reconfiguring keeps
  // its cursor, scroll position, folds and focus through the reconnect.
  useEffect(() => {
    const editor = view.current;
    if (editor && editability.current.get(editor.state) !== editabilityExtension) {
      editor.dispatch({ effects: editability.current.reconfigure(editabilityExtension) });
    }
  }, [editabilityExtension]);

  useEffect(() => {
    const editor = view.current;
    setLanguageLoadFailed(false);
    if (!editor || isLatexEditorFile(filePath) || /\.(?:bib|bst)$/i.test(filePath)) return;
    let cancelled = false;
    // Highlight the live document, not the source that was present when the
    // request began. Reconfiguration preserves edits, selection and undo state.
    void loadTextFileLanguage(filePath, editor.state.doc.line(1).text).then((extension) => {
      if (!cancelled && view.current === editor) editor.dispatch({ effects: auxiliaryLanguage.current.reconfigure(extension) });
    }).catch(() => {
      if (!cancelled && view.current === editor) setLanguageLoadFailed(true);
    });
    return () => { cancelled = true; };
  }, [filePath, i18n.resolvedLanguage, collaboration?.text, languageRetry]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const effects = displayExtensions.flatMap(([slot, extension]) =>
      slot.get(editor.state) === extension ? [] : [slot.reconfigure(extension)]);
    if (effects.length) editor.dispatch({ effects });
  }, [displayExtensions]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (appliedNativeSpellIgnores.current?.view === editor && appliedNativeSpellIgnores.current.extension === nativeSpellIgnoresExtension) return;
    appliedNativeSpellIgnores.current = { view: editor, extension: nativeSpellIgnoresExtension };
    editor.dispatch({ effects: nativeSpellIgnores.current.reconfigure(nativeSpellIgnoresExtension) });
  }, [nativeSpellIgnoresExtension]);

  // Appearance changes must not reinstall Vim or reset Insert/Visual mode.
  // Async results belong to one editor instance and one enable attempt.
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    vimStatusCleanup.current?.();
    vimStatusCleanup.current = null;
    if (!preferences.vimMode) {
      if (vimMode.current.get(editor.state) !== disabledVim) editor.dispatch({ effects: vimMode.current.reconfigure(disabledVim) });
      setVimStatus(""); setVimLoadState("off");
      return;
    }
    let cancelled = false;
    setVimStatus(""); setVimLoadState("loading");
    void loadVimSupport().then((support) => {
      if (cancelled || view.current !== editor) return;
      editor.dispatch({ effects: vimMode.current.reconfigure(support.createVimExtension(undoManager ? {
        undo: () => !readOnlyRef.current && undoManager.undo() !== null,
        redo: () => !readOnlyRef.current && undoManager.redo() !== null
      } : undefined)) });
      vimStatusCleanup.current = support.watchVimStatus(editor, setVimStatus);
      setVimLoadState("working");
      onVimActiveFileChangeRef.current?.(filePath);
    }).catch(() => {
      if (cancelled || view.current !== editor) return;
      vimStatusCleanup.current?.();
      vimStatusCleanup.current = null;
      if (vimMode.current.get(editor.state) !== disabledVim) editor.dispatch({ effects: vimMode.current.reconfigure(disabledVim) });
      setVimStatus(""); setVimLoadState("error");
      onVimActiveFileChangeRef.current?.(null);
    });
    return () => {
      cancelled = true;
      vimStatusCleanup.current?.();
      vimStatusCleanup.current = null;
      onVimActiveFileChangeRef.current?.(null);
    };
  }, [preferences.vimMode, filePath, i18n.resolvedLanguage, collaboration?.text, undoManager, vimRetry]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (liveDocumentRevisionRef && liveDocumentRevisionRef.current !== spellCheckRevision) return;
    if (spellCheckIssues.length === 0 && editor.state.field(spellCheckIssueMarks).size === 0) return;
    editor.dispatch({ effects: setSpellCheckIssues.of(spellCheckIssues) });
  }, [spellCheckIssues, spellCheckRevision, liveDocumentRevisionRef]);

  useEffect(() => {
    setSpellSuggestionMenu(null);
  }, [spellCheckIssues, filePath, readOnly, i18n.resolvedLanguage]);

  useEffect(() => {
    if (!spellSuggestionMenu) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(".spell-suggestions-menu")) return;
      setSpellSuggestionMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSpellSuggestionMenu(null);
    };
    const closeOnEditorScroll = (event: Event) => {
      // A long suggestion list may itself scroll; only moving the page/editor
      // invalidates its cached source-line coordinates.
      if (event.target instanceof Element && event.target.closest(".spell-suggestions-menu")) return;
      setSpellSuggestionMenu(null);
    };
    document.addEventListener("mousedown", closeOnOutsideClick, true);
    document.addEventListener("keydown", closeOnEscape, true);
    window.addEventListener("scroll", closeOnEditorScroll, { capture: true, passive: true });
    window.addEventListener("resize", closeOnEditorScroll);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick, true);
      document.removeEventListener("keydown", closeOnEscape, true);
      window.removeEventListener("scroll", closeOnEditorScroll, true);
      window.removeEventListener("resize", closeOnEditorScroll);
    };
  }, [spellSuggestionMenu, filePath]);

  useEffect(() => {
    const editor = view.current;
    if (collaboration || !editor || editor.state.doc.toString() === value) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: value },
      annotations: externalDocumentUpdate.of(true)
    });
  }, [value, collaboration]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (appliedComments.current?.view === editor && appliedComments.current.comments === comments
      && appliedComments.current.filePath === filePath) return;
    appliedComments.current = { view: editor, comments, filePath };
    editor.dispatch({ effects: setSourceComments.of(sourceCommentMarksForFile(comments, filePath)) });
  }, [comments, filePath]);

  // Agent ranges are only placed on the exact revision they were computed
  // for; otherwise the editor holds newer text, so the marks already there
  // stay where editing carried them and a fresh result is requested.
  const onAgentChangesStaleRef = useRef(onAgentChangesStale);
  onAgentChangesStaleRef.current = onAgentChangesStale;
  const onOpenAgentChangeRef = useRef(onOpenAgentChange);
  onOpenAgentChangeRef.current = onOpenAgentChange;
  const canOpenAgentChange = Boolean(onOpenAgentChange);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const changes = agentChanges?.changes ?? [];
    const matches = changes.length > 0 && sourceHash(editor.state.doc.toString()) === agentChanges!.sourceHash;
    const open = canOpenAgentChange ? { label: t("agents.openReview"), onOpen: (id: string) => onOpenAgentChangeRef.current?.(id) } : undefined;
    editor.dispatch({ effects: setAgentChangeMarks.of(changes.length ? { changes, activeId: activeAgentChangeId, open, restyleOnly: !matches } : null) });
    if (changes.length && !matches) onAgentChangesStaleRef.current?.();
  }, [agentChanges, activeAgentChangeId, canOpenAgentChange, filePath, i18n.resolvedLanguage, collaboration?.text, undoManager, cursorMemory]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || !cursorSourceReady || restoredCursorView.current === editor) return;
    restoredCursorView.current = editor;
    if (!cursorMemory || jumpTo || spellCheckJump) return;
    const remembered = cursorMemory.get(filePath);
    if (!remembered) return;
    const anchor = sourcePosition(editor.state, remembered.line, remembered.column);
    const viewport = remembered.viewport;
    if (viewport) {
      pendingViewportRestore.current = editor;
      editor.dispatch({ selection: { anchor } });
      // Use the anchor's new screen position after reflow. For a distant
      // anchor, scroll to its logical line first so CodeMirror renders it.
      const scroller = editor.scrollDOM;
      const measureViewport = (attempt: number) => editor.requestMeasure({
        key: scroller,
        read: () => {
          const target = viewport.anchor;
          if (pendingViewportRestore.current !== editor) return null;
          if (!target) return { top: viewport.top, retry: false };
          const pos = sourcePosition(editor.state, target.line, target.column);
          const coords = editor.coordsAtPos(pos, target.side);
          const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop * editor.scaleY;
          const y = coords?.top ?? editor.documentTop + editor.lineBlockAt(pos).top;
          const delta = (y - viewportTop) / editor.scaleY - target.offset;
          return { top: scroller.scrollTop + delta, retry: attempt < 2 && (!coords || Math.abs(delta) > 1) };
        },
        write: (measured) => {
          if (!measured || view.current !== editor || pendingViewportRestore.current !== editor) return;
          scroller.scrollTop = measured.top;
          scroller.scrollLeft = viewport.left;
          // Jumping to a newly rendered region can update CodeMirror's height
          // estimates for wrapped lines. Refine after that layout settles.
          if (measured.retry) requestAnimationFrame(() => {
            if (pendingViewportRestore.current === editor) measureViewport(attempt + 1);
          });
          else pendingViewportRestore.current = null;
        }
      });
      measureViewport(0);
    } else {
      editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor) });
    }
  }, [cursorMemory, cursorSourceReady, filePath, i18n.resolvedLanguage, collaboration?.text, undoManager, jumpTo, spellCheckJump]);

  // Explicit navigation takes precedence over the remembered viewport.
  useEffect(() => {
    const editor = view.current;
    if (!editor || !focusComment || focusComment.filePath !== filePath) return;
    const anchor = sourceCommentAnchorForId(editor.state, focusComment.id) ?? focusComment;
    if (anchor.orphaned) return;
    pendingViewportRestore.current = null;
    const from = Math.min(anchor.startOffset, editor.state.doc.length);
    const to = Math.min(Math.max(from, anchor.endOffset), editor.state.doc.length);
    editor.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
    editor.focus();
  }, [filePath, focusComment]);

  const revealedAgentChange = useRef(0);
  useEffect(() => {
    const editor = view.current;
    if (!editor || !agentChangeReveal || revealedAgentChange.current === agentChangeReveal.nonce) return;
    const start = agentChangeStart(editor.state, agentChangeReveal.id);
    if (start === null) return;
    revealedAgentChange.current = agentChangeReveal.nonce;
    pendingViewportRestore.current = null;
    editor.dispatch({ effects: EditorView.scrollIntoView(start, { y: "center", yMargin: 60 }) });
  }, [agentChangeReveal?.nonce, agentChanges]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || !jumpTo) return;
    pendingViewportRestore.current = null;
    const lineNumber = Math.max(1, Math.min(editor.state.doc.lines, jumpTo.line));
    const line = editor.state.doc.line(lineNumber);
    const position = Math.min(line.to, line.from + Math.max(0, jumpTo.column - 1));
    // Only search jumps have a selection, and only while the exact text is
    // still here. Line/column also work when the editor normalizes CRLF.
    const match = jumpTo.matchText?.replace(/\r\n?/g, "\n");
    const end = position + (match?.length ?? 0);
    const matches = match && lineNumber === jumpTo.line && jumpTo.column <= line.length + 1
      && end <= editor.state.doc.length && editor.state.doc.sliceString(position, end) === match;
    editor.dispatch({
      selection: { anchor: position, head: matches ? end : position },
      effects: EditorView.scrollIntoView(position, { y: "center", yMargin: 60 })
    });
    editor.focus();
    onSourceJumpHandled?.(jumpTo.nonce);
  }, [jumpTo, onSourceJumpHandled]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (!spellCheckJump) {
      if (editor.state.field(activeSpellCheckIssueMarks).size > 0) {
        editor.dispatch({ effects: setActiveSpellCheckIssue.of(null) });
      }
      return;
    }
    if (!cursorSourceReady) return;
    if (handledSpellCheckJumpNonce.current === spellCheckJump.nonce) return;
    if (liveDocumentRevisionRefProp.current && liveDocumentRevisionRefProp.current.current !== spellCheckRevisionRef.current) return;
    handledSpellCheckJumpNonce.current = spellCheckJump.nonce;
    pendingViewportRestore.current = null;
    const from = Math.max(0, Math.min(spellCheckJump.from, editor.state.doc.length));
    const to = Math.max(from, Math.min(spellCheckJump.to, editor.state.doc.length));
    editor.dispatch({
      selection: { anchor: from },
      effects: [
        setActiveSpellCheckIssue.of({ from, to }),
        EditorView.scrollIntoView(from, { y: "center", yMargin: 60 })
      ]
    });
    editor.focus();
  }, [spellCheckJump?.nonce, cursorSourceReady]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || searchRequest === 0 || searchRequest === handledSearchRequest.current) return;
    handledSearchRequest.current = searchRequest;
    openEditorSearch(editor);
    onSearchRequestHandledRef.current?.(searchRequest);
  }, [searchRequest]);

  const appearanceStyle = useMemo(() => ({
    fontFamily: editorFontStack(preferences.font),
    fontSize: `${preferences.fontSize}px`,
    lineHeight: preferences.lineHeight
  }), [preferences.font, preferences.fontSize, preferences.lineHeight]);

  // Tooltips no longer inherit from the editor shell; give their layer the
  // same font so completion lists keep the editor's family and size.
  useEffect(() => {
    const layer = tooltipLayer.current;
    if (!layer) return;
    layer.style.fontFamily = appearanceStyle.fontFamily;
    layer.style.fontSize = appearanceStyle.fontSize;
    layer.style.lineHeight = String(appearanceStyle.lineHeight);
  }, [appearanceStyle]);

  return <div className="editor-shell" data-editor-theme={theme} style={appearanceStyle}>
    <div className="editor-host" ref={host} />
    {languageLoadFailed && <div className="editor-language-notice" role="status">
      <span>{t("editor.languageLoadFailed")}</span><button type="button" onClick={() => setLanguageRetry((attempt) => attempt + 1)}>{t("common.retry")}</button>
    </div>}
    {spellSuggestionMenu && <SpellSuggestionsMenu issues={spellSuggestionMenu.issues} anchor={spellSuggestionMenu.anchor} readOnly={readOnly}
      onReplace={(issue, replacement) => { onSpellCheckReplaceRef.current(issue, replacement); setSpellSuggestionMenu(null); }} />}
    {preferences.vimMode && <div className="vim-editor-status" role="status" aria-live="polite">
      <span>{vimLoadState === "working" ? `--${vimStatus || "NORMAL"}--` : t(vimLoadState === "error" ? "editor.vimLoadFailed" : "editor.vimLoading")}</span>
      {vimLoadState === "error" && <button type="button" onClick={() => setVimRetry((attempt) => attempt + 1)}>{t("common.retry")}</button>}
    </div>}
  </div>;
}

function searchPhrases(t: TFunction): Record<string, string> {
  return {
    "Find": t("editor.search.find"),
    "Replace": t("editor.search.replace"),
    "next": t("editor.search.next"),
    "previous": t("editor.search.previous"),
    "match case": t("editor.search.matchCase"),
    "regexp": t("editor.search.regexp"),
    "by word": t("editor.search.wholeWord"),
    "replace": t("editor.search.replaceNext"),
    "replace all": t("editor.search.replaceAll"),
    "close": t("common.close"),
    "current match": t("editor.search.currentMatch"),
    "on line": t("editor.search.onLine"),
    "replaced match on line $": t("editor.search.replacedMatchOnLine"),
    "replaced $ matches": t("editor.search.replacedMatches"),
    "Go to line": t("editor.search.goToLine"),
    "go": t("editor.search.go")
  };
}

function editorAppearance(preferences: EditorPreferences, nativeSpellCheck: boolean, theme: Theme) {
  return [
    editorColorScheme(theme),
    EditorView.contentAttributes.of({
      // Browser checking is independent of Harper and follows the active provider.
      spellcheck: nativeSpellCheck ? "true" : "false",
      autocorrect: "off",
      autocapitalize: "off",
      autocomplete: "off",
      lang: "en-US"
    }),
    EditorView.theme({
      "&": { fontSize: `${preferences.fontSize}px` },
      ".cm-scroller": { fontFamily: "inherit", lineHeight: "inherit" },
      ".cm-content": { fontFamily: "inherit", fontSize: "inherit" },
      ".cm-gutters": { fontFamily: "inherit", fontSize: "inherit" }
    }),
    preferences.lineWrapping ? EditorView.lineWrapping : []
  ];
}

function citationHoverLabels(t: TFunction): CitationHoverLabels {
  return {
    loading: t("editor.citationHoverLoading"),
    unavailable: t("editor.citationHoverUnavailable"),
    inSource: t("editor.citationHoverInSource"),
    entryUnreadable: t("editor.citationHoverEntryUnreadable"),
    untitled: t("citationLibrary.untitled"),
    doi: t("editor.citationHoverDoi"),
    url: t("editor.citationHoverUrl"),
    openHint: t("editor.citationHoverOpenHint"),
    entry: (key) => t("editor.citationHoverEntry", { key }),
    notFound: (key) => t("editor.citationTargetNotFound", { key }),
    ...citationAuthorLabels(t)
  };
}

function referenceNavigationOptions(t: TFunction, citationHover = false): ReferenceNavigationSettings {
  return {
    enabled: true,
    citationHover,
    title: (reference) => reference.kind === "citation"
      ? t("editor.citationJumpHint", { key: reference.key })
      : t(reference.kind === "hypertarget" ? "editor.hypertargetJumpHint" : "editor.labelJumpHint", { key: reference.key })
  };
}

function buildSpellCheckIssueDecorations(issues: SpellCheckIssue[], documentLength: number): DecorationSet {
  const ranges = issues.filter((issue) => issue.from >= 0 && issue.to <= documentLength && issue.to > issue.from);
  return Decoration.set(ranges.map((issue) => Decoration.mark({
    class: issue.kind === "spelling" ? "cm-spell-error" : issue.kind === "latex" ? "cm-latex-writing-issue" : "cm-grammar-warning",
    attributes: {
      title: issue.message || issue.word,
      "data-spell-error": "true",
      "data-spell-kind": issue.kind,
      "data-spell-from": String(issue.from),
      "data-spell-to": String(issue.to)
    }
  }).range(issue.from, issue.to)), true);
}
