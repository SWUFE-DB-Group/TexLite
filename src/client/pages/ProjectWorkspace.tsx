import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError, isAbortError } from "../api";
import type { Comment, CommentMention, FileEntry, LatexCompletionIndex, Project, SiteConfig, User, WordCountResult } from "../types";
import i18n from "../i18n";
import { AlertTriangle, AlignLeft, BookMarked, Columns2, FileClock, FileCode2, FileText, GitBranch, GripVertical, Hash, LoaderCircle, MessageSquare, Moon, PanelLeftClose, PanelLeftOpen, Play, Search, Settings, Sun, X } from "lucide-react";
import { Group, Separator, type PanelImperativeHandle } from "react-resizable-panels";
import { loadEditorPreferences, preferredSpellCheckProvider, saveEditorPreferences, type EditorPreferences } from "../editorPreferences";
import { createLatexTextEdits, formatWithTexFmt, isFormattableLatexFile, isTexFmtError, reindentLatexSelection, type TexFmtFailureKind } from "../latexFormatter";
import { BibtexFormatterError, createBibtexTextEdits, formatBibtexInWorker } from "../bibtexFormatter";
import { formatDateTime } from "../dateTime";
import { CollaborativeEditBudgetError, type CollaborationSaveReceipt, type FormatLease, type ProjectCollaboration } from "../collaboration";
import { errorMessage } from "../errors";
import { countPlainText, usesPlainTextCount, type PlainTextCount } from "../workspace/plainTextCount";
import type { WordCountMode, WorkspaceLayout } from "../workspace/types";
import type { CompileCleanMode } from "../workspace/useProjectCompilation";
import { useProjectComments, type SourceSelection } from "../workspace/useProjectComments";
import { resolvePendingCommentFocus } from "../workspace/commentNavigation";
import { useProjectMentions } from "../workspace/useProjectMentions";
import { DiscussionQueryProvider } from "../workspace/DiscussionQueryProvider";
import { useWorkspaceRefresh } from "../workspace/useWorkspaceRefresh";
import { useProjectCollaboration } from "../workspace/useProjectCollaboration";
import { ProjectCollaborationSession } from "../workspace/ProjectCollaborationSession";
import { useTikzFigurePdf } from "../workspace/useTikzFigurePdf";
import { isStandaloneTikz } from "../../shared/tikzStandalone";
import { useProjectCompilation } from "../workspace/useProjectCompilation";
import { isEditableTextFile, parentFolders, pathContains, useProjectFiles } from "../workspace/useProjectFiles";
import { useSpellCheck } from "../workspace/useSpellCheck";
import { useHarperAvailability } from "../workspace/useHarperAvailability";
import { useChktex } from "../workspace/useChktex";
import { canSyncSourceToPdf, useSyncTeX } from "../workspace/useSyncTeX";
import { useWorkspaceLayout } from "../workspace/useWorkspaceLayout";
import { useWorkspacePanelLayout } from "../workspace/useWorkspacePanelLayout";
import type { SpellCheckIssue } from "../spellCheck";
import { supportsChktexChecks, supportsWritingChecks } from "../../shared/writingChecks";
import { loadPdfPreview, type WorkspacePreload } from "../workspacePreload";
import { hasDocumentClass as hasDocumentClassInSource } from "../latexRoot";
import { findLatexSourceIncludes } from "../../shared/latexDependencies";
import { WorkspaceTopbar } from "../workspace/WorkspaceTopbar";
import { WorkspaceSaveProgress } from "../workspace/workspaceSaveProgress";
import { collaborationSaveState } from "../workspace/collaborationStatus";
import { WorkspaceFilePanel } from "../workspace/WorkspaceFilePanel";
import { WorkspaceEditorPanel } from "../workspace/WorkspaceEditorPanel";
import type { WorkspaceFigurePdf } from "../workspace/WorkspaceEditorPanel";
import { notifyAgentTasksChanged, useAgentAccess } from "../agents/useAgentAccess";
import { commentAgentPrompt, type AgentPasteRequest } from "../agents/commentAgentPrompt";
import { useAgentChanges, type PendingAgentChange } from "../agents/useAgentChanges";
import { WorkspacePreviewPanel, type WorkspaceMarkdownPreview } from "../workspace/WorkspacePreviewPanel";
import { WorkspaceDialogs } from "../workspace/WorkspaceDialogs";
import { WorkspaceContextPanel } from "../workspace/WorkspaceContextPanel";
import { moveTab } from "../workspace/editorTabOrder";
import { createSourceCursorStore, type SourceCursorStore } from "../workspace/sourceCursorStore";
import { createSourceCursorMemory } from "../workspace/sourceCursorMemory";
import { createPdfViewMemory } from "../pdfViewMemory";
import { displayedPreviewSurface, isMarkdownPath } from "../workspace/markdownPreviewUtils";
import { useMarkdownPreviewPreference } from "../workspace/useMarkdownPreviewPreference";
import type { DiagnosticTab, PreviewSurface, PreviewTab, ProjectOutlineItem } from "../workspace/types";
import { workspaceOutlineForMainFile, type LoadedProjectOutline, type OutlineSourceSnapshot } from "../workspace/outlineState";
import { LazyModal } from "../LazyLoadBoundary";
const AgentTerminal = lazy(() => import("../workspace/AgentTerminal").then((module) => ({ default: module.AgentTerminal })));
import type { LatexReference } from "../../shared/latexReferences";
import type { SelectionHistoryTarget } from "../SelectionHistoryDialog";

import type { DrawioEditorHandle } from "../workspace/DrawioEditor";
import { loadDrawioEditor } from "../workspace/drawioLoader";
import { useWorkspaceCitationImport } from "../workspace/useWorkspaceCitationImport";
import type { QuickOpenCommand, QuickOpenMode } from "../QuickOpenDialog";
import { formatShortcutKey } from "../shortcuts";
import { listenForWorkspaceNavigation } from "../workspace/workspaceNavigationShortcuts";
import { workspaceSaveShortcutMode } from "../workspace/workspaceSaveShortcut";
import { captureFormattingSelection, matchesFormattingTarget, resolveFormattingSelection, resolveFormattingSelectionEdits, resumeFormatting, type FormattingTarget } from "../workspace/formattingTarget";
import { FileFormatConfirmation, useFileFormatConfirmation } from "../workspace/FileFormatConfirmation";
import { setTheme, useTheme } from "../theme";
import { DEFAULT_TEX_FMT_CONFIG } from "../../shared/texFmt";

const WordCountDialog = lazy(() => import("../workspace/WordCountDialog").then((module) => ({ default: module.WordCountDialog })));
const DrawioEditor = lazy(loadDrawioEditor);

interface FormatterRecovery { target: FormattingTarget; kind: TexFmtFailureKind; detail: string }
interface FormattedSource { formatted: string }
interface LoadOptions { signal?: AbortSignal; isCurrent?: () => boolean }
// Main-document detection, standalone TikZ detection, and the main-file
// fallback outline scan source text only after it has settled.
const SOURCE_ANALYSIS_DEBOUNCE_MS = 300;
// CodeMirror reads live edits straight from Y.Text via yCollab; defer React
// `content` materialization during bursts of typing so the full workspace does
// not re-render or flatten Y.Text on every keystroke, while bounding staleness
// during sustained typing (for example while Markdown preview is visible).
const CONTENT_SYNC_DEBOUNCE_MS = 180;
const CONTENT_SYNC_MAX_WAIT_MS = 450;

interface ProjectWorkspaceProps {
  site: SiteConfig;
  user: User;
  projectId: string;
  preload: WorkspacePreload | null;
  mentionId?: string | null;
  onMentionTargeted?: (mentionId: string) => void;
  onMentionsRead?: (count: number, all?: boolean) => void;
  onBack: () => void;
}

export function ProjectWorkspace(props: ProjectWorkspaceProps) {
  return <DiscussionQueryProvider key={`${props.user.id}:${props.projectId}`}><ProjectCollaborationSession projectId={props.projectId} user={props.user}>
    {(collaboration) => <ProjectWorkspaceController {...props} collaboration={collaboration} />}
  </ProjectCollaborationSession></DiscussionQueryProvider>;
}

function ProjectWorkspaceController({ site, user, projectId, preload, mentionId = null, onMentionTargeted, onMentionsRead, onBack, collaboration }: ProjectWorkspaceProps & {
  collaboration: ProjectCollaboration;
}) {
  const { t } = useTranslation();
  const currentProjectId = useRef(projectId);
  const agentAccess = useAgentAccess(user.id, projectId);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [agentPasteRequest, setAgentPasteRequest] = useState<AgentPasteRequest | null>(null);
  const finishAgentPaste = useCallback((id: number) => setAgentPasteRequest((current) => current?.id === id ? null : current), []);
  // The user's own coding-agent changes, reviewed manually in the agent panel
  // and highlighted in the editor until marked reviewed.
  const agentChanges = useAgentChanges(user.id, projectId, agentAccess.activeCount > 0, collaboration);
  const [activeAgentChangeId, setActiveAgentChangeId] = useState<string | null>(null);
  /** Scroll the editor to a change without taking keyboard focus from the agent panel. */
  const [agentChangeReveal, setAgentChangeReveal] = useState<{ id: string; path: string; nonce: number } | null>(null);
  const agentRevealNonce = useRef(0);
  /** Select a change in the agent panel's review, opening the panel if needed. */
  const [agentReviewFocus, setAgentReviewFocus] = useState<{ id: string; nonce: number } | null>(null);
  currentProjectId.current = projectId;
  const [projectSnapshot, setProject] = useState<Project | null>(null);
  const serverPermission = collaboration.serverPermission;
  const project = useMemo(() => projectSnapshot && serverPermission && projectSnapshot.permission !== serverPermission
    ? { ...projectSnapshot, permission: serverPermission } : projectSnapshot, [projectSnapshot, serverPermission]);
  const compileEngineRequest = useRef<AbortController | null>(null);
  const [changingCompileEngineFor, setChangingCompileEngineFor] = useState<string | null>(null);
  useEffect(() => () => { compileEngineRequest.current?.abort(); }, [projectId]);
  const updateSharedMemberCount = useCallback((projectId: string, count: number) => {
    setProject((current) => current?.id === projectId && current.sharedMemberCount !== count
      ? { ...current, sharedMemberCount: count } : current);
  }, []);
  useEffect(() => {
    document.title = project?.name ? `${site.siteName} | ${project.name}` : site.siteName;
    return () => {
      document.title = site.siteName;
    };
  }, [project?.name, site.siteName]);
  const [dictionaryWords, setDictionaryWords] = useState<string[]>([]);
  const [completionIndex, setCompletionIndex] = useState<LatexCompletionIndex | null>(null);
  const [projectOutline, setProjectOutline] = useState<LoadedProjectOutline>({ mainFile: "", items: [] });
  const [activeFile, setActiveFile] = useState("");
  const drawioEditor = useRef<DrawioEditorHandle>(null);
  const [activeMainFile, setActiveMainFile] = useState("");
  const [content, setContent] = useState("");
  const liveDocumentRevisionRef = useRef(0);
  const [contentDocumentRevision, setContentDocumentRevision] = useState(0);
  const flushContentSyncRef = useRef<() => void>(() => undefined);
  const [analysisSource, setAnalysisSource] = useState<OutlineSourceSnapshot>({ filePath: "", content: "" });
  const [rootIncludeState, setRootIncludeState] = useState<{ path: string; hasIncludes: boolean }>({ path: "", hasIncludes: false });
  const [loadedFile, setLoadedFile] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState("editor.saved");
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const lastSavedAtRef = useRef(lastSavedAt);
  lastSavedAtRef.current = lastSavedAt;
  const sourceCursorStoreRef = useRef<SourceCursorStore | null>(null);
  if (!sourceCursorStoreRef.current) sourceCursorStoreRef.current = createSourceCursorStore();
  const sourceCursorStore = sourceCursorStoreRef.current;
  const cursorMemory = useMemo(() => createSourceCursorMemory(user.id, projectId), [user.id, projectId]);
  const pdfViewMemory = useMemo(() => createPdfViewMemory(user.id, projectId, activeMainFile), [user.id, projectId, activeMainFile]);
  const [previewTab, setPreviewTab] = useState<Exclude<PreviewSurface, "markdown">>("pdf");
  const [diagnosticTab, setDiagnosticTab] = useState<DiagnosticTab>("log");
  const selectPreviewTab = (next: PreviewTab | "diagnostics"): void => {
    if (next === "pdf") {
      setPreviewTab("pdf");
      return;
    }
    if (next === "diagnostics") {
      setPreviewTab("diagnostics");
      return;
    }
    setDiagnosticTab(next);
    setPreviewTab("diagnostics");
  };
  const { workspaceLayout, setWorkspaceLayout, phone } = useWorkspaceLayout(user.id, projectId);
  const siteTheme = useTheme();
  const [markdownPreferred, setMarkdownPreferred] = useMarkdownPreviewPreference(user.id, projectId);
  const markdownActive = isMarkdownPath(activeFile);
  const previewSurface = displayedPreviewSurface(previewTab, markdownActive, markdownPreferred);
  /** A tab chosen in the preview header, which also records the Markdown preference. */
  const choosePreviewSurface = (next: PreviewTab | PreviewSurface): void => {
    if (next === "markdown") {
      flushContentSyncRef.current();
      setMarkdownPreferred(true);
    } else if (next === "pdf" && markdownActive) setMarkdownPreferred(false);
    selectPreviewTab(next === "markdown" ? "pdf" : next);
  };
  const [markdownReveal, setMarkdownReveal] = useState<{ line: number; nonce: number } | null>(null);
  const [phoneFilesOpen, setPhoneFilesOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selection, setSelectionState] = useState<SourceSelection>({ selectedText: "", startOffset: 0, endOffset: 0 });
  const selectionRef = useRef<SourceSelection>({ selectedText: "", startOffset: 0, endOffset: 0 });
  const setSelection = (next: SourceSelection): void => {
    const current = selectionRef.current;
    if (current.selectedText === next.selectedText
      && current.startOffset === next.startOffset
      && current.endOffset === next.endOffset) return;
    const wasCollapsed = !current.selectedText && current.startOffset === current.endOffset;
    const isCollapsed = !next.selectedText && next.startOffset === next.endOffset;
    selectionRef.current = next;
    // Moving a collapsed caret does not change any workspace selection UI;
    // cursor position is tracked separately in sourceCursorStore.
    if (wasCollapsed && isCollapsed) return;
    setSelectionState(next);
  };
  const [sidePanel, setSidePanel] = useState<"comments" | "settings" | null>(null);
  const [commentsHost, setCommentsHost] = useState<HTMLDivElement | null>(null);
  const [singleCommentId, setSingleCommentId] = useState<string | null>(null);
  const [targetMention, setTargetMention] = useState<CommentMention | null>(null);
  const [pendingCommentFocus, setPendingCommentFocus] = useState<Comment | null>(null);
  // Drawer-only focus must not select the entire annotated range in the editor.
  const [sourceCommentTarget, setSourceCommentTarget] = useState<{ id: string; filePath: string; nonce: number } | null>(null);
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [gitOpen, setGitOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectionHistoryTarget, setSelectionHistoryTarget] = useState<SelectionHistoryTarget | null>(null);
  const [citationLibraryOpen, setCitationLibraryOpen] = useState(false);
  const [cleanMode, setCleanMode] = useState<CompileCleanMode | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [vimActiveFile, setVimActiveFile] = useState<string | null>(null);
  const [quickOpenRequest, setQuickOpenRequest] = useState<{ mode: QuickOpenMode; nonce: number }>({ mode: "files", nonce: 0 });
  const openQuickOpenInMode = useCallback((mode: QuickOpenMode) => {
    setQuickOpenRequest((current) => ({ mode, nonce: current.nonce + 1 }));
    setQuickOpen(true);
  }, []);
  const [tikzGalleryOpen, setTikzGalleryOpen] = useState(false);
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);
  const [wordCountOpen, setWordCountOpen] = useState(false);
  const [wordCountMode, setWordCountMode] = useState<WordCountMode>("full");
  const [wordCountPath, setWordCountPath] = useState("");
  const [wordCountBusy, setWordCountBusy] = useState(false);
  const [wordCountError, setWordCountError] = useState("");
  const [wordCountResult, setWordCountResult] = useState<WordCountResult | null>(null);
  const [wordCountPlainResult, setWordCountPlainResult] = useState<PlainTextCount | null>(null);
  const [formatting, setFormatting] = useState(false);
  const [formatterRecovery, setFormatterRecovery] = useState<FormatterRecovery | null>(null);
  const formatterRecoveryRef = useRef(formatterRecovery);
  formatterRecoveryRef.current = formatterRecovery;
  useEffect(() => () => { formatterRecoveryRef.current = null; }, []);
  const [permissionDowngradeBusy, setPermissionDowngradeBusy] = useState(false);
  const [permissionDowngradeError, setPermissionDowngradeError] = useState("");
  const [editorPreferences, setEditorPreferences] = useState<EditorPreferences>(() => loadEditorPreferences(user.id, projectId));
  useEffect(() => {
    const root = document.documentElement;
    const value = editorPreferences.showTooltips ? "on" : "off";
    root.setAttribute("data-texlite-tooltips", value);
    return () => {
      // Do not clear a value installed by a subsequently mounted workspace.
      if (root.getAttribute("data-texlite-tooltips") === value) root.removeAttribute("data-texlite-tooltips");
    };
  }, [editorPreferences.showTooltips]);
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const openTabsRef = useRef<string[]>([]);
  openTabsRef.current = openTabs;
  const uploadInput = useRef<HTMLInputElement>(null);
  const filesPanel = useRef<PanelImperativeHandle>(null);
  const saveProgress = useRef(new WorkspaceSaveProgress());
  const discardingDraftRef = useRef(false);
  const activeFileRef = useRef("");
  const activeMainFileRef = useRef("");
  const openSourceFileRef = useRef<(path: string) => void>(() => undefined);
  const workspaceLayoutRef = useRef<WorkspaceLayout>(workspaceLayout);
  const projectLoadSequence = useRef(0);
  const completionRequest = useRef<AbortController | null>(null);
  const completionScope = useRef<{ root: string; file: string } | null>(null);
  const outlineRequest = useRef<AbortController | null>(null);
  const wordCountRequest = useRef<AbortController | null>(null);
  const mentionTargetRequest = useRef<AbortController | null>(null);
  const referenceNavigationRequest = useRef<AbortController | null>(null);
  const handledMentionTargetId = useRef<string | null>(null);
  const formattingRef = useRef(false);
  const formattingTaskRef = useRef<Promise<void> | null>(null);
  const onBackRef = useRef(onBack);
  const onMentionTargetedRef = useRef(onMentionTargeted);
  const onMentionsReadRef = useRef(onMentionsRead);
  onBackRef.current = onBack;
  onMentionTargetedRef.current = onMentionTargeted;
  onMentionsReadRef.current = onMentionsRead;
  activeFileRef.current = activeFile;
  activeMainFileRef.current = activeMainFile;
  workspaceLayoutRef.current = workspaceLayout;

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const updateSourceCursor = useCallback((line: number, column: number, offset = 0) => {
    sourceCursorStore.update(line, column, offset);
  }, [sourceCursorStore]);

  useEffect(() => () => sourceCursorStore.dispose(), [sourceCursorStore]);
  useEffect(() => {
    window.addEventListener("pagehide", cursorMemory.flush);
    return () => {
      window.removeEventListener("pagehide", cursorMemory.flush);
      cursorMemory.flush();
    };
  }, [cursorMemory]);

  useEffect(() => () => {
    referenceNavigationRequest.current?.abort();
    referenceNavigationRequest.current = null;
  }, []);

  const updateOpenTabs = (updater: (current: string[]) => string[]) => {
    const current = openTabsRef.current;
    const next = updater(current);
    if (next === current) return;
    openTabsRef.current = next;
    setOpenTabs(next);
  };

  useEffect(() => {
    // ProjectWorkspace can stay mounted while the route changes. Never carry
    // tabs from the previous project into the new file tree.
    openTabsRef.current = [];
    setOpenTabs([]);
    setFormatterRecovery(null);
    setSelectionHistoryTarget(null);
    wordCountRequest.current?.abort();
    wordCountRequest.current = null;
    mentionTargetRequest.current?.abort();
    mentionTargetRequest.current = null;
    referenceNavigationRequest.current?.abort();
    referenceNavigationRequest.current = null;
    handledMentionTargetId.current = null;
    setTargetMention(null);
    setPendingCommentFocus(null);
    setSourceCommentTarget(null);
    setWordCountOpen(false);
    setWordCountBusy(false);
    setWordCountError("");
    setWordCountResult(null);
    setWordCountPlainResult(null);
  }, [projectId]);

  const closeTab = (tabPath: string) => {
    const current = openTabsRef.current;
    const index = current.indexOf(tabPath);
    if (index < 0) return;
    const nextTabs = current.filter((p) => p !== tabPath);
    openTabsRef.current = nextTabs;
    setOpenTabs(nextTabs);
    if (activeFileRef.current !== tabPath) return;
    const nextActive = nextTabs.length > 0
      ? nextTabs[Math.min(index, nextTabs.length - 1)]
      : project?.mainFile ?? "";
    setActiveFile(nextActive);
  };

  const updateProjectPermission = useCallback((permission: Project["permission"]) => {
    setProject((current) => current?.id === projectId && current.permission !== permission
      ? { ...current, permission } : current);
  }, [projectId]);

  const {
    status: collaborationStatus,
    synced: collaborationSynced,
    activeSessions,
    formatLeaseStates,
    compileState,
    setCompileState,
    filesEvent,
    persistedSourceSizes,
    commentsRevision,
    historyWarning,
    dictionaryRevision,
    compilerSettingsRevision,
    localDraftReady,
    permission: collaborationPermission,
    reconnect: reconnectCollaboration,
    protocolUpgradeRequired,
    draftResetFailed,
    permissionDowngrade,
    dismissPermissionDowngrade: dismissLocalDraftNotice,
    discardLocalDraft
  } = useProjectCollaboration(collaboration, activeMainFile, projectSnapshot?.permission ?? "read", project?.id === projectId, updateProjectPermission);

  const refreshWorkspace = useWorkspaceRefresh(projectId, collaborationStatus);
  const { unreadMentions, mentionsError, markMentionRead, markAllMentionsRead } = useProjectMentions(projectId, commentsRevision, setError,
    (count, all) => onMentionsReadRef.current?.(count, all));

  const {
    pdfTarget, pdfViewport, sourceJump, setPdfViewport, resetPdfViewport, clearPdfViewport,
    jumpToSource, finishSourceJump, syncSourceToPdf, syncPdfToSource, syncVisiblePdfToSource
  } = useSyncTeX({
    projectId,
    mainFile: activeMainFile,
    activeFile,
    onOpenSourceFile: (path) => openSourceFileRef.current(path),
    onError: setError,
    onShowPdf: () => {
      selectPreviewTab("pdf");
      if (phone) setWorkspaceLayout("pdf-only");
    },
    onShowEditor: () => {
      if (workspaceLayoutRef.current === "pdf-only") setWorkspaceLayout("editor-pdf");
    }
  });

  const writingSourceReady = Boolean(project && activeFile && loadedFile === activeFile && collaborationSynced);
  const chktexActive = writingSourceReady && Boolean(project?.chktexEnabled) && supportsChktexChecks(activeFile);
  const harper = useHarperAvailability(projectId, project?.id === projectId &&
    (sidePanel === "settings" || (editorPreferences.spellCheck && editorPreferences.spellCheckProvider !== "browser")));
  const spellingActive = project?.id === projectId && loadedFile === activeFile && editorPreferences.spellCheck && supportsWritingChecks(activeFile);
  const harperAvailable = harper.status === "available";
  const spellingProvider = preferredSpellCheckProvider(editorPreferences.spellCheckProvider, harperAvailable);
  const harperActive = writingSourceReady && spellingActive && spellingProvider === "harper" && harperAvailable;
  const chktex = useChktex({
    active: chktexActive,
    enabled: Boolean(project?.chktexEnabled),
    projectId,
    activeFile,
    content,
    contentRevision: contentDocumentRevision,
    liveRevisionRef: liveDocumentRevisionRef
  });

  const spellCheck = useSpellCheck({
    active: harperActive || chktexActive,
    harperEnabled: harperActive,
    projectId,
    activeFile,
    content,
    contentRevision: contentDocumentRevision,
    liveRevisionRef: liveDocumentRevisionRef,
    dictionaryWords,
    chktex
  });

  useEffect(() => {
    setEditorPreferences(loadEditorPreferences(user.id, projectId));
  }, [user.id, projectId]);

  const updateEditorContent = (next: string) => {
    setContent(next);
  };

  useEffect(() => {
    if (!activeFile || loadedFile !== activeFile) {
      setAnalysisSource((current) => current.filePath || current.content ? { filePath: "", content: "" } : current);
      return;
    }
    const filePath = activeFile;
    const snapshot = content;
    const timer = window.setTimeout(() => {
      setAnalysisSource((current) => current.filePath === filePath && current.content === snapshot
        ? current
        : { filePath, content: snapshot });
    }, SOURCE_ANALYSIS_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [activeFile, loadedFile, content]);

  useLayoutEffect(() => {
    activeFileRef.current = activeFile;
    sourceCursorStore.reset();
    setSelection({ selectedText: "", startOffset: 0, endOffset: 0 });
  }, [activeFile, sourceCursorStore]);

  useEffect(() => {
    if (!editorPreferences.openFilesInTabs) {
      if (openTabsRef.current.length > 0) {
        openTabsRef.current = [];
        setOpenTabs([]);
      }
      return;
    }
    if (activeFile) {
      updateOpenTabs((current) => current.includes(activeFile) ? current : [...current, activeFile]);
    }
  }, [activeFile, editorPreferences.openFilesInTabs, projectId]);

  useEffect(() => {
    if (!dirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (discardingDraftRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (collaborationStatus !== "disconnected") return;
    const controller = new AbortController();
    void api<{ project: Project }>(`/api/projects/${projectId}`, { signal: controller.signal })
      .then(({ project: currentProject }) => {
        if (!controller.signal.aborted) {
          setProject(currentProject);
          setError("");
        }
      })
      .catch((error) => {
        if (isAbortError(error)) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setError(errorMessage(error));
          onBackRef.current();
          return;
        }
        setError(t("errors.collaborationUnavailable"));
      });
    return () => controller.abort();
  }, [collaborationStatus, projectId, t]);

  const loadCompletionIndex = async (options: LoadOptions = {}, mainFile = activeMainFileRef.current) => {
    completionRequest.current?.abort();
    completionRequest.current = null;
    const controller = new AbortController();
    completionRequest.current = controller;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const current = () => !signal.aborted && completionRequest.current === controller && (!options.isCurrent || options.isCurrent());
    try {
      const query = mainFile ? `?mainFile=${encodeURIComponent(mainFile)}` : "";
      const result = await api<{ index: LatexCompletionIndex }>(`/api/projects/${projectId}/completions${query}`, { signal });
      if (current()) setCompletionIndex(result.index);
    } catch (error) {
      if (isAbortError(error)) return;
      if (current()) setCompletionIndex(null);
    } finally {
      if (completionRequest.current === controller) completionRequest.current = null;
    }
  };
  const loadProjectOutline = async (options: LoadOptions = {}, mainFile = activeMainFileRef.current) => {
    outlineRequest.current?.abort();
    outlineRequest.current = null;
    const controller = options.signal ? null : new AbortController();
    if (controller) outlineRequest.current = controller;
    try {
      const query = mainFile ? `?mainFile=${encodeURIComponent(mainFile)}` : "";
      const result = await api<{ outline: ProjectOutlineItem[] }>(`/api/projects/${projectId}/outline${query}`, { signal: options.signal ?? controller?.signal });
      // A slow response for a root the user has since left must not replace
      // the current main document's outline.
      if ((!options.isCurrent || options.isCurrent()) && activeMainFileRef.current === mainFile) {
        setProjectOutline({ mainFile, items: result.outline });
      }
    } catch (error) {
      // Keep the last successfully loaded outline on a transient failure.
      // The scoped resolver below will never substitute another open file's
      // headings for this root document.
      if (isAbortError(error)) return;
    } finally {
      if (controller && outlineRequest.current === controller) outlineRequest.current = null;
    }
  };
  const loadDictionary = async (signal: AbortSignal) => {
    const result = await api<{ words: string[] }>(`/api/projects/${projectId}/dictionary`, { signal });
    if (!signal.aborted) setDictionaryWords(result.words);
  };
  useEffect(() => {
    let cancelled = false;
    const sequence = ++projectLoadSequence.current;
    const controller = new AbortController();
    const isCurrent = () => !cancelled && projectLoadSequence.current === sequence;
    completionScope.current = null;
    let projectLoaded = false;
    let initialMainFile = "";
    setProject(null); setFiles([]); setProjectOutline({ mainFile: "", items: [] }); setActiveFile(""); setActiveMainFile(""); setRootIncludeState({ path: "", hasIncludes: false }); setContent(""); setLoadedFile(""); setCompileState(null);
    clearPdfViewport(); setCompletionIndex(null); setDictionaryWords([]);
    void loadPdfPreview();
    const projectRequest = (preload?.projectId === projectId
      ? preload.project
      : api<{ project: Project }>(`/api/projects/${projectId}`, { signal: controller.signal })).then((result) => {
      if (!isCurrent()) return;
      projectLoaded = true;
      initialMainFile = result.project.mainFile;
      setProject(result.project);
      setActiveFile(result.project.mainFile);
      activeMainFileRef.current = result.project.mainFile;
      setActiveMainFile(result.project.mainFile);
      setExpandedFolders(new Set(parentFolders(result.project.mainFile)));
    }).catch((e) => { if (isCurrent()) setError(errorMessage(e)); });
    const filesLoadRequest = api<{ files: FileEntry[] }>(`/api/projects/${projectId}/files`, { signal: controller.signal })
      .then((result) => { if (isCurrent()) setFiles(result.files); })
      .catch((e) => { if (isCurrent()) setError(errorMessage(e)); });
    let cancelDictionary: (() => void) | undefined;
    let deferredTimer: number | null = null;
    void Promise.allSettled([projectRequest, filesLoadRequest]).then(() => {
      if (!isCurrent() || !projectLoaded) return;
      // Completion indexing reads the whole project. Let the critical editor
      // and retained-PDF requests finish and paint before starting these.
      deferredTimer = window.setTimeout(() => {
        if (!isCurrent()) return;
        const root = activeMainFileRef.current || initialMainFile;
        completionScope.current = { root, file: activeFileRef.current || initialMainFile };
        void loadCompletionIndex({ signal: controller.signal, isCurrent }, root);
        cancelDictionary = refreshWorkspace("dictionary", loadDictionary);
      }, 0);
    });
    return () => {
      cancelled = true;
      if (deferredTimer !== null) window.clearTimeout(deferredTimer);
      cancelDictionary?.();
      controller.abort();
      completionRequest.current?.abort(); completionRequest.current = null;
      outlineRequest.current?.abort(); outlineRequest.current = null;
    };
  }, [projectId, preload]);

  // The deferred request owns initial load. Later file switches pick up
  // newly defined symbols, and a root switch can change bibliography scope.
  useEffect(() => {
    const previous = completionScope.current;
    if (!previous || project?.id !== projectId) return;
    completionScope.current = { root: activeMainFile, file: activeFile };
    if (activeMainFile !== previous.root || (activeFile && activeFile !== previous.file)) {
      void loadCompletionIndex({}, activeMainFile);
    }
  }, [activeFile, activeMainFile, project?.id, projectId]);

  // A project-list @ badge carries one notification id in the route. Resolve
  // it to a real file/thread here, but deliberately do not mark it read: that
  // remains an explicit action in the source-comments panel.
  useEffect(() => {
    if (!mentionId || !project) return;
    mentionTargetRequest.current?.abort();
    const controller = new AbortController();
    mentionTargetRequest.current = controller;
    void api<{ mention: CommentMention }>(`/api/projects/${projectId}/mentions/${encodeURIComponent(mentionId)}`, { signal: controller.signal })
      .then(({ mention }) => {
        if (controller.signal.aborted) return;
        setTargetMention(mention);
        setSingleCommentId(null);
        setSidePanel("comments");
        setActiveFile(mention.filePath);
        onMentionTargetedRef.current?.(mention.id);
      })
      .catch((mentionError) => {
        if (isAbortError(mentionError) || controller.signal.aborted) return;
        setError(errorMessage(mentionError));
        onMentionTargetedRef.current?.(mentionId);
      })
      .finally(() => {
        if (mentionTargetRequest.current === controller) mentionTargetRequest.current = null;
      });
    return () => controller.abort();
  }, [mentionId, project?.id, projectId]);

  useEffect(() => {
    if (dictionaryRevision) return refreshWorkspace("dictionary", loadDictionary);
  }, [dictionaryRevision, projectId, refreshWorkspace]);

  useEffect(() => {
    if (!compilerSettingsRevision) return;
    return refreshWorkspace("settings", async (signal) => {
      const { project: settings } = await api<{ project: Project }>(`/api/projects/${projectId}`, { signal });
      if (signal.aborted) return;
      setProject((current) => current?.id === projectId
        ? { ...current, mainFile: settings.mainFile, engine: settings.engine, chktexEnabled: settings.chktexEnabled, texFmtConfig: settings.texFmtConfig }
        : current);
    }, (error) => setError(errorMessage(error)));
  }, [compilerSettingsRevision, projectId, refreshWorkspace]);

  useEffect(() => {
    if (!filesEvent) return;
    const deletedActiveFile = filesEvent.kind === "delete" && Boolean(filesEvent.path)
      && pathContains(filesEvent.path!, activeFileRef.current);
    const deletedCompileTarget = filesEvent.kind === "delete" && Boolean(filesEvent.path)
      && pathContains(filesEvent.path!, activeMainFileRef.current);
    if (filesEvent.kind === "move" && filesEvent.source && filesEvent.destination) {
      agentChanges.refresh();
      const source = filesEvent.source;
      const destination = filesEvent.destination;
      cursorMemory.move(source, destination);
      collaboration.releaseUndoManagers(source);
      const remap = (value: string) => value === source
        ? destination
        : value.startsWith(`${source}/`) ? `${destination}${value.slice(source.length)}` : value;
      setActiveFile((current) => remap(current));
      setActiveMainFile((current) => remap(current));
      setSelectedFolder((current) => current ? remap(current) : current);
      setSelectedFile((current) => current ? remap(current) : current);
      updateOpenTabs((current) => current.map(remap));
    }
    if (deletedActiveFile) {
      setActiveFile("");
      setLoadedFile("");
      updateEditorContent("");
      setNotice(t("editor.fileDeletedByCollaborator", { path: filesEvent.path }));
    }
    if (filesEvent.kind === "delete" && filesEvent.path) {
      cursorMemory.remove(filesEvent.path);
      collaboration.releaseUndoManagers(filesEvent.path);
      agentChanges.forgetPath(filesEvent.path);
      setDrawioPath((current) => current && pathContains(filesEvent.path!, current) ? null : current);
      setSelectedFolder((current) => current && pathContains(filesEvent.path!, current) ? null : current);
      setSelectedFile((current) => pathContains(filesEvent.path!, current) ? "" : current);
      setResourcePreview((current) => current && pathContains(filesEvent.path!, current.path) ? null : current);
      updateOpenTabs((current) => current.filter((filePath) => !pathContains(filesEvent.path!, filePath)));
    }
    return refreshWorkspace("files", async (signal) => {
      const isCurrent = () => !signal.aborted;
      const [nextFiles, projectResult] = await Promise.all([
        loadFiles({ signal, isCurrent }),
        api<{ project: Project }>(`/api/projects/${projectId}`, { signal })
      ]);
      if (signal.aborted || !nextFiles) return;
      setProject(projectResult.project);
      const mainFile = deletedCompileTarget && pathContains(filesEvent.path!, activeMainFileRef.current)
        ? projectResult.project.mainFile : activeMainFileRef.current;
      if (deletedCompileTarget) setActiveMainFile(mainFile);
      if (deletedActiveFile) {
        const fallback = nextFiles.find((entry) => entry.type === "file" && entry.path === projectResult.project.mainFile)
          ?? nextFiles.find((entry) => entry.type === "file" && isEditableTextFile(entry.path, entry.textContent)
            && (entry.size ?? 0) <= site.maxCollaborativeFileSizeMB * 1024 * 1024);
        setActiveFile((current) => current || fallback?.path || "");
      }
      void loadCompletionIndex({ signal, isCurrent });
      void loadProjectOutline({ signal, isCurrent }, mainFile);
    });
  }, [filesEvent?.revision, projectId, refreshWorkspace]);

  const autosaveTimerRef = useRef<number | null>(null);
  const clearAutosaveTimer = () => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  };
  const scheduleAutosaveRef = useRef<() => void>(() => undefined);

  const canEditProject = Boolean(project && project.permission !== "read" && collaborationPermission !== "read");
  const canEditProjectRef = useRef(canEditProject);
  canEditProjectRef.current = canEditProject;

  useEffect(() => {
    if (!activeFile) return;
    if (!canEditProject) {
      const hasLocalDraft = saveProgress.current.pending || collaboration.hasWritableDraft || collaboration.hasRecoveredWritableDraft;
      setSaveState((current) => current === "editor.loading"
        ? current
        : hasLocalDraft ? "editor.localDraft" : (lastSavedAtRef.current ? "editor.savedAt" : "editor.saved"));
    } else if (saveProgress.current.pending || collaboration.hasRecoveredWritableDraft) {
      setSaveState((current) => current === "editor.loading" || current === "editor.saving" ? current : "editor.pending");
    } else {
      setSaveState(current => current === "editor.localDraft"
        ? (lastSavedAtRef.current ? "editor.savedAt" : "editor.saved") : current);
    }
  }, [activeFile, canEditProject, collaboration, localDraftReady]);

  useEffect(() => {
    collaboration.setActiveFile(activeFile);
    liveDocumentRevisionRef.current += 1;
    flushContentSyncRef.current = () => undefined;
    if (!activeFile) return;
    setLoadedFile(""); setSaveState("editor.loading");
    const sharedText = collaboration.getText(activeFile);
    let initialized = false;
    let contentSyncTimer: number | null = null;
    let contentSyncDeadline = 0;
    const flushContentSync = () => {
      if (contentSyncTimer !== null) {
        window.clearTimeout(contentSyncTimer);
        contentSyncTimer = null;
      }
      contentSyncDeadline = 0;
      const revision = liveDocumentRevisionRef.current;
      updateEditorContent(sharedText.toString());
      setContentDocumentRevision(revision);
    };
    const syncContentNow = () => {
      flushContentSync();
      setLoadedFile(activeFile);
    };
    flushContentSyncRef.current = () => {
      if (contentSyncTimer !== null) flushContentSync();
    };
    const updateContent = (_event?: unknown, transaction?: { local: boolean }) => {
      if (transaction) liveDocumentRevisionRef.current += 1;
      if (!initialized || !transaction) {
        initialized = true;
        syncContentNow();
      } else {
        const now = Date.now();
        if (contentSyncDeadline === 0) contentSyncDeadline = now + CONTENT_SYNC_MAX_WAIT_MS;
        const delay = Math.max(0, Math.min(CONTENT_SYNC_DEBOUNCE_MS, contentSyncDeadline - now));
        if (contentSyncTimer !== null) window.clearTimeout(contentSyncTimer);
        contentSyncTimer = window.setTimeout(flushContentSync, delay);
      }
      if (transaction?.local && canEditProjectRef.current) {
        saveProgress.current.edited();
        setDirty(true);
        setSaveState("editor.pending");
        scheduleAutosaveRef.current();
      } else if (!canEditProjectRef.current) {
        const hasLocalDraft = saveProgress.current.pending || collaboration.hasWritableDraft || collaboration.hasRecoveredWritableDraft;
        setSaveState(hasLocalDraft ? "editor.localDraft" : (lastSavedAtRef.current ? "editor.savedAt" : "editor.saved"));
      } else if (!saveProgress.current.pending && !collaboration.hasRecoveredWritableDraft) {
        setSaveState(lastSavedAtRef.current ? "editor.savedAt" : "editor.saved");
      } else if (!transaction) {
        setSaveState("editor.pending");
      }
    };
    sharedText.observe(updateContent);
    if (collaborationSynced || localDraftReady) updateContent();
    return () => {
      flushContentSyncRef.current = () => undefined;
      if (contentSyncTimer !== null) window.clearTimeout(contentSyncTimer);
      sharedText.unobserve(updateContent);
    };
  }, [activeFile, collaboration, collaborationSynced, localDraftReady]);

  const persistPendingEdits = async (onFailure?: (error: unknown) => void): Promise<CollaborationSaveReceipt> => {
    const attempt = saveProgress.current.begin();
    let receipt: CollaborationSaveReceipt;
    try {
      if (!collaborationSynced) throw new Error("Collaboration is not synchronized");
      receipt = await collaboration.flush();
    } catch (error) {
      if (attempt.shouldReportFailure()) onFailure?.(error);
      throw error;
    }
    const status = attempt.succeed();
    if (!status) return receipt;
    lastSavedAtRef.current = receipt.persistedAt;
    setLastSavedAt(receipt.persistedAt);
    if (/\.tex$/i.test(activeFileRef.current)) void loadProjectOutline();
    if (status === "saved") {
      clearAutosaveTimer();
      setDirty(false);
      setSaveState("editor.savedAt");
    } else {
      setSaveState("editor.pending");
      if (autosaveTimerRef.current === null) scheduleAutosaveRef.current();
    }
    return receipt;
  };

  scheduleAutosaveRef.current = () => {
    clearAutosaveTimer();
    if (!activeFile || !collaborationSynced || !canEditProjectRef.current) return;
    setSaveState("editor.pending");
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null;
      setSaveState("editor.saving");
      void persistPendingEdits(() => {
        if (canEditProjectRef.current) setSaveState("editor.saveFailed");
      }).catch(() => undefined);
    }, 750);
  };

  useEffect(() => {
    if ((!dirty && !collaboration.hasRecoveredWritableDraft) || !activeFile
      || !collaborationSynced || !canEditProject) {
      clearAutosaveTimer();
      return;
    }
    scheduleAutosaveRef.current();
    return clearAutosaveTimer;
  }, [dirty, activeFile, collaborationSynced, canEditProject, collaboration, localDraftReady]);

  const save = async (): Promise<boolean> => {
    if (!project || project.permission === "read" || collaborationPermission === "read" || !collaborationSynced || !activeFile) return false;
    setSaveState("editor.saving");
    try {
      await persistPendingEdits(() => {
        if (canEditProjectRef.current) setSaveState("editor.saveFailed");
      });
      void loadCompletionIndex();
      return true;
    } catch (saveError) {
      // Explicit actions (compile, copy, delete, manual save) abort when save()
      // returns false; always surface the error even if topbar status moved on.
      setError(errorMessage(saveError) || t("errors.collaborationUnavailable"));
      return false;
    }
  };
  const plainWordCount = usesPlainTextCount(activeFile);
  const requestWordCount = async (mode: WordCountMode): Promise<void> => {
    if (!project || wordCountBusy) return;
    const filePath = mode === "full" && !plainWordCount
      ? (activeMainFileRef.current || project.mainFile)
      : activeFileRef.current;
    const selectedText = mode === "selection" ? selectionRef.current.selectedText : "";
    if (!filePath) return;
    if (mode === "selection" && (!selectedText.trim() || !(plainWordCount || /\.(?:tex|sty|cls)$/i.test(filePath)))) {
      setNotice(t("editor.wordCountSelectionEmpty"));
      return;
    }
    if (plainWordCount) {
      if (mode === "full" && loadedFile !== activeFile) return;
      setWordCountMode(mode);
      setWordCountPath(filePath);
      setWordCountResult(null);
      setWordCountError("");
      const sourceText = mode === "full" ? collaboration.getText(filePath).toString() : selectedText;
      setWordCountPlainResult(countPlainText(sourceText));
      setWordCountOpen(true);
      return;
    }
    wordCountRequest.current?.abort();
    const controller = new AbortController();
    wordCountRequest.current = controller;
    setWordCountMode(mode);
    setWordCountPath(filePath);
    setWordCountResult(null);
    setWordCountPlainResult(null);
    setWordCountError("");
    setWordCountOpen(true);
    setWordCountBusy(true);
    try {
      // A full-document count reads the persisted project tree. Flush the
      // current editor first when possible so the result includes this tab's
      // latest edit; the route performs a second consistency check for peers.
      if (mode === "full" && dirty && project.permission !== "read" && collaborationPermission !== "read") {
        const saved = await save();
        if (!saved) throw new Error(t("editor.wordCountSaveRequired"));
      }
      const payload = mode === "selection"
        ? { mode, path: filePath, source: selectedText }
        : { mode, mainFile: filePath };
      const result = await api<WordCountResult>(`/api/projects/${projectId}/word-count`, {
        method: "POST", body: JSON.stringify(payload), signal: controller.signal
      });
      if (controller.signal.aborted) return;
      setWordCountResult(result);
    } catch (countError) {
      if (isAbortError(countError)) return;
      if (!controller.signal.aborted) setWordCountError(errorMessage(countError));
    } finally {
      if (wordCountRequest.current === controller) {
        wordCountRequest.current = null;
        setWordCountBusy(false);
      }
    }
  };
  const projectTexFmtConfig = project?.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG;
  const joinParagraphLines = (path: string) => editorPreferences.joinParagraphLines && /\.tex$/i.test(path);
  const formatSource = async (filePath: string, source: string, texFmtConfig = projectTexFmtConfig, prefix = ""): Promise<FormattedSource> => {
    if (/\.bib$/i.test(filePath)) {
      try {
        return { formatted: await formatBibtexInWorker(source, site.maxCitationBibtexBytes) };
      } catch (formatError) {
        if (!(formatError instanceof BibtexFormatterError)) throw formatError;
        if (formatError.kind === "too-large") {
          throw new Error(t("citationLibrary.fileTooLarge", { size: `${Math.round(site.maxCitationBibtexBytes / 1024)} KB` }));
        }
        if (formatError.kind === "invalid") throw new Error(t("citationLibrary.fileInvalid"));
        throw new Error(t(formatError.kind === "timeout" ? "editor.bibtexFormatterTimeout" : "editor.bibtexFormatterUnavailable"));
      }
    }
    const result = await formatWithTexFmt(source, texFmtConfig, joinParagraphLines(filePath) ? prefix : undefined);
    return { formatted: result.output };
  };
  const createSourceTextEdits = async (filePath: string, source: string, formatted: string) => {
    if (!/\.bib$/i.test(filePath)) return createLatexTextEdits(source, formatted);
    try { return await createBibtexTextEdits(source, formatted); }
    catch (diffError) {
      if (!(diffError instanceof BibtexFormatterError)) throw diffError;
      throw new Error(t(diffError.kind === "timeout" ? "editor.bibtexFormatterTimeout" : "editor.bibtexFormatterUnavailable"));
    }
  };
  const sameFormattingFile = (filePath: string) => !formattingContext.current.drawioPath && activeFileRef.current === filePath;
  const formattingErrorMessage = (error: unknown) => error instanceof CollaborativeEditBudgetError
    ? t("editor.formatEditBudget") : errorMessage(error);
  const formatCurrentFile = async (filePath: string, texFmtConfig?: string, retryTarget?: FormattingTarget): Promise<void> => {
    if (!project || project.permission === "read" || !collaborationSynced || formattingRef.current
      || !isFormattableLatexFile(filePath) || !sameFormattingFile(filePath)) return;
    const sharedText = retryTarget?.text ?? collaboration.getText(filePath);
    formattingRef.current = true;
    setFormatting(true);
    let finishFormattingTask: () => void = () => {};
    const formattingTask = new Promise<void>((resolve) => { finishFormattingTask = resolve; });
    formattingTaskRef.current = formattingTask;
    let lease: FormatLease | null = null;
    try {
      // Acquire before taking the source snapshot. Other formatters queue on
      // this file, while ordinary Yjs editing remains available.
      lease = await collaboration.acquireFormatLease(filePath);
      const source = sharedText.toString();
      const { formatted } = await formatSource(filePath, source, texFmtConfig);
      if (!sameFormattingFile(filePath) || sharedText.toString() !== source) {
        setError(t("editor.formatSourceChanged"));
        return;
      }
      // Renew before the potentially expensive diff. The formatter and diff
      // each have their own timeout, so a single initial lease could expire
      // before the final apply confirmation.
      await lease.confirm();
      const edits = await createSourceTextEdits(filePath, source, formatted);
      if (!sameFormattingFile(filePath) || sharedText.toString() !== source) {
        setError(t("editor.formatSourceChanged"));
        return;
      }
      await lease.confirm();
      if (!sameFormattingFile(filePath) || sharedText.toString() !== source) {
        setError(t("editor.formatSourceChanged"));
        return;
      }
      if (edits.length) collaboration.applyTextEdits(filePath, edits);
      if (edits.length) await persistPendingEdits();
      setFormatterRecovery(null);
      setError("");
      setNotice(t("editor.formatFileComplete"));
    } catch (formatError) {
      if (isTexFmtError(formatError)) {
        setFormatterRecovery({ target: { path: filePath, text: sharedText }, kind: formatError.kind, detail: formatError.message });
        setError("");
      } else setError(t("editor.formatFileFailed", { message: formattingErrorMessage(formatError) }));
    } finally {
      if (lease) await lease.release();
      formattingRef.current = false;
      setFormatting(false);
      finishFormattingTask();
      if (formattingTaskRef.current === formattingTask) formattingTaskRef.current = null;
    }
  };
  const formatBeforeCompile = async (): Promise<void> => {
    if (!editorPreferences.formatOnCompile || !project || project.permission === "read"
      || !collaborationSynced || !isFormattableLatexFile(activeFileRef.current) || formattingRef.current) return;
    const filePath = activeFileRef.current;
    if (!sameFormattingFile(filePath)) return;
    const sharedText = collaboration.getText(filePath);
    formattingRef.current = true;
    setFormatting(true);
    let lease: FormatLease | null = null;
    try {
      lease = await collaboration.acquireFormatLease(filePath);
      const source = sharedText.toString();
      const { formatted } = await formatSource(filePath, source);
      await lease.confirm();
      const edits = await createSourceTextEdits(filePath, source, formatted);
      if (!sameFormattingFile(filePath) || sharedText.toString() !== source) {
        throw new Error(t("editor.formatSourceChanged"));
      }
      await lease.confirm();
      if (!sameFormattingFile(filePath) || sharedText.toString() !== source) {
        throw new Error(t("editor.formatSourceChanged"));
      }
      if (edits.length) collaboration.applyTextEdits(filePath, edits);
      // Keep the lease until the formatter's Yjs update is durable. The
      // compile save that follows may still issue its normal idempotent flush.
      if (edits.length) await collaboration.flush();
      setFormatterRecovery(null);
    } catch (formatError) {
      if (isTexFmtError(formatError)) {
        setFormatterRecovery({ target: { path: filePath, text: sharedText }, kind: formatError.kind, detail: formatError.message });
        setError("");
      } else setError(t("editor.formatFailedContinue", { message: formattingErrorMessage(formatError) }));
    } finally {
      if (lease) await lease.release();
      formattingRef.current = false;
      setFormatting(false);
    }
  };
  const saveForCompile = async (): Promise<boolean> => {
    if (formattingTaskRef.current) await formattingTaskRef.current;
    await formatBeforeCompile();
    return save();
  };
  const formatSelectedSource = async (texFmtConfig?: string, retryTarget?: FormattingTarget): Promise<void> => {
    if (!project || project.permission === "read" || !collaborationSynced || formattingRef.current
      || !isFormattableLatexFile(activeFileRef.current)) return;
    const currentSelection = selectionRef.current;
    if (!currentSelection.selectedText.trim()) {
      setNotice(t("editor.formatSelectionRequired"));
      return;
    }
    const filePath = retryTarget?.path ?? activeFileRef.current;
    if (!sameFormattingFile(filePath)) return;
    const sharedText = retryTarget?.text ?? collaboration.getText(filePath);
    const trackedSelection = retryTarget?.selection ?? captureFormattingSelection(sharedText, currentSelection);
    if (!trackedSelection) {
      setError(t("editor.formatSelectionChanged"));
      return;
    }
    const { selectedText } = trackedSelection;
    formattingRef.current = true;
    setFormatting(true);
    let finishFormattingTask: () => void = () => {};
    const formattingTask = new Promise<void>((resolve) => { finishFormattingTask = resolve; });
    formattingTaskRef.current = formattingTask;
    let lease: FormatLease | null = null;
    try {
      lease = await collaboration.acquireFormatLease(filePath);
      const range = resolveFormattingSelection(sharedText, trackedSelection);
      if (!sameFormattingFile(filePath) || !range) {
        setError(t("editor.formatSelectionChanged"));
        return;
      }
      const isBibtex = /\.bib$/i.test(filePath);
      const prefix = sharedText.toString().slice(0, range.startOffset);
      const result = await formatSource(filePath, selectedText, texFmtConfig, joinParagraphLines(filePath) ? prefix : undefined);
      const formatted = reindentLatexSelection(selectedText, result.formatted, isBibtex ? "" : prefix, !isBibtex);
      await lease.confirm();
      const edits = await createSourceTextEdits(filePath, selectedText, formatted);
      await lease.confirm();
      const resolved = sameFormattingFile(filePath) && resolveFormattingSelectionEdits(sharedText, trackedSelection, edits, prefix);
      if (!resolved) {
        setError(t("editor.formatSelectionChanged"));
        return;
      }
      if (resolved.length) collaboration.applyTextEdits(filePath, resolved);
      if (edits.length) await persistPendingEdits();
      setFormatterRecovery(null);
      setError("");
      setNotice(t("editor.formatSelectionComplete"));
    } catch (formatError) {
      if (isTexFmtError(formatError)) {
        setFormatterRecovery({ target: { path: filePath, text: sharedText, selection: trackedSelection }, kind: formatError.kind, detail: formatError.message });
        setError("");
      } else setError(t("editor.formatFailed", { message: formattingErrorMessage(formatError) }));
    } finally {
      if (lease) await lease.release();
      formattingRef.current = false;
      setFormatting(false);
      finishFormattingTask();
      if (formattingTaskRef.current === formattingTask) formattingTaskRef.current = null;
    }
  };
  const {
    files, setFiles, loadFiles,
    drawioPath, setDrawioPath,
    newFileKind, openNewFile, closeNewFile, newFilePath, setNewFilePath,
    resourcePreview, setResourcePreview, resourcePreviewLoading, setResourcePreviewLoading,
    newFolderOpen, setNewFolderOpen, newFolderName, setNewFolderName,
    fileDialogError, setFileDialogError,
    selectedFolder, setSelectedFolder, selectedFile, setSelectedFile,
    expandedFolders, setExpandedFolders,
    moveEntry, setMoveEntry, moveName, setMoveName, moveDestination, setMoveDestination,
    deleteEntry, setDeleteEntry, deletingPath,
    fileDragActive, setFileDragActive,
    uploadConflict, setUploadConflict, uploadingFiles, uploadFeedback, dismissUploadFeedback,
    directoryEntries, visibleEntries,
    createFile, addFile, createFolder, uploadFiles, upload, openFile, movePath, movePathToFolder, copyPath, removePath
  } = useProjectFiles({
    projectId,
    openTabs,
    site,
    activeFile,
    dirty,
    save,
    onError: setError,
    onProject: setProject,
    onActiveFile: setActiveFile,
    onActiveMainFile: setActiveMainFile,
    onPathMoved: (source, destination) => {
      collaboration.releaseUndoManagers(source);
      cursorMemory.move(source, destination);
    },
    onPathDeleted: (path) => {
      collaboration.releaseUndoManagers(path);
      cursorMemory.remove(path);
      agentChanges.forgetPath(path);
    },
    beforeOpenFile: () => drawioEditor.current?.confirmClose() ?? Promise.resolve(true),
    getDrawioLockToken: () => drawioEditor.current?.getLockToken(),
    onDrawioOpen: () => setWorkspaceLayout("editor-only")
  });
  const formattingContext = useRef({ drawioPath, permission: project?.permission, synced: collaborationSynced });
  formattingContext.current = { drawioPath, permission: project?.permission, synced: collaborationSynced };
  const showFormatterRecovery = formatterRecovery && !drawioPath && matchesFormattingTarget(formatterRecovery.target, activeFile, selection);
  useEffect(() => {
    if (formatterRecovery && !showFormatterRecovery) setFormatterRecovery(null);
  }, [formatterRecovery, showFormatterRecovery]);
  const navigateFromDrawio = (action: () => void) => {
    if (!drawioEditor.current) { setDrawioPath(null); action(); return; }
    void drawioEditor.current.confirmClose().then((confirmed) => {
      if (confirmed) { setDrawioPath(null); action(); }
    });
  };
  openSourceFileRef.current = (path) => {
    navigateFromDrawio(() => {
      setSelectedFolder(null);
      setSelectedFile(path);
      setExpandedFolders((current) => new Set([...current, ...parentFolders(path)]));
      setActiveFile(path);
    });
  };

  const applyProjectSettings = (updatedProject: Project): void => {
    if (updatedProject.id !== currentProjectId.current) return;
    const mainFileChanged = updatedProject.mainFile !== project?.mainFile;
    setProject(updatedProject);
    if (!mainFileChanged) return;
    activeMainFileRef.current = updatedProject.mainFile;
    activeFileRef.current = updatedProject.mainFile;
    setActiveMainFile(updatedProject.mainFile);
    setActiveFile(updatedProject.mainFile);
    setSelectedFolder(null);
    setSelectedFile(updatedProject.mainFile);
    setExpandedFolders((current) => new Set([...current, ...parentFolders(updatedProject.mainFile)]));
  };

  const getCurrentMainFile = (): string => activeMainFileRef.current || project?.mainFile || "";

  // A compile may explicitly promote the currently open document when it is
  // a valid root. Opening a source file alone must not change the selected
  // root: the outline, PDF, and collaboration scope stay tied to that root.
  const resolveCompileMainFile = (): string => {
    const currentMainFile = getCurrentMainFile();
    const currentFile = activeFileRef.current;
    if (!currentFile || !/\.tex$/i.test(currentFile)) return currentMainFile;

    const texFileCount = files.filter((entry) => entry.type === "file" && /\.tex$/i.test(entry.path)).length;
    const source = collaboration.getText(currentFile).toString();
    const isRoot = hasDocumentClassInSource(source) || texFileCount === 1;
    if (isRoot) {
      if (currentMainFile !== currentFile) {
        // Keep the ref current immediately: the compile hook can run before
        // React has committed the matching activeMainFile state update.
        activeMainFileRef.current = currentFile;
        setActiveMainFile(currentFile);
      }
      return currentFile;
    }

    if (currentMainFile === currentFile && project?.mainFile && project.mainFile !== currentFile) {
      activeMainFileRef.current = project.mainFile;
      setActiveMainFile(project.mainFile);
      return project.mainFile;
    }
    return currentMainFile;
  };

  useEffect(() => {
    // Do not infer a new main document just because another .tex file was
    // opened. Root selection is an explicit project setting or compile action;
    // switching editor files must leave the main-file outline untouched.
    if (!activeFile || activeFile !== activeMainFile || loadedFile !== activeFile
      || analysisSource.filePath !== activeFile || !activeFile.toLocaleLowerCase().endsWith(".tex")) return;
    const texFileCount = files.filter((entry) => entry.type === "file" && /\.tex$/i.test(entry.path)).length;
    if (texFileCount === 0 || activeFile === project?.mainFile) return;
    if (!hasDocumentClassInSource(analysisSource.content) && project?.mainFile) {
      activeMainFileRef.current = project.mainFile;
      setActiveMainFile(project.mainFile);
    }
  }, [activeFile, activeMainFile, loadedFile, analysisSource, files, project?.mainFile]);

  useEffect(() => {
    if (!editorPreferences.openFilesInTabs || files.length === 0) return;
    const existingFiles = new Set(files.filter((entry) => entry.type === "file" && isEditableTextFile(entry.path, entry.textContent)
      && (entry.size ?? 0) <= site.maxCollaborativeFileSizeMB * 1024 * 1024).map((entry) => entry.path));
    updateOpenTabs((current) => {
      const next = current.filter((filePath) => existingFiles.has(filePath));
      return next.length === current.length ? current : next;
    });
  }, [files, editorPreferences.openFilesInTabs]);
  const {
    comments, projectCommentSummary, commentsFilePath, commentsReady, fileCommentsLoading, fileCommentsError, retryFileComments, reviewComments, reviewCommentsLoading, reviewCommentsError, retryReviewComments, commentScope, setCommentScope, focusComment, setFocusComment, commentOpen, openComment, closeComment, commentText, setCommentText,
    commentSelection, commentSuggestion, setCommentSuggestion, commentSubmitting, commentError, addComment, toggleComment, replyToComment, editComment,
    deleteComment, editCommentReply, deleteCommentReply, commentDraftStore,
    cancelComment, commentDraftRestored, commentDraftCanRetarget, useCurrentCommentSelection
  } = useProjectComments({
    projectId,
    activeFile,
    content,
    permission: project?.permission,
    revision: commentsRevision,
    sourceOrderRevision: `${project?.mainFile ?? ""}\0${filesEvent?.revision ?? ""}`,
    selection,
    save,
    saveFailureMessage: t("errors.collaborationUnavailable"),
    onError: setError,
    onAdded: () => { setSingleCommentId(null); setSidePanel("comments"); }
  });
  // Includes are one reason to offer project-wide review. The summary below
  // also reveals discussions in bibliographies and standalone source files.
  useEffect(() => {
    if (!activeMainFile || analysisSource.filePath !== activeMainFile) return;
    const hasIncludes = findLatexSourceIncludes(analysisSource.content).length > 0;
    setRootIncludeState((current) => current.path === activeMainFile && current.hasIncludes === hasIncludes
      ? current
      : { path: activeMainFile, hasIncludes });
  }, [activeMainFile, analysisSource]);
  useEffect(() => {
    // The active root already flows through the debounced source-analysis
    // pipeline above. Observe Yjs only while another source tab is open.
    if (!activeMainFile || !collaborationSynced || activeFile === activeMainFile) return;
    // Keep the small scope affordance truthful even while the reader is
    // editing an included file and a collaborator changes the root document.
    const rootText = collaboration.getText(activeMainFile);
    let timer: number | null = null;
    const refreshRootIncludes = () => {
      const hasIncludes = findLatexSourceIncludes(rootText.toString()).length > 0;
      setRootIncludeState((current) => current.path === activeMainFile && current.hasIncludes === hasIncludes
        ? current
        : { path: activeMainFile, hasIncludes });
    };
    const scheduleRootIncludesRefresh = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        refreshRootIncludes();
      }, SOURCE_ANALYSIS_DEBOUNCE_MS);
    };
    refreshRootIncludes();
    rootText.observe(scheduleRootIncludesRefresh);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      rootText.unobserve(scheduleRootIncludesRefresh);
    };
  }, [activeFile, activeMainFile, collaboration, collaborationSynced]);
  const hasProjectCommentsScope = useMemo(() => {
    // A bibliography or another standalone source can have discussions even
    // when the root has no input/include commands.
    return (rootIncludeState.path === activeMainFile && rootIncludeState.hasIncludes)
      || Boolean(projectCommentSummary?.filePaths.some((filePath) => filePath !== activeFile));
  }, [activeMainFile, rootIncludeState, projectCommentSummary, activeFile]);
  const focusReviewComment = (comment: Comment): void => {
    setSourceCommentTarget(null);
    setSidePanel("comments");
    // A review selection is a file-scoped command, not a durable editor
    // selection. Wait for both the source and its matching comment resource.
    setFocusComment(null);
    setPendingCommentFocus(comment);
    if (activeFileRef.current !== comment.filePath) {
      jumpToSource(comment.filePath, comment.startLine, 1);
    }
  };
  const openCommentFromSource = (id: string, toggle = false): void => {
    const comment = comments.find((item) => item.id === id && item.filePath === activeFile);
    if (!comment || comment.resolved || comment.orphaned) return;
    setPendingCommentFocus(null);
    setFocusComment(null);
    setTargetMention(null);
    // Pin buttons toggle the focused drawer; ordinary source caret clicks
    // only reveal the discussion, so editing its text does not close it.
    if (toggle && sidePanel === "comments" && singleCommentId === comment.id) {
      setSingleCommentId(null);
      setSourceCommentTarget(null);
      setSidePanel(null);
      return;
    }
    setSingleCommentId(comment.id);
    setSourceCommentTarget((previous) => ({ id: comment.id, filePath: comment.filePath, nonce: (previous?.nonce ?? 0) + 1 }));
    setSidePanel("comments");
  };
  useEffect(() => {
    setSourceCommentTarget(null);
    setSingleCommentId(null);
  }, [activeFile]);
  useEffect(() => {
    if (!pendingCommentFocus) return;
    const canonical = resolvePendingCommentFocus(
      pendingCommentFocus, activeFile, loadedFile, commentsFilePath, commentsReady, comments
    );
    if (canonical) {
      setFocusComment({ ...canonical });
      setPendingCommentFocus(null);
      return;
    }
    // If the target file has finished loading and the canonical response no
    // longer contains this thread, it was deleted or became inaccessible.
    if (pendingCommentFocus.filePath === activeFile && loadedFile === activeFile
      && commentsFilePath === activeFile && commentsReady) {
      setPendingCommentFocus(null);
    }
  }, [activeFile, comments, commentsFilePath, commentsReady, loadedFile, pendingCommentFocus, setFocusComment]);
  useEffect(() => {
    if (!targetMention || activeFile !== targetMention.filePath || sidePanel !== "comments") return;
    const comment = comments.find((item) => item.id === targetMention.commentId);
    if (!comment || (targetMention.replyId && !comment.replies.some((reply) => reply.id === targetMention.replyId))) return;
    if (handledMentionTargetId.current === targetMention.id) return;
    handledMentionTargetId.current = targetMention.id;
    // WorkspaceContextPanel keeps the target visible across status filters
    // and scrolls it after render; do not make navigation depend on a DOM
    // element already existing here.
    focusReviewComment(comment);
    const timer = window.setTimeout(() => setTargetMention((current) => current?.id === targetMention.id ? null : current), 3_000);
    return () => window.clearTimeout(timer);
  }, [activeFile, comments, sidePanel, targetMention]);
  const [compileSucceeded, setCompileSucceeded] = useState(false);
  useEffect(() => setCompileSucceeded(false), [projectId, activeMainFile]);
  useEffect(() => {
    if (!compileSucceeded) return;
    const timer = window.setTimeout(() => setCompileSucceeded(false), 1000);
    return () => window.clearTimeout(timer);
  }, [compileSucceeded]);
  const saveShortcutMode = workspaceSaveShortcutMode(activeFile, site.allowProjectLatexmkrc === false ? null : project?.latexmkrc, Boolean(drawioPath));
  const {
    pdfUrl, pdfIdentity, pdfCompiledAt, pdfEngine, pdfSizeBytes, pdfLoadingMode, pdfLoading, compileLog, compileDiagnostics, compileOutcome,
    artifacts, artifactPreview, artifactLoading, submission, editorNotice, localCompiling, cancelling, cleaning,
    compile, cancelCompile, cleanCompile, viewArtifact, pdfDisplayed
  } = useProjectCompilation({
    projectId,
    project,
    mainFile: activeMainFile,
    resolveCompileMainFile,
    getCurrentMainFile,
    initialLatest: preload?.projectId === projectId ? preload.latestCompile : null,
    collaborationSynced,
    engineChangePending: () => Boolean(compileEngineRequest.current),
    pdfVisible: previewSurface === "pdf" && workspaceLayout !== "editor-only",
    sharedState: compileState,
    onSharedState: setCompileState,
    save: saveForCompile,
    saveOnly: save,
    saveShortcutMode,
    loadOutline: (signal, mainFile) => loadProjectOutline({ signal }, mainFile),
    onPreviewTab: selectPreviewTab,
    onError: setError,
    onCompileStart: () => { setCompileSucceeded(false); setError(""); setNotice(""); },
    onCompileSuccess: (pdf) => {
      setCompileSucceeded(true);
      const path = activeFileRef.current;
      if (path) {
        const cursor = sourceCursorStore.getCursor();
        void syncSourceToPdf(pdf, path, cursor.line, cursor.column, { silent: true });
      }
    },
    onPdfChanged: clearPdfViewport
  });
  const tikzPdf = useTikzFigurePdf({ projectId, userId: user.id, projectEngine: project?.engine, allowedEngines: site.allowedEngines, compile, onError: setError });
  const standaloneFigure = useMemo(() => loadedFile === activeFile && analysisSource.filePath === activeFile
    && /\.tex$/i.test(activeFile) && isStandaloneTikz(analysisSource.content), [activeFile, loadedFile, analysisSource]);
  useEffect(() => listenForWorkspaceNavigation(openQuickOpenInMode), [openQuickOpenInMode]);
  const updateEditorPreferences = (next: EditorPreferences) => {
    saveEditorPreferences(user.id, projectId, next); setEditorPreferences(next);
  };
  const retryFormatter = async (resetOptions = false): Promise<void> => {
    const recovery = formatterRecovery;
    if (!recovery || formattingRef.current || (resetOptions && formattingContext.current.permission !== "owner")) return;
    const target = recovery.target;
    const isCurrent = () => {
      if (formatterRecoveryRef.current !== recovery || currentProjectId.current !== projectId) return false;
      if (!sameFormattingFile(target.path) || !matchesFormattingTarget(target, activeFileRef.current, selectionRef.current)) {
        setFormatterRecovery(null);
        return false;
      }
      const { permission, synced } = formattingContext.current;
      return !!permission && permission !== "read" && synced;
    };
    try {
      await resumeFormatting(isCurrent, (config) => {
        setFormatterRecovery(null);
        setError("");
        if (target.selection) void formatSelectedSource(config, target);
        else void formatCurrentFile(target.path, config, target);
      }, resetOptions ? async () => {
        formattingRef.current = true;
        setFormatting(true);
        try {
          const { project: updated } = await api<{ project: Project }>(`/api/projects/${projectId}`, {
            method: "PATCH",
            body: JSON.stringify({ texFmtConfig: "", expectedSettings: { texFmtConfig: projectTexFmtConfig } })
          });
          applyProjectSettings(updated);
          return updated.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG;
        } finally {
          formattingRef.current = false;
          setFormatting(false);
        }
      } : undefined);
    } catch (saveError) {
      if (!isAbortError(saveError) && currentProjectId.current === projectId) setError(errorMessage(saveError));
    }
  };
  const dismissPermissionDowngrade = () => {
    setPermissionDowngradeError("");
    dismissLocalDraftNotice();
  };
  const discardPermissionDraft = async (): Promise<void> => {
    setPermissionDowngradeBusy(true);
    setPermissionDowngradeError("");
    discardingDraftRef.current = true;
    try {
      const discarded = await discardLocalDraft();
      if (!discarded) {
        discardingDraftRef.current = false;
        setPermissionDowngradeError(t("editor.collaboration.permissionDowngradeOtherTabBlocked"));
        setPermissionDowngradeBusy(false);
      }
    } catch {
      discardingDraftRef.current = false;
      setPermissionDowngradeError(t("editor.collaboration.draftCleanupFailed"));
      setPermissionDowngradeBusy(false);
    }
  };
  const toggleFilesPanel = () => {
    if (phone) { setPhoneFilesOpen((value) => !value); return; }
    if (filesPanel.current?.isCollapsed()) filesPanel.current.expand();
    else filesPanel.current?.collapse();
  };
  const outline = useMemo(() => workspaceOutlineForMainFile(projectOutline, activeMainFile, analysisSource), [projectOutline, activeMainFile, analysisSource]);
  const showEditor = workspaceLayout !== "pdf-only";
  const activeFormatLease = formatLeaseStates.find((lease) => lease.path === activeFile);
  const availableFormatPath = project?.id === projectId && project.permission !== "read"
    && collaborationPermission !== "read" && collaborationSynced && !formatting && !activeFormatLease
    && !drawioPath && loadedFile === activeFile && isFormattableLatexFile(activeFile) ? activeFile : null;
  const fileFormat = useFileFormatConfirmation(projectId, availableFormatPath);
  const requestFileFormat = () => fileFormat.request((path) => void formatCurrentFile(path));
  const requestFormatterRetry = (resetOptions = false) => {
    if (formatterRecovery?.target.selection) void retryFormatter(resetOptions);
    else if (formatterRecovery) fileFormat.request(() => void retryFormatter(resetOptions));
  };
  const { available: showCitationLibrary, insert: insertCitationAtCursor } = useWorkspaceCitationImport({
    activeFile, loadedFile, drawioPath, showEditor, collaboration, maxBytes: site.maxCitationBibtexBytes,
    canWrite: project?.id === projectId && project.permission !== "read" && collaborationPermission !== "read" && collaborationSynced,
    getOffset: () => sourceCursorStore.getCursor().offset, setNotice, setError, t
  });
  useEffect(() => { if (!showCitationLibrary) setCitationLibraryOpen(false); }, [showCitationLibrary]);
  const showPreview = workspaceLayout !== "editor-only";
  // Comments occupy only the preview region, leaving source/file widths intact.
  // Editor-only mode has no preview to overlay, so it retains an adjacent pane.
  const panelLayout = useWorkspacePanelLayout(showEditor, showPreview, sidePanel === "settings" || sidePanel === "comments" && !showPreview, phone);
  const changeWorkspaceLayout = (next: WorkspaceLayout) => {
    if (next === "pdf-only" && drawioEditor.current) {
      void drawioEditor.current.confirmClose().then((confirmed) => {
        if (!confirmed) return;
        setDrawioPath(null); setWorkspaceLayout(next); selectPreviewTab("pdf");
      });
      return;
    }
    setWorkspaceLayout(next);
    if (next === "pdf-only") selectPreviewTab("pdf");
  };
  // A closed terminal cannot take the paste; it must not land when reopened later.
  useEffect(() => {
    if (!terminalOpen || !showEditor) setAgentPasteRequest(null);
  }, [terminalOpen, showEditor]);
  const askAgentAboutComment = (comment: Comment) => {
    if (agentAccess.activeCount === 0) {
      // A task started in another tab is only noticed on the next refresh.
      notifyAgentTasksChanged();
      return false;
    }
    // The terminal lives in the editor pane.
    if (workspaceLayout === "pdf-only") changeWorkspaceLayout("editor-pdf");
    setTerminalOpen(true);
    setAgentPasteRequest({ id: ++agentRevealNonce.current, text: commentAgentPrompt(comment) });
    return true;
  };
  const showAgentChange = useCallback((change: PendingAgentChange, focus: boolean) => {
    setActiveAgentChangeId(change.id);
    if (focus) {
      jumpToSource(change.path, change.line, 1);
      return;
    }
    if (change.path !== activeFile) openSourceFileRef.current(change.path);
    setAgentChangeReveal({ id: change.id, path: change.path, nonce: ++agentRevealNonce.current });
  }, [activeFile, jumpToSource]);
  const agentPanelAvailable = Boolean(showEditor && agentAccess.visible && project?.permission !== "read" && collaborationPermission !== "read");
  const openAgentChangeReview = useCallback((id: string) => {
    setTerminalOpen(true);
    setActiveAgentChangeId(id);
    setAgentReviewFocus({ id, nonce: ++agentRevealNonce.current });
  }, []);
  const activeAgentChanges = useMemo(() => activeFile ? agentChanges.forFile(activeFile) : null, [activeFile, agentChanges.forFile]);

  const navigateToReference = useCallback((reference: LatexReference) => {
    referenceNavigationRequest.current?.abort();
    const controller = new AbortController();
    referenceNavigationRequest.current = controller;
    const preferredPath = activeFileRef.current;
    const mainFile = activeMainFileRef.current;
    const query = new URLSearchParams({
      kind: reference.kind,
      key: reference.key,
      ...(preferredPath ? { path: preferredPath } : {}),
      ...(mainFile ? { mainFile } : {})
    });
    void api<{ target: { path: string; line: number; column: number } | null }>(
      `/api/projects/${projectId}/references/resolve?${query}`,
      { signal: controller.signal }
    ).then(({ target }) => {
      // Do not pull someone back to the old file if they moved elsewhere
      // while a project-wide lookup was still in flight.
      if (controller.signal.aborted
        || activeFileRef.current !== preferredPath
        || activeMainFileRef.current !== mainFile) return;
      if (!target) {
        const message = reference.kind === "citation" ? "editor.citationTargetNotFound"
          : reference.kind === "hypertarget" ? "editor.hypertargetTargetNotFound" : "editor.labelTargetNotFound";
        setError(t(message, { key: reference.key }));
        return;
      }
      if (workspaceLayoutRef.current === "pdf-only") changeWorkspaceLayout("editor-pdf");
      jumpToSource(target.path, target.line, target.column);
    }).catch((navigationError) => {
      if (!controller.signal.aborted && !isAbortError(navigationError)) setError(errorMessage(navigationError));
    }).finally(() => {
      if (referenceNavigationRequest.current === controller) referenceNavigationRequest.current = null;
    });
  }, [jumpToSource, projectId, t]);
  const deleteActiveSessions = deleteEntry
    ? activeSessions.filter((session) => session.filePath && pathContains(deleteEntry.path, session.filePath))
    : [];
  if (!project) return <div className="center-card"><p>{error || t("common.loading")}</p>{error && <button className="primary" onClick={onBack}>{t("editor.backToProjects")}</button>}</div>;
  const hasWritePermission = project.permission !== "read" && collaborationPermission !== "read";
  const readOnly = !hasWritePermission || !collaborationSynced;
  // The lease state deliberately has no durable user/session identity. Show
  // it whenever this browser is not the formatter currently holding it; this
  // also explains a second tab belonging to the same account.
  const remoteFormatLease = activeFormatLease && !formatting ? activeFormatLease : null;
  const replaceSpellCheckIssue = (issue: SpellCheckIssue, replacement: string): void => {
    if (readOnly) return;
    const filePath = activeFileRef.current;
    if (!filePath) return;
    const sharedText = collaboration.getText(filePath);
    const source = sharedText.toString();
    if (source.slice(issue.from, issue.to) !== issue.word) {
      setError(t("editor.spellCheckSourceChanged"));
      return;
    }
    try {
      collaboration.applyTextEdits(filePath, [{ from: issue.from, to: issue.to, replacement }]);
    } catch (replaceError) {
      setError(errorMessage(replaceError));
    }
  };
  const sharedCompiling = compileState?.mainFile === activeMainFile
    && (compileState.status === "queued" || compileState.status === "running");
  const compileBusy = localCompiling || sharedCompiling || cleaning;
  const changeCompileEngine = async (engine: Project["engine"]) => {
    if (readOnly || compileBusy || compileEngineRequest.current || project.permission !== "owner"
      || engine === project.engine || (site.allowedEngines && !site.allowedEngines.includes(engine))) return;
    const previous = project.engine;
    const controller = new AbortController();
    compileEngineRequest.current = controller;
    setChangingCompileEngineFor(projectId);
    setError("");
    const endpoint = `/api/projects/${projectId}`;
    const stillCurrent = () => currentProjectId.current === projectId && !controller.signal.aborted;
    const applyEngine = (updated: Project) => {
      if (stillCurrent()) setProject((current) => current?.id === updated.id && current.engine === previous ? { ...current, engine: updated.engine } : current);
    };
    try {
      const { project: updated } = await api<{ project: Project }>(endpoint, {
        method: "PATCH", signal: controller.signal, body: JSON.stringify({ engine, expectedSettings: { engine: previous } })
      });
      applyEngine(updated);
    } catch (error) {
      if (!stillCurrent() || isAbortError(error)) return;
      if (error instanceof ApiError && error.code === "PROJECT_SETTINGS_CONFLICT") {
        await api<{ project: Project }>(endpoint, { signal: controller.signal }).then(({ project: updated }) => applyEngine(updated)).catch(() => undefined);
      }
      if (stillCurrent()) setError(errorMessage(error));
    } finally {
      if (compileEngineRequest.current === controller) {
        compileEngineRequest.current = null;
        if (stillCurrent()) setChangingCompileEngineFor(null);
      }
    }
  };
  const collaborativeText = activeFile ? collaboration.getText(activeFile) : null;
  const pdfCompiledLabel = pdfCompiledAt ? formatDateTime(pdfCompiledAt, i18n.resolvedLanguage, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  }) : "";
  const pdfTargetLabel = activeMainFile.split("/").at(-1) ?? activeMainFile;
  const pdfDownloadUrl = pdfUrl ? `${pdfUrl}${pdfUrl.includes("?") ? "&" : "?"}download=1` : "";
  const syncMainFile = activeMainFile || project.mainFile;
  const canSyncWithPdf = canSyncSourceToPdf(activeFile, syncMainFile);
  const canSyncPdfToSource = Boolean(syncMainFile && /\.tex$/i.test(syncMainFile));
  const syncCurrentSourceToPdf = () => {
    const path = activeFileRef.current;
    if (!path) return Promise.resolve();
    const cursor = sourceCursorStore.getCursor();
    return syncSourceToPdf(pdfIdentity, path, cursor.line, cursor.column);
  };
  const figurePdf: WorkspaceFigurePdf | null = standaloneFigure && !readOnly ? {
    state: tikzPdf.state?.path === activeFile ? tikzPdf.state : null,
    disabled: compileBusy || !collaborationSynced,
    engine: tikzPdf.engine,
    engines: tikzPdf.engines,
    onEngineChange: tikzPdf.setEngine,
    onCompile: () => void tikzPdf.run(activeFile)
  } : null;
  const showCursorInMarkdown = () => {
    flushContentSyncRef.current();
    choosePreviewSurface("markdown");
    if (phone) setWorkspaceLayout("pdf-only");
    setMarkdownReveal((current) => ({ line: sourceCursorStore.getCursor().line, nonce: (current?.nonce ?? 0) + 1 }));
    return Promise.resolve();
  };
  const markdownPreview: WorkspaceMarkdownPreview | null = markdownActive ? {
    path: activeFile,
    source: loadedFile === activeFile ? content : null,
    reveal: markdownReveal,
    onOpenPath: (path) => {
      const entry = files.find((file) => file.path === path);
      if (!entry) { setError(t("editor.markdown.linkMissing", { path })); return; }
      // Another Markdown file keeps showing as a preview; other text opens in the editor.
      if (!isMarkdownPath(path) && isEditableTextFile(entry.path, entry.textContent) && workspaceLayout === "pdf-only") setWorkspaceLayout("editor-pdf");
      openFile(entry);
    },
    onShowLine: (line) => {
      if (workspaceLayoutRef.current === "pdf-only") setWorkspaceLayout("editor-pdf");
      jumpToSource(activeFile, line, 1);
    },
    onShowCursor: () => void showCursorInMarkdown()
  } : null;
  const activateTab = (tabPath: string): void => {
    const entry = files.find((file) => file.path === tabPath);
    if (entry && isEditableTextFile(entry.path, entry.textContent)) openFile(entry);
    else closeTab(tabPath);
  };
  const focusTab = (tabPath: string): void => {
    document.getElementById(`editor-tab-${encodeURIComponent(tabPath)}`)?.focus();
  };
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? openTabs.length - 1
        : (index + (event.key === "ArrowLeft" ? -1 : 1) + openTabs.length) % openTabs.length;
    const nextPath = openTabs[nextIndex];
    if (!nextPath) return;
    activateTab(nextPath);
    window.requestAnimationFrame(() => focusTab(nextPath));
  };
  const reorderTab = (tabPath: string, to: number): void => updateOpenTabs((current) => moveTab(current, tabPath, to));
  const compileStatusMessage = compileBusy
    ? sharedCompiling
      ? compileState?.status === "queued" ? t("editor.compileQueued") : t("editor.compilingBy", { name: compileState?.requestedBy.name ?? t("common.user") })
      : t("editor.compiling")
    : compileOutcome === "failed"
      ? pdfUrl && pdfCompiledAt
        ? t("editor.compileFailedRetained", { time: formatDateTime(pdfCompiledAt, i18n.resolvedLanguage) })
        : t("editor.compileFailedNoPdf")
      : compileOutcome === "cancelled"
        ? t("compileControls.cancelled")
      : "";
  const hasPendingDraft = (!hasWritePermission || collaborationStatus === "disconnected")
    && (dirty || saveProgress.current.pending || collaboration.hasWritableDraft || collaboration.hasRecoveredWritableDraft);
  const visibleSaveState = collaborationSaveState(collaborationStatus, saveState, hasPendingDraft, !hasWritePermission);
  const saveStateLabel = visibleSaveState === "editor.savedAt" && lastSavedAt
    ? t("editor.savedAt", { time: formatDateTime(lastSavedAt, i18n.resolvedLanguage, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) })
    : t(visibleSaveState);

  const quickOpenCommands: QuickOpenCommand[] = [];
  if (!readOnly && !compileBusy && !formatting && collaborationSynced) {
    quickOpenCommands.push({
      id: "compile",
      label: t("editor.compileTooltip"),
      keywords: `compile build pdf ${project.engine} 编译`,
      shortcut: saveShortcutMode === "compile" ? formatShortcutKey("S") : undefined,
      icon: <Play size={14} />,
      onSelect: () => void compile()
    });
  }
  if (availableFormatPath) {
    quickOpenCommands.push({
      id: "format-document",
      label: t("editor.formatDocument"),
      keywords: "format tex-fmt bibtex indent 格式化",
      icon: <AlignLeft size={14} />,
      onSelect: requestFileFormat
    });
  }
  quickOpenCommands.push({
    id: "project-search",
    label: t("projectSearch.title"),
    keywords: "search replace find global 搜索 查找 替换",
    icon: <Search size={14} />,
    onSelect: () => setProjectSearchOpen(true)
  });
  if (!phone) {
    quickOpenCommands.push({
      id: "toggle-files",
      label: t(filesCollapsed ? "navigation.showFiles" : "navigation.hideFiles"),
      keywords: "files sidebar tree panel 文件 侧栏 折叠",
      icon: filesCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />,
      onSelect: toggleFilesPanel
    });
    if (workspaceLayout !== "editor-pdf") {
      quickOpenCommands.push({
        id: "layout-split",
        label: `${t("editor.layout.label")} · ${t("editor.layout.editor-pdf.name")}`,
        keywords: "layout split editor pdf 布局 分栏",
        icon: <Columns2 size={14} />,
        onSelect: () => changeWorkspaceLayout("editor-pdf")
      });
    }
    if (workspaceLayout !== "editor-only") {
      quickOpenCommands.push({
        id: "layout-editor",
        label: `${t("editor.layout.label")} · ${t("editor.layout.editor-only.name")}`,
        keywords: "layout editor code source 布局 仅编辑",
        icon: <FileCode2 size={14} />,
        onSelect: () => changeWorkspaceLayout("editor-only")
      });
    }
    if (workspaceLayout !== "pdf-only") {
      quickOpenCommands.push({
        id: "layout-pdf",
        label: `${t("editor.layout.label")} · ${t("editor.layout.pdf-only.name")}`,
        keywords: "layout pdf preview 布局 仅预览",
        icon: <FileText size={14} />,
        onSelect: () => changeWorkspaceLayout("pdf-only")
      });
    }
  }
  if (!drawioPath && (plainWordCount ? loadedFile === activeFile : Boolean(activeMainFile))) {
    quickOpenCommands.push({
      id: "word-count",
      label: t("editor.wordCountTitle"),
      keywords: "word count texcount stats 字数 统计",
      icon: <Hash size={14} />,
      onSelect: () => void requestWordCount("full")
    });
  }
  quickOpenCommands.push(
    {
      id: "comments",
      label: t("common.comments"),
      keywords: "comments review mentions 批注 评论",
      icon: <MessageSquare size={14} />,
      onSelect: () => {
        const opening = sidePanel !== "comments" || Boolean(singleCommentId);
        setSingleCommentId(null);
        if (opening) setCommentScope("project");
        setSidePanel(opening ? "comments" : null);
      }
    },
    {
      id: "snapshots",
      label: t("history.projectSnapshotsButton"),
      keywords: "history snapshots restore 历史 快照",
      icon: <FileClock size={14} />,
      onSelect: () => setHistoryOpen(true)
    },
    {
      id: "settings",
      label: t("common.settings"),
      keywords: "settings preferences editor compiler 设置 偏好",
      icon: <Settings size={14} />,
      onSelect: () => setSidePanel(sidePanel === "settings" ? null : "settings")
    }
  );
  if (showCitationLibrary) quickOpenCommands.push({
    id: "citations",
    label: t("citationLibrary.title"),
    keywords: "citation bibliography bibtex references 引用 文献",
    icon: <BookMarked size={14} />,
    onSelect: () => setCitationLibraryOpen(true)
  });
  if (project.ownerId === user.id) {
    quickOpenCommands.push({
      id: "git",
      label: t("git.title"),
      keywords: "git github backup commit 备份",
      icon: <GitBranch size={14} />,
      onSelect: () => setGitOpen(true)
    });
  }
  quickOpenCommands.push({
    id: "toggle-theme",
    label: t(siteTheme === "dark" ? "navigation.switchToLightTheme" : "navigation.switchToDarkTheme"),
    keywords: "theme dark light appearance 主题 深色 浅色 外观",
    icon: siteTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />,
    onSelect: () => setTheme(siteTheme === "dark" ? "light" : "dark")
  });

  return <div className="workspace" data-dim-pdf={editorPreferences.dimPdfPaper || undefined} data-texlite-tooltips={editorPreferences.showTooltips ? "on" : "off"}>
    <WorkspaceTopbar
      compileSucceeded={compileSucceeded}
      agentTerminal={agentPanelAvailable ? { open: terminalOpen, activeCount: agentAccess.activeCount, toggle: () => setTerminalOpen((value) => !value) } : undefined}
      site={site} project={project} activeFile={drawioPath ?? activeFile} saveStateLabel={drawioPath ? "" : saveStateLabel}
      vimActive={showEditor && !drawioPath && editorPreferences.vimMode && vimActiveFile === activeFile} activeSessions={activeSessions} collaborationStatus={collaborationStatus}
      reconnectCollaboration={reconnectCollaboration} protocolUpgradeRequired={protocolUpgradeRequired} showEditor={showEditor} filesCollapsed={phone ? !phoneFilesOpen : filesCollapsed}
      toggleFilesPanel={toggleFilesPanel} workspaceLayout={workspaceLayout} changeWorkspaceLayout={changeWorkspaceLayout}
      onBack={() => { void (drawioEditor.current?.confirmClose() ?? Promise.resolve(true)).then((confirmed) => { if (confirmed) onBack(); }); }} onShare={() => setShareOpen(true)} showCitationLibrary={showCitationLibrary}
      citationLibraryOpen={citationLibraryOpen} onCitationLibrary={() => setCitationLibraryOpen(true)}
      onHistory={() => setHistoryOpen(true)} onGit={() => setGitOpen(true)} canManageGit={project.ownerId === user.id}
      formatting={formatting} readOnly={readOnly} collaborationSynced={collaborationSynced}
      onToggleComments={() => {
        const opening = sidePanel !== "comments" || Boolean(singleCommentId);
        setSingleCommentId(null);
        if (opening) setCommentScope("project");
        setSidePanel(opening ? "comments" : null);
      }}
      commentsOpen={sidePanel === "comments"} unresolvedCommentCount={projectCommentSummary?.unresolvedCount ?? project.unresolvedCommentCount ?? 0}
      onToggleSettings={() => setSidePanel(sidePanel === "settings" ? null : "settings")}
      settingsOpen={sidePanel === "settings"} compileBusy={compileBusy} sharedCompiling={sharedCompiling} showCompileShortcut={saveShortcutMode === "compile"}
      localCompiling={localCompiling} cancelling={cancelling} onCompile={() => void compile()} onCancelCompile={() => void cancelCompile()}
      changingCompileEngine={changingCompileEngineFor === projectId} onCompileEngineChange={(engine) => void changeCompileEngine(engine)}
    />
    {protocolUpgradeRequired && <div className="workspace-update-banner" role="alert">
      <AlertTriangle size={15} />
      <span>{t("workspaceUpdates.protocolUpgrade")}</span>
      <button type="button" onClick={() => window.location.reload()}>{t("common.reload")}</button>
    </div>}
    {draftResetFailed && <div className="workspace-update-banner" role="alert">
      <AlertTriangle size={15} />
      <span>{t("editor.collaboration.draftCleanupFailed")}</span>
    </div>}
    <div className={`compile-status-slot${showEditor && terminalOpen ? " is-floating" : ""}`} role="status">
      {compileStatusMessage && <div className={`compile-status-strip${compileOutcome === "failed" ? " failed" : ""}`}>{compileBusy ? <LoaderCircle className="spin" size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}<span>{compileStatusMessage}</span></div>}
    </div>
    {(chktex.error || formatterRecovery || remoteFormatLease) && <div className="client-tool-recoveries">
      {chktex.error && <div className="client-tool-recovery" role="alert" title={chktex.error}><AlertTriangle size={15} /><span><strong>{t("chktex.recoveryTitle")}</strong>{t("chktex.recoveryHint")}</span><div className="client-tool-recovery-actions"><button type="button" onClick={chktex.retry}>{t("common.retry")}</button></div><button type="button" className="formatter-diagnostics-dismiss" title={t("common.close")} aria-label={t("common.close")} onClick={chktex.dismissError}><X size={13} /></button></div>}
      {showFormatterRecovery && <div className="client-tool-recovery" role="alert" title={formatterRecovery.detail}><AlertTriangle size={15} /><span><strong>{t(formatterRecovery.kind === "format" ? "editor.texFmtOptionsRecoveryTitle" : formatterRecovery.kind === "load" ? "editor.texFmtRecoveryTitle" : "editor.texFmtRuntimeRecoveryTitle")}</strong>{t("editor.clientToolRecoveryHint")}</span><div className="client-tool-recovery-actions"><button type="button" disabled={formatterRecovery.target.selection ? formatting || readOnly : !availableFormatPath} onClick={() => requestFormatterRetry()}>{t("common.retry")}</button>{project.permission === "owner" && formatterRecovery.kind === "format" && projectTexFmtConfig.trim() && <button type="button" disabled={formatterRecovery.target.selection ? formatting || readOnly : !availableFormatPath} onClick={() => requestFormatterRetry(true)}>{t("editor.resetFormatterOptions")}</button>}<button type="button" onClick={() => window.location.reload()}>{t("common.reload")}</button></div><button type="button" className="formatter-diagnostics-dismiss" title={t("common.close")} aria-label={t("common.close")} onClick={() => setFormatterRecovery(null)}><X size={13} /></button></div>}
      {remoteFormatLease && <div className="client-tool-recovery format-lease-status" role="status"><LoaderCircle className="spin" size={15} /><span>{t("editor.formattingBy", { name: remoteFormatLease.holderName })}</span></div>}
    </div>}
    {historyWarning && <div className="client-tool-recovery" role="status"><AlertTriangle size={15} /><span>{t("history.saveWarning")}</span></div>}
    {error && <div className="toast" onClick={() => setError("")}>{error}</div>}
    {notice && <div className="toast success" onClick={() => setNotice("")}>{notice}</div>}
    <Group orientation="horizontal" className="work-grid" {...panelLayout}>
      {showEditor && <WorkspaceFilePanel drawioEditorUrl={site.drawioEditorUrl} tikzGalleryEnabled={site.tikzGalleryEnabled === true} setTikzGalleryOpen={setTikzGalleryOpen}
        phoneDrawer={phone ? { open: phoneFilesOpen, onClose: () => setPhoneFilesOpen(false) } : undefined}
        project={project} filesPanel={filesPanel} visibleEntries={visibleEntries} persistedSourceSizes={persistedSourceSizes}
        deletedPath={filesEvent?.kind === "delete" ? filesEvent.path : null}
        activeFile={activeFile} activeMainFile={activeMainFile} selectedFile={selectedFile}
        selectedFolder={selectedFolder} expandedFolders={expandedFolders} fileDragActive={fileDragActive}
        uploadingFiles={uploadingFiles} uploadFeedback={uploadFeedback} readOnly={readOnly}
        editorFontSize={editorPreferences.fontSize}
        outline={outline} sourceCursorStore={sourceCursorStore} wordCountBusy={wordCountBusy}
        plainWordCount={plainWordCount} canCountFull={!drawioPath && (plainWordCount ? loadedFile === activeFile : Boolean(activeMainFile))}
        hasSelection={!drawioPath && Boolean(selection.selectedText.trim()) && (plainWordCount || /\.(?:tex|sty|cls)$/i.test(activeFile))} uploadInput={uploadInput}
        setSelectedFolder={setSelectedFolder} setExpandedFolders={setExpandedFolders}
        setMoveEntry={setMoveEntry} setMoveName={setMoveName} setMoveDestination={setMoveDestination}
        setDeleteEntry={setDeleteEntry} setFileDialogError={setFileDialogError}
        setNewFolderName={setNewFolderName} setNewFolderOpen={setNewFolderOpen}
        openNewFile={openNewFile}
        setQuickOpen={(open) => { if (open) openQuickOpenInMode("files"); else setQuickOpen(false); }}
        onProjectSearch={() => setProjectSearchOpen(true)}
        setFileDragActive={setFileDragActive} dismissUploadFeedback={dismissUploadFeedback} setFilesCollapsed={setFilesCollapsed}
        onError={setError}
        uploadFiles={uploadFiles} refreshFiles={() => { void loadFiles().catch((error) => setNotice(errorMessage(error))); }} upload={upload} openFile={(entry) => { openFile(entry); if (phone) setPhoneFilesOpen(false); }} movePathToFolder={movePathToFolder} copyPath={copyPath}
        jumpToSource={(...args) => { jumpToSource(...args); if (phone) setPhoneFilesOpen(false); }}
        syncSourceToPdf={phone || !pdfIdentity ? undefined : (path, line, column) => syncSourceToPdf(pdfIdentity, path, line, column)} onWordCount={(mode) => void requestWordCount(mode)}
      />}
      {showEditor && !phone && <Separator className="resize-handle"><GripVertical size={12} /></Separator>}
      {showEditor && <WorkspaceEditorPanel figurePdf={figurePdf}
        formatControls={!readOnly && !drawioPath && isFormattableLatexFile(activeFile) ? {
          busy: formatting,
          disabled: !availableFormatPath,
          hasSelection: () => selectionRef.current.startOffset < selectionRef.current.endOffset,
          onFormatFile: requestFileFormat,
          onFormatSelection: () => void formatSelectedSource()
        } : null}
        alternativeEditor={drawioPath ? <Suspense fallback={<div className="preview-empty"><LoaderCircle className="spin" size={22} /></div>}><DrawioEditor ref={drawioEditor} key={`${projectId}:${drawioPath}`} projectId={projectId} path={drawioPath} editorUrl={site.drawioEditorUrl} readOnly={!hasWritePermission}
          onClose={() => {
            setDrawioPath(null);
            setSelectedFile((selected) => selected === drawioPath ? activeFile : selected);
          }}
          onChanged={() => { void loadFiles().catch((error) => setError(errorMessage(error))); }} /></Suspense> : undefined}
        mobileSync={!drawioPath && phone && sidePanel !== "comments" ? markdownActive
          ? { disabled: loadedFile !== activeFile, onClick: showCursorInMarkdown, label: t("editor.markdown.showInPreview") }
          : { disabled: !pdfUrl || !canSyncWithPdf, onClick: syncCurrentSourceToPdf } : undefined}
        terminal={terminalOpen ? ({ maximized, toggleMaximized }) => <Suspense fallback={<div className="agent-task-empty"><LoaderCircle className="spin" size={18} /></div>}><AgentTerminal projectId={projectId} readOnly={readOnly} onHide={() => setTerminalOpen(false)} maximized={maximized} onToggleMaximized={toggleMaximized}
          review={agentChanges} activeChangeId={activeAgentChangeId} onShowChange={showAgentChange} reviewFocus={agentReviewFocus}
          pasteRequest={agentPasteRequest} onPasteFinished={finishAgentPaste} /></Suspense> : null}
        project={project} projectId={projectId} activeFile={activeFile} mainFile={activeMainFile} openTabs={openTabs}
        content={content} loadedFile={loadedFile} readOnly={readOnly} comments={comments}
        focusComment={focusComment} editorPreferences={editorPreferences} onVimActiveFileChange={setVimActiveFile} completionIndex={completionIndex}
        nativeSpellCheck={spellingActive && (!harperActive || spellCheck.nativeFallback)} dictionaryWords={dictionaryWords} spellCheckIssues={spellCheck.issues}
        spellCheckRevision={contentDocumentRevision} liveDocumentRevisionRef={liveDocumentRevisionRef}
        spellCheckJump={spellCheck.jump} sourceJump={sourceJump} onSourceJumpHandled={finishSourceJump} collaborativeText={collaborativeText}
        collaborationAwareness={collaboration.awareness} undoManager={activeFile && hasWritePermission ? collaboration.getUndoManager(activeFile) : undefined}
        editorNotice={editorNotice} activateTab={activateTab} closeTab={closeTab}
        handleTabKeyDown={handleTabKeyDown} reorderTab={reorderTab} updateEditorContent={updateEditorContent}
        setSelection={(selectedText, startOffset, endOffset) => setSelection({ selectedText, startOffset, endOffset })}
        onAddComment={(selectedText, startOffset, endOffset, source) => openComment({ selectedText, startOffset, endOffset }, source)}
        onSelectionHistory={(selectedText, startOffset, endOffset, source) => {
          setSelectionHistoryTarget({ filePath: activeFile, selection: { selectedText, startOffset, endOffset }, source });
        }}
        onCommentClick={openCommentFromSource}
        onSpellCheckReplace={replaceSpellCheckIssue} onReferenceNavigate={navigateToReference} onCursor={updateSourceCursor} cursorMemory={cursorMemory}
        agentChanges={activeAgentChanges} activeAgentChangeId={activeAgentChangeId}
        agentChangeReveal={agentChangeReveal?.path === activeFile ? agentChangeReveal : null} onAgentChangesStale={agentChanges.refreshSoon}
        onOpenAgentChange={agentPanelAvailable ? openAgentChangeReview : undefined}
      />}
      {showPreview && <WorkspacePreviewPanel
        mobileSync={phone}
        commentsOpen={sidePanel === "comments"} onCommentsHost={setCommentsHost}
        projectId={projectId} activeMainFile={activeMainFile} previewTab={previewSurface} diagnosticTab={diagnosticTab}
        pdfUrl={pdfUrl} pdfLoadingMode={pdfLoadingMode} pdfLoading={pdfLoading} pdfCompiledAt={pdfCompiledAt}
        pdfSizeBytes={pdfSizeBytes} pdfEngine={pdfEngine} pdfCompiledLabel={pdfCompiledLabel} pdfTargetLabel={pdfTargetLabel} pdfDownloadUrl={pdfDownloadUrl}
        pdfTarget={pdfTarget} pdfViewMemory={pdfViewMemory} pdfViewport={pdfViewport} showPdfOutline={editorPreferences.showPdfOutline} activeFile={activeFile}
        compileBusy={compileBusy} compileLog={compileLog} compileDiagnostics={compileDiagnostics}
        artifacts={artifacts} submission={submission}
        artifactPreview={artifactPreview} artifactLoading={artifactLoading} cleaning={cleaning}
        readOnly={readOnly} collaborationSynced={collaborationSynced} workspaceLayout={workspaceLayout} showSyncResize={!drawioPath && showEditor && showPreview}
        selectPreviewTab={choosePreviewSurface} markdown={markdownPreview}
        changeWorkspaceLayout={changeWorkspaceLayout} onSetPdfViewport={setPdfViewport} onResetPdfViewport={resetPdfViewport} onPdfDisplayed={pdfDisplayed}
        syncVisiblePdfToSource={() => syncVisiblePdfToSource(pdfIdentity)}
        syncCurrentSourceToPdf={syncCurrentSourceToPdf}
        syncPdfToSource={(page, x, y) => syncPdfToSource(pdfIdentity, page, x, y)}
        canSyncWithPdf={!drawioPath && canSyncWithPdf} canSyncPdfToSource={!drawioPath && canSyncPdfToSource} files={files}
        jumpToSource={jumpToSource} onSetCleanMode={setCleanMode}
        viewArtifact={viewArtifact}
      />}
      <WorkspaceContextPanel key={projectId}
        phone={phone}
        commentsHost={showPreview ? commentsHost : undefined}
        sidePanel={sidePanel} onClose={() => setSidePanel(null)} project={project} projectId={projectId}
        site={site} files={files} currentUserId={user.id} comments={singleCommentId ? comments : reviewComments} commentDraftStore={commentDraftStore} commentsLoading={singleCommentId ? fileCommentsLoading : reviewCommentsLoading}
        commentsError={(singleCommentId ? fileCommentsError : reviewCommentsError) || mentionsError} onRetryComments={singleCommentId ? retryFileComments : retryReviewComments} activeFile={activeFile}
        singleCommentId={singleCommentId} onShowAllComments={() => { setSingleCommentId(null); setCommentScope("project"); }}
        hasProjectCommentsScope={hasProjectCommentsScope} commentScope={commentScope} onCommentScopeChange={setCommentScope}
        focusedCommentId={sourceCommentTarget?.filePath === activeFile ? sourceCommentTarget.id : focusComment?.id}
        commentFocusNonce={sourceCommentTarget?.nonce}
        onClearFocusComment={() => { setSourceCommentTarget(null); setFocusComment(null); setTargetMention(null); }} unreadMentions={unreadMentions}
        onMarkMentionRead={markMentionRead} onMarkAllMentionsRead={markAllMentionsRead}
        targetCommentId={targetMention?.commentId} targetReplyId={targetMention?.replyId}
        onFocusComment={focusReviewComment} onToggleComment={toggleComment}
        onReplyComment={replyToComment} onEditComment={editComment} onDeleteComment={deleteComment}
        onEditCommentReply={editCommentReply} onDeleteCommentReply={deleteCommentReply}
        onAskAgentAboutComment={agentAccess.enabled && hasWritePermission && !phone ? askAgentAboutComment : undefined}
        dictionaryWords={dictionaryWords} onDictionaryChange={setDictionaryWords}
        editorPreferences={editorPreferences} onEditorPreferences={updateEditorPreferences} harper={harper}
        writingChecks={{ ...spellCheck.overview, jumpToIssue: (index) => navigateFromDrawio(() => {
          if (workspaceLayoutRef.current === "pdf-only") setWorkspaceLayout("editor-pdf");
          spellCheck.overview.jumpToIssue(index);
        }) }}
        onProject={applyProjectSettings}
      />
    </Group>
    {wordCountOpen && <LazyModal title={t("editor.wordCountTitle")} onClose={() => setWordCountOpen(false)}><WordCountDialog open mode={wordCountMode} path={wordCountPath} busy={wordCountBusy}
      error={wordCountError} result={wordCountResult} plainResult={wordCountPlainResult} onOpenChange={setWordCountOpen} /></LazyModal>}
    <FileFormatConfirmation {...fileFormat.dialog} />
    <WorkspaceDialogs
      projectSearchOpen={projectSearchOpen} setProjectSearchOpen={setProjectSearchOpen}
      onSearchNavigate={(path, line, column, matchText) => {
        if (workspaceLayout === "pdf-only") changeWorkspaceLayout(phone ? "editor-only" : "editor-pdf");
        if (phone) setPhoneFilesOpen(false);
        jumpToSource(path, line, column, matchText);
      }}
      user={user} project={project} projectId={projectId} activeFile={activeFile}
      content={citationLibraryOpen && activeFile ? collaboration.getText(activeFile).toString() : content} maxCitationBibtexBytes={site.maxCitationBibtexBytes} files={files} directoryEntries={directoryEntries} readOnly={readOnly}
      resourcePreview={resourcePreview} resourcePreviewLoading={resourcePreviewLoading}
      setResourcePreview={setResourcePreview} setResourcePreviewLoading={setResourcePreviewLoading}
      uploadConflict={uploadConflict} setUploadConflict={setUploadConflict} dismissUploadFeedback={dismissUploadFeedback} uploadFiles={uploadFiles}
      cleanMode={cleanMode} setCleanMode={setCleanMode} cleanCompile={cleanCompile}
      newFileKind={newFileKind} closeNewFile={closeNewFile} newFilePath={newFilePath}
      setNewFilePath={setNewFilePath} newFolderOpen={newFolderOpen} setNewFolderOpen={setNewFolderOpen}
      newFolderName={newFolderName} setNewFolderName={setNewFolderName} selectedFolder={selectedFolder}
      fileDialogError={fileDialogError} setFileDialogError={setFileDialogError}
      createFile={createFile} createFolder={createFolder} moveEntry={moveEntry}
      setMoveEntry={setMoveEntry} moveName={moveName} setMoveName={setMoveName}
      moveDestination={moveDestination} setMoveDestination={setMoveDestination} movePath={movePath}
      deleteEntry={deleteEntry} setDeleteEntry={setDeleteEntry} deleteActiveSessions={deleteActiveSessions}
      deletingPath={deletingPath} deletingOpenDrawio={Boolean(deleteEntry && drawioPath && pathContains(deleteEntry.path, drawioPath))}
      removePath={removePath} commentOpen={commentOpen} closeComment={closeComment}
      commentSelection={commentSelection} commentSuggestion={commentSuggestion} setCommentSuggestion={setCommentSuggestion} commentText={commentText} setCommentText={setCommentText} commentSubmitting={commentSubmitting}
      cancelComment={cancelComment} commentDraftRestored={commentDraftRestored} commentDraftCanRetarget={commentDraftCanRetarget}
      useCurrentCommentSelection={useCurrentCommentSelection}
      commentError={commentError} addComment={addComment}
      shareOpen={shareOpen} setShareOpen={setShareOpen} onSharedMemberCountChange={updateSharedMemberCount} citationLibraryOpen={showCitationLibrary && citationLibraryOpen}
      setCitationLibraryOpen={setCitationLibraryOpen} insertCitationAtCursor={insertCitationAtCursor}
      tikzGalleryOpen={tikzGalleryOpen} setTikzGalleryOpen={setTikzGalleryOpen} tikzGalleryFolder={selectedFolder} addFile={addFile}
      quickOpen={quickOpen} setQuickOpen={setQuickOpen} quickOpenMode={quickOpenRequest.mode} quickOpenRequestNonce={quickOpenRequest.nonce} quickOpenCommands={quickOpenCommands} openFile={openFile}
      selectionHistoryTarget={selectionHistoryTarget} closeSelectionHistory={() => setSelectionHistoryTarget(null)}
      historyOpen={historyOpen} setHistoryOpen={setHistoryOpen} gitOpen={gitOpen} setGitOpen={setGitOpen}
      save={save} permissionDowngrade={permissionDowngrade} permissionDowngradeBusy={permissionDowngradeBusy}
      permissionDowngradeError={permissionDowngradeError}
      dismissPermissionDowngrade={dismissPermissionDowngrade} discardPermissionDraft={discardPermissionDraft}
    />
  </div>;
}
