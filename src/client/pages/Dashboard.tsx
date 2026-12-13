import { readProjectOrder, saveProjectOrder } from "../projectPreferences";
import type { ProjectCatalogFilters } from "../types";
import { formatBytes } from "../formatBytes";
import { lazy, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Trans, useTranslation } from "react-i18next";
import { api, apiUpload, isAbortError } from "../api";
import { ConfirmDialog, Modal } from "../Dialog";
import type { DashboardData, Project, ProjectCatalogCounts, ProjectListPagination, ProjectOwnershipScope, ProjectTag, SiteConfig, TagColor, User } from "../types";
import i18n from "../i18n";
import { errorMessage } from "../errors";
import { SlidersHorizontal, Activity, AlertTriangle, Archive, ArrowDownUp, ArrowLeft, ArrowRightLeft, BookMarked, ChevronLeft, ChevronRight, FileArchive, FolderKanban, FolderOpen, FolderPlus, Folders, LayoutGrid, List, LoaderCircle, SearchX, Sparkles, Tags, TerminalSquare, Upload, Users, X } from "lucide-react";
import { UserMenu } from "../UserMenu";
import { SiteFooter, SiteLogo } from "./SiteChrome";
import { UpdateNotification } from "../UpdateNotification";
import { ProjectListRow } from "./ProjectListRow";
import { ProjectOwnershipTabs } from "./ProjectOwnershipTabs";
import { ProjectGridCard } from "./ProjectGridCard";
import { NewProjectDialog } from "./NewProjectDialog";
import { ProjectImportActivity } from "./ProjectImportActivity";
import { LazyModal, LazyPage } from "../LazyLoadBoundary";
import { appPath, scopedStorageKey } from "../basePath";
import { formatRelativeTime, useRelativeTimeNow } from "../relativeTime";
import { formatDateTime } from "../dateTime";
import { PROJECT_DELETION_DURATION_MS, useDeletionTransitions } from "../useDeletionTransitions";
import { useAgentAccess } from "../agents/useAgentAccess";
import { PROJECT_ORDER_LIMIT, DEFAULT_PROJECT_PAGE_SIZE, type ProjectActivityScope } from "../../shared/projectCatalog";
import type { ProjectIconUpdate } from "../../shared/projectIcons";
import { readStorage, writeStorage } from "../browserStorage";

const projectKey = (project: Project) => project.id;
const emptyProjects: Project[] = [];
const zeroProjectCounts: ProjectCatalogCounts = { all: 0, owned: 0, shared: 0 };
// Match the breakpoint hiding top-action-label and project-action-label in CSS.
const compactActionsQuery = "(max-width: 1250px)";
const compactActionsSnapshot = () => window.matchMedia?.(compactActionsQuery).matches ?? false;
const subscribeCompactActions = (notify: () => void) => {
  const query = window.matchMedia?.(compactActionsQuery);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
};
const FAVORITES = "@favorites";
type ProjectSort = ProjectCatalogFilters["sort"];

function initialProjectView() {
  const saved = readStorage(scopedStorageKey("texlite-project-view"));
  if (saved === "grid" || saved === "list") return saved;
  return window.matchMedia?.("(max-width: 600px)").matches ? "list" : "grid";
}

const requestKey = (ownership: ProjectOwnershipScope, activity: ProjectActivityScope, page: number, search: string, tag: string, sort: ProjectSort) =>
  JSON.stringify([ownership, activity, page, search, tag, sort]);

const SystemMetricsDialog = lazy(() => import("../SystemMetricsDialog").then((module) => ({ default: module.SystemMetricsDialog })));
const CitationLibraryDialog = lazy(() => import("../CitationLibraryDialog").then((module) => ({ default: module.CitationLibraryDialog })));
const AdminUsers = lazy(() => import("./AdminUsers").then((module) => ({ default: module.AdminUsers })));
const AgentManagement = lazy(() => import("./AgentManagement").then((module) => ({ default: module.AgentManagement })));
const TagManagementDialog = lazy(() => import("./TagManagementDialog").then((module) => ({ default: module.TagManagementDialog })));
const ProjectIconPickerDialog = lazy(() => import("./ProjectIconPickerDialog").then((module) => ({ default: module.ProjectIconPickerDialog })));
const GitHubAccountDialog = lazy(() => import("../GitHubAccountDialog").then((module) => ({ default: module.GitHubAccountDialog })));


export function Dashboard({ site, user, initialData, onDataChange, onUser, onProjectCountsChange, onOpenProject }: {
  site: SiteConfig;
  user: User;
  initialData: DashboardData | null;
  onDataChange: (data: DashboardData) => void;
  onUser: (user: User | null) => void;
  onProjectCountsChange: (show: boolean) => void;
  onOpenProject: (id: string, mentionId?: string) => void;
}) {
  const { t } = useTranslation();
  const showProjectCounts = user.showProjectCounts !== false;
  const compactActions = useSyncExternalStore(subscribeCompactActions, compactActionsSnapshot, () => false);
  const actionTooltipProps = { "data-texlite-tooltips": compactActions ? undefined : "off" };
  const [projects, setProjects] = useState<Project[]>(() => initialData?.projects ?? []);
  const [tags, setTags] = useState<ProjectTag[]>(() => initialData?.tags ?? []);
  const [pagination, setPagination] = useState<ProjectListPagination>(() => initialData?.pagination ?? {
    page: 1, pageSize: DEFAULT_PROJECT_PAGE_SIZE, total: initialData?.projects.length ?? 0, totalPages: initialData?.projects.length ? 1 : 0
  });
  const [counts, setCounts] = useState(() => initialData?.counts ?? zeroProjectCounts);
  const [activeCounts, setActiveCounts] = useState(() => initialData?.activeCounts ?? zeroProjectCounts);
  const [archivedCounts, setArchivedCounts] = useState(() => initialData?.archivedCounts ?? zeroProjectCounts);
  const [ownership, setOwnership] = useState<ProjectOwnershipScope>(() => initialData?.filters.ownership ?? "all");
  const [adminOpen, setAdminOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const agentAccess = useAgentAccess(user.id);
  const [metricsOpen, setMetricsOpen] = useState(false);
  const [citationLibraryOpen, setCitationLibraryOpen] = useState(false);
  const [githubAccountOpen, setGitHubAccountOpen] = useState(false);
  const [error, setError] = useState("");
  const [tagAssignmentError, setTagAssignmentError] = useState("");
  const [renameError, setRenameError] = useState("");
  const [duplicateError, setDuplicateError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importName, setImportName] = useState("");
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importError, setImportError] = useState("");
  const [importPhase, setImportPhase] = useState<"uploading" | "processing" | null>(null);
  const [importProgress, setImportProgress] = useState<number | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const projectSearchInput = useRef<HTMLInputElement>(null);
  const tagFilterControl = useRef<HTMLDivElement>(null);
  const tagFilterToggle = useRef<HTMLButtonElement>(null);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState(() => initialData?.filters.search ?? "");
  const [tagFilter, setTagFilter] = useState(() => initialData?.filters.tag ?? "");
  const [tagFiltersOpen, setTagFiltersOpen] = useState(false);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [tagProject, setTagProject] = useState<Project | null>(null);
  const [projectIconTarget, setProjectIconTarget] = useState<Project | null>(null);
  const [renameProject, setRenameProject] = useState<Project | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [duplicateProject, setDuplicateProject] = useState<Project | null>(null);
  const [duplicateValue, setDuplicateValue] = useState("");
  const [duplicating, setDuplicating] = useState(false);
  const [deleteProject, setDeleteProject] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletedProjectId, setDeletedProjectId] = useState<string | null>(null);
  const [transferProject, setTransferProject] = useState<Project | null>(null);
  const [transferUsers, setTransferUsers] = useState<Array<{ id: string; username: string; displayName?: string }>>([]);
  const [transferUserId, setTransferUserId] = useState("");
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState("");
  const [view, setView] = useState<"grid" | "list">(initialProjectView);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [favorites, setFavorites] = useState(() => readProjectOrder(user.id));
  const [sort, setSort] = useState<ProjectSort>(() => {
    const value = initialData?.filters.sort ?? readStorage(scopedStorageKey("texlite-project-sort"));
    return value === "created" ? value : "updated";
  });
  const toggleFavorite = (id: string) => {
    const current = favorites.includes(id);
    if (!current && favorites.length >= PROJECT_ORDER_LIMIT) {
      setError(t("ui.favoriteLimit", { count: PROJECT_ORDER_LIMIT }));
      return;
    }
    const next = current ? favorites.filter(item => item !== id) : [id, ...favorites];
    if (!saveProjectOrder(user.id, next)) { setError(t("ui.storageError")); return; }
    setFavorites(next);
  };
  const [browseActivity, setBrowseActivity] = useState<ProjectActivityScope>(() => initialData?.filters.browseActivity ?? "active");
  const [searchActivity, setSearchActivity] = useState<ProjectActivityScope>(() => initialData?.filters.search.trim() ? initialData.filters.activity : "all");
  const search = query.trim();
  const activity = search ? searchActivity : browseActivity;
  const [archiveBusy, setArchiveBusy] = useState("");
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null);
  const [page, setPage] = useState(() => initialData?.pagination.page ?? 1);
  const relativeTimeNow = useRelativeTimeNow();
  const [loadedKey, setLoadedKey] = useState(() => initialData ? requestKey(initialData.filters.ownership, initialData.filters.activity,
    initialData.pagination.page, initialData.filters.search.trim(), initialData.filters.tag, initialData.filters.sort) : "");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refresh = () => setRefreshVersion((current) => current + 1);
  const requestSequence = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const mentionOpenRequest = useRef<AbortController | null>(null);
  useEffect(() => () => mentionOpenRequest.current?.abort(), []);
  const switchDashboardPage = (next: "agents" | "users" | "citations") => {
    mentionOpenRequest.current?.abort();
    setAgentsOpen(!agentsOpen && next === "agents");
    setAdminOpen(!adminOpen && next === "users");
    setCitationLibraryOpen(!citationLibraryOpen && next === "citations");
  };
  const openProject = (id: string, mentionId?: string) => {
    mentionOpenRequest.current?.abort();
    if (mentionId) onOpenProject(id, mentionId);
    else onOpenProject(id);
  };
  const currentRequestKey = requestKey(ownership, activity, page, search, tagFilter, sort);
  const resultsCurrent = loadedKey === currentRequestKey;
  const { entries: displayedProjects, finishExit } = useDeletionTransitions(resultsCurrent ? projects : emptyProjects, {
    scopeKey: `${currentRequestKey}|${view}|${adminOpen}|${citationLibraryOpen}`,
    deletedKey: deletedProjectId, keyOf: projectKey, duration: PROJECT_DELETION_DURATION_MS
  });
  const load = (scope: ProjectOwnershipScope, activity: ProjectActivityScope, pageNumber: number, search: string, tag: string, order: ProjectSort) => {
    const params = new URLSearchParams({ page: String(pageNumber), pageSize: String(DEFAULT_PROJECT_PAGE_SIZE), sort: order, scope, activity });
    if (view === "grid") params.set("previews", "1");
    if (search) params.set("search", search);
    if (tag === FAVORITES) params.set("favorites", favorites.join(","));
    else if (tag) params.set("tag", tag);
    setError("");
    const sequence = ++requestSequence.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    return Promise.all([
      api<Omit<DashboardData, "tags" | "filters">>(`/api/projects?${params.toString()}`, { signal: controller.signal }),
      api<{ tags: ProjectTag[] }>("/api/tags", { signal: controller.signal })
    ]).then(([projectResult, tagResult]) => {
      if (sequence !== requestSequence.current) return;
      setProjects(projectResult.projects); setTags(tagResult.tags); setPagination(projectResult.pagination); setPage(projectResult.pagination.page);
      setCounts(projectResult.counts);
      setActiveCounts(projectResult.activeCounts ?? zeroProjectCounts);
      setArchivedCounts(projectResult.archivedCounts);
      setLoadedKey(requestKey(scope, activity, projectResult.pagination.page, search, tag, order));
    }).catch((e) => { if (!isAbortError(e) && sequence === requestSequence.current) setError(errorMessage(e)); })
      .finally(() => { if (loadController.current === controller) loadController.current = null; });
  };
  useEffect(() => {
    void load(ownership, activity, page, search, tagFilter, sort);
    return () => loadController.current?.abort();
  }, [ownership, activity, page, search, tagFilter, sort, refreshVersion, view, tagFilter === FAVORITES ? favorites : null]);
  const visibleProjectIds = resultsCurrent ? projects.map(({ id }) => id).join(",") : "";
  useEffect(() => {
    if (!visibleProjectIds || agentsOpen || adminOpen || citationLibraryOpen) return;
    let request: AbortController | null = null;
    let lastRequested = -Infinity;
    const refreshCounts = () => {
      if (document.visibilityState === "hidden" || loadController.current || request || Date.now() - lastRequested < 15_000) return;
      const controller = request = new AbortController();
      const catalogRequest = requestSequence.current;
      lastRequested = Date.now();
      const params = new URLSearchParams({ ids: visibleProjectIds });
      void api<{ counts: Record<string, number> }>(`/api/projects/mention-counts?${params}`, { signal: controller.signal })
        .then(({ counts }) => {
          if (controller.signal.aborted || requestSequence.current !== catalogRequest) return;
          setProjects((current) => current.map((project) => {
            const count = counts[project.id] ?? 0;
            return (project.unreadMentionCount ?? 0) === count ? project : { ...project, unreadMentionCount: count };
          }));
        }).catch(() => { /* Keep the last known counts on a temporary failure. */ })
        .finally(() => { if (request === controller) request = null; });
    };
    const timer = window.setInterval(refreshCounts, 120_000);
    window.addEventListener("focus", refreshCounts);
    document.addEventListener("visibilitychange", refreshCounts);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshCounts);
      document.removeEventListener("visibilitychange", refreshCounts);
      request?.abort();
    };
  }, [visibleProjectIds, currentRequestKey, agentsOpen, adminOpen, citationLibraryOpen]);
  useEffect(() => {
    if (resultsCurrent) onDataChange({ projects, tags, pagination, counts, activeCounts, archivedCounts,
      filters: { ownership, activity, browseActivity, search: query, tag: tagFilter, sort } });
  }, [projects, tags, pagination, counts, activeCounts, archivedCounts, loadedKey, currentRequestKey, browseActivity, query]);
  useEffect(() => {
    if (!tagFiltersOpen) return;
    const closeWhenOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !tagFilterControl.current?.contains(event.target)) setTagFiltersOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (tagFilterControl.current?.contains(document.activeElement)) tagFilterToggle.current?.focus();
      setTagFiltersOpen(false);
    };
    document.addEventListener("pointerdown", closeWhenOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeWhenOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [tagFiltersOpen]);
  const changeView = (next: "grid" | "list") => { setProjectMenuId(null); setView(next); writeStorage(scopedStorageKey("texlite-project-view"), next); };
  const changeSort = (next: ProjectSort) => { setSort(next); setPage(1); writeStorage(scopedStorageKey("texlite-project-sort"), next); };
  const changeOwnership = (next: ProjectOwnershipScope) => {
    if (next === ownership) return;
    setOwnership(next); setPage(1); setProjectMenuId(null);
  };
  const changeActivity = (next: ProjectActivityScope) => {
    if (next === activity) return;
    if (search) setSearchActivity(next); else setBrowseActivity(next);
    setPage(1); setProjectMenuId(null);
  };
  const changeSearch = (next: string) => {
    if (!search && next.trim()) setSearchActivity("all");
    setQuery(next);
    if (next.trim() !== search) { setPage(1); setProjectMenuId(null); }
  };
  const changeTagFilter = (next: string) => { setTagFilter(next); setPage(1); };
  const selectTagFilter = (next: string) => {
    changeTagFilter(next);
    setTagFiltersOpen(false);
    tagFilterToggle.current?.focus();
  };
  const importProject = async () => {
    if (!importFile) return;
    const file = importFile;
    const maxSize = site.maxUploadSizeMB;
    if (file.size > maxSize * 1024 * 1024) return setImportError(t("errors.fileTooLarge", { size: maxSize }));
    setImporting(true); setImportError(""); setImportPhase("uploading"); setImportProgress(0);
    const data = new FormData();
    data.append("file", file);
    try {
      const { project } = await apiUpload<{ project: Project }>(`/api/projects/import?name=${encodeURIComponent(importName.trim())}`, data, {
        onProgress: (loaded, total) => {
          setImportProgress(total ? Math.min(99, Math.floor(loaded / total * 100)) : null);
        },
        onUploadComplete: () => {
          setImportProgress(null);
          setImportPhase("processing");
        }
      });
      setImportOpen(false); setImportFile(null); setImportName(""); openProject(project.id);
    } catch (e) {
      setImportError(errorMessage(e));
    }
    finally { setImporting(false); setImportPhase(null); setImportProgress(null); }
  };
  const selectImportFile = (file: File | null) => {
    if (importing) return;
    if (file && !file.name.toLocaleLowerCase().endsWith(".zip")) {
      setImportError(t("errors.zipOnly")); return;
    }
    setImportError("");
    setImportFile(file);
    if (file && !importName) setImportName(file.name.replace(/\.zip$/i, ""));
  };
  const logout = async () => {
    await api("/api/auth/logout", { method: "POST" });
    onUser(null);
  };

  const toggleProjectTag = async (tag: ProjectTag) => {
    if (!tagProject) return;
    const assigned = tagProject.tags.some((item) => item.id === tag.id);
    setTagAssignmentError("");
    try {
      const result = await api<{ tags: ProjectTag[]; project: Project }>(
        assigned ? `/api/projects/${tagProject.id}/tags/${tag.id}` : `/api/projects/${tagProject.id}/tags`,
        assigned ? { method: "DELETE" } : { method: "POST", body: JSON.stringify({ tagId: tag.id }) }
      );
      const updated = result.project;
      setTagProject(updated);
      setProjects((current) => current.map((project) => project.id === updated.id ? updated : project));
      refresh();
    } catch (e) { setTagAssignmentError(errorMessage(e)); }
  };

  const addManagedTag = (tag: ProjectTag) => {
    setTags((current) => [...current, tag].sort((left, right) => left.name.localeCompare(right.name)));
  };

  const updateManagedTag = (tag: ProjectTag) => {
    const replaceTag = (current: ProjectTag[]) => current.map((item) => item.id === tag.id ? tag : item);
    setTags((current) => replaceTag(current).sort((left, right) => left.name.localeCompare(right.name)));
    setProjects((current) => current.map((project) => ({ ...project, tags: replaceTag(project.tags) })));
    setTagProject((current) => current ? { ...current, tags: replaceTag(current.tags) } : null);
    refresh();
  };

  const deleteManagedTag = (tagId: string) => {
    setTags((current) => current.filter((tag) => tag.id !== tagId));
    setProjects((current) => current.map((project) => ({ ...project, tags: project.tags.filter((tag) => tag.id !== tagId) })));
    setTagProject((current) => current ? { ...current, tags: current.tags.filter((tag) => tag.id !== tagId) } : null);
    setTagFilter((current) => current === tagId ? "" : current);
    setPage(1);
    refresh();
  };

  const saveProjectIcon = async (projectId: string, changes: ProjectIconUpdate) => {
    const result = await api<{ project: Project }>(`/api/projects/${projectId}/icon`, {
      method: "PATCH",
      body: JSON.stringify(changes)
    });
    setProjects((current) => {
      const updated = current.map((project) => project.id === result.project.id ? result.project : project);
      return sort === "updated"
        ? updated.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.name.localeCompare(right.name))
        : updated;
    });
    refresh();
  };

  const rename = async () => {
    if (!renameProject || !renameValue.trim() || renaming) return;
    setRenaming(true);
    setRenameError("");
    try {
      const result = await api<{ project: Project }>(`/api/projects/${renameProject.id}`, {
        method: "PATCH", body: JSON.stringify({ name: renameValue })
      });
      setProjects((current) => current.map((project) => project.id === result.project.id ? result.project : project));
      setRenameProject(null); setRenameValue("");
      refresh();
    } catch (e) { setRenameError(errorMessage(e)); }
    finally { setRenaming(false); }
  };

  const duplicate = async () => {
    if (!duplicateProject || !duplicateValue.trim()) return;
    setDuplicating(true); setDuplicateError("");
    try {
      await api(`/api/projects/${duplicateProject.id}/duplicate`, {
        method: "POST", body: JSON.stringify({ name: duplicateValue })
      });
      setDuplicateProject(null); setDuplicateValue("");
      refresh();
    } catch (e) { setDuplicateError(errorMessage(e)); }
    finally { setDuplicating(false); }
  };

  const removeProject = async () => {
    if (!deleteProject || deleting) return;
    setDeleting(true);
    setDeleteError("");
    const sequence = requestSequence.current;
    try {
      await api(`/api/projects/${deleteProject.id}`, { method: "DELETE" });
      if (sequence === requestSequence.current) {
        setDeletedProjectId(deleteProject.id);
        removeFromCatalog(deleteProject, "delete");
      }
      setDeleteProject(null);
      refresh();
    } catch (e) { setDeleteError(errorMessage(e)); }
    finally { setDeleting(false); }
  };

  const openTransfer = async (project: Project) => {
    setTransferProject(project);
    setTransferUserId("");
    setTransferUsers([]);
    setTransferError("");
    setTransferBusy(true);
    try {
      const result = await api<{ users: Array<{ id: string; username: string; displayName?: string }> }>("/api/users");
      setTransferUsers(result.users.filter((candidate) => candidate.id !== project.ownerId));
    } catch (e) { setTransferError(errorMessage(e)); }
    finally { setTransferBusy(false); }
  };

  const transferOwnership = async () => {
    if (!transferProject || !transferUserId) return;
    setTransferBusy(true);
    setTransferError("");
    try {
      await api(`/api/projects/${transferProject.id}/owner`, {
        method: "PUT", body: JSON.stringify({ userId: transferUserId })
      });
      setTransferProject(null);
      setTransferUserId("");
      refresh();
    } catch (e) { setTransferError(errorMessage(e)); }
    finally { setTransferBusy(false); }
  };

  const changeActivityCount = (project: Project, archived: boolean, delta: number) => {
    const scope = project.ownerId === user.id ? "owned" : "shared";
    const setCount = archived ? setArchivedCounts : setActiveCounts;
    setCount((current) => ({ ...current, all: Math.max(0, current.all + delta),
      [scope]: Math.max(0, current[scope] + delta) }));
  };

  const removeFromCatalog = (project: Project, action: "delete" | "archive") => {
    setProjects((current) => current.filter((item) => item.id !== project.id));
    if (action === "delete") {
      if (favorites.includes(project.id)) toggleFavorite(project.id);
      const scope = project.ownerId === user.id ? "owned" : "shared";
      changeActivityCount(project, Boolean(project.archived), -1);
      setCounts((current) => ({ ...current, all: Math.max(0, current.all - 1), [scope]: Math.max(0, current[scope] - 1) }));
    }
    const nextTotal = Math.max(0, pagination.total - 1);
    const totalPages = Math.ceil(nextTotal / pagination.pageSize);
    const nextPage = totalPages === 0 ? 1 : Math.min(page, totalPages);
    setPagination({ ...pagination, page: nextPage, total: nextTotal, totalPages });
    setPage(nextPage);
  };

  const toggleArchive = async (project: Project) => {
    const archive = !project.archived;
    setArchiveBusy(project.id); setError("");
    const sequence = requestSequence.current;
    try {
      await api(`/api/projects/${project.id}/archive`, { method: archive ? "PUT" : "DELETE" });
      if (sequence === requestSequence.current) {
        changeActivityCount(project, !archive, -1);
        changeActivityCount(project, archive, 1);
        if (activity === "all") setProjects((current) => current.map((item) => item.id === project.id ? { ...item, archived: archive } : item));
        else removeFromCatalog(project, "archive");
      }
      refresh();
    } catch (e) { setError(errorMessage(e)); }
    finally { setArchiveBusy(""); }
  };

  const openUnreadMention = async (project: Project) => {
    mentionOpenRequest.current?.abort();
    const controller = new AbortController();
    mentionOpenRequest.current = controller;
    try {
      const result = await api<{ mentions: Array<{ id: string }> }>(`/api/projects/${project.id}/mentions?unread=1&limit=1`, { signal: controller.signal });
      if (!controller.signal.aborted) openProject(project.id, result.mentions[0]?.id);
    } catch (mentionError) {
      if (!controller.signal.aborted && !isAbortError(mentionError)) setError(errorMessage(mentionError));
    } finally { if (mentionOpenRequest.current === controller) mentionOpenRequest.current = null; }
  };

  const formatTime = (value: string) => formatDateTime(value, i18n.resolvedLanguage);
  const formatProjectCreatedDate = (value: string) => {
    return formatDateTime(value, i18n.resolvedLanguage ?? "en", { year: "numeric", month: "2-digit", day: "2-digit" });
  };
  const formatProjectUpdatedTime = (value: string, options?: { singleUnit?: boolean }) => formatRelativeTime(
    value,
    i18n.resolvedLanguage ?? "en",
    relativeTimeNow,
    (key, values) => t(key, values),
    options
  );
  const activeTag = tags.find((tag) => tag.id === tagFilter);
  const tagFilterLabel = t("projects.filterTags");
  const favoriteFilter = tagFilter === FAVORITES;
  const filterName = favoriteFilter ? t("ui.favorites") : activeTag?.name;
  const tagFilterDescription = filterName ? `${tagFilterLabel}: ${filterName}` : tagFilterLabel;

  return <div className="page">
    <header className="topbar">
      <a className="brand-link" href={appPath("/")} aria-label={site.siteName}><SiteLogo siteName={site.siteName} /><span className="site-title">{site.siteName}</span></a>
      <div className="top-actions">
        {user.role === "admin" && <><button {...actionTooltipProps} className="ghost" aria-label={t("metrics.title")} data-tooltip={t("metrics.title")} onClick={() => setMetricsOpen(true)}><Activity aria-hidden size={14} /><span className="top-action-label">{t("metrics.title")}</span></button><button {...actionTooltipProps} className={`ghost${adminOpen ? " top-return-action" : ""}`} aria-label={adminOpen ? t("users.back") : t("users.manage")} data-tooltip={adminOpen ? t("users.back") : t("users.manage")} onClick={() => switchDashboardPage("users")}>{adminOpen ? <ArrowLeft aria-hidden size={14} /> : <Users aria-hidden size={14} />}<span className="top-action-label">{adminOpen ? t("users.back") : t("users.manage")}</span></button></>}
        <button {...actionTooltipProps} className={`ghost${citationLibraryOpen ? " top-return-action" : ""}`} aria-label={citationLibraryOpen ? t("users.back") : t("citationLibrary.title")} data-tooltip={citationLibraryOpen ? t("users.back") : t("citationLibrary.title")} onClick={() => switchDashboardPage("citations")}>{citationLibraryOpen ? <ArrowLeft aria-hidden size={14} /> : <BookMarked aria-hidden size={14} />}<span className="top-action-label">{citationLibraryOpen ? t("users.back") : t("citationLibrary.title")}</span></button>
        {(user.role === "admin" || agentAccess.visible) && <button {...actionTooltipProps} className={`ghost${agentsOpen ? " top-return-action" : ""}`} aria-label={t(agentsOpen ? "agents.back" : user.role === "admin" ? "agents.title" : "agents.tasks")} data-tooltip={t(agentsOpen ? "agents.back" : user.role === "admin" ? "agents.title" : "agents.tasks")} onClick={() => switchDashboardPage("agents")}>{agentsOpen ? <ArrowLeft aria-hidden size={14} /> : <TerminalSquare aria-hidden size={14} />}<span className="top-action-label">{t(agentsOpen ? "agents.back" : user.role === "admin" ? "agents.title" : "agents.tasks")}</span>
          {!agentsOpen && agentAccess.activeCount > 0 && <sup className="agent-active-count" aria-label={t("agents.activeCount", { count: agentAccess.activeCount })}>{agentAccess.activeCount}</sup>}
        </button>}
        <UserMenu user={user} onGitHub={() => setGitHubAccountOpen(true)} onSignOut={logout} onUserChange={onUser} onProjectCountsChange={onProjectCountsChange} />
      </div>
    </header>
    {user.role === "admin" && <div className="dashboard-update"><UpdateNotification key={user.id} userId={user.id} /></div>}
    {agentsOpen ? <main className="dashboard"><LazyPage onClose={() => setAgentsOpen(false)}><AgentManagement user={user} onBack={() => setAgentsOpen(false)} /></LazyPage></main> : adminOpen ? <main className="dashboard"><LazyPage onClose={() => setAdminOpen(false)}><AdminUsers currentUser={user} minPasswordLength={site.minPasswordLength} onBack={() => setAdminOpen(false)} /></LazyPage></main> : citationLibraryOpen ? <main className="dashboard">
      <LazyPage onClose={() => setCitationLibraryOpen(false)}><CitationLibraryDialog page open onOpenChange={setCitationLibraryOpen} onBack={() => setCitationLibraryOpen(false)} currentUserId={user.id} maxBibtexBytes={site.maxCitationBibtexBytes} /></LazyPage>
    </main> : <main className="dashboard">
      <div className="section-title project-catalog-heading"><div><h1><FolderKanban aria-hidden size={25} />{t("projects.title")}</h1><p className="muted">{user.canCreateProjects ? t("projects.subtitle") : t("projects.restricted")}</p></div><div className="section-actions"><button {...actionTooltipProps} aria-label={t("tags.manage")} data-tooltip={t("tags.manage")} onClick={() => setTagManagerOpen(true)}><Tags aria-hidden size={15} /><span className="project-action-label">{t("tags.manage")}</span></button>{user.canCreateProjects && <><button {...actionTooltipProps} aria-label={t("projects.upload")} data-tooltip={t("projects.upload")} onClick={() => { setImportError(""); setImportOpen(true); }}><Upload aria-hidden size={15} /><span className="project-action-label">{t("projects.upload")}</span></button><button {...actionTooltipProps} className="primary" aria-label={t("projects.new")} data-tooltip={t("projects.new")} onClick={() => setCreateOpen(true)}><FolderPlus aria-hidden size={15} /><span className="project-action-label">{t("projects.new")}</span></button></>}</div></div>
      <ProjectOwnershipTabs value={ownership} counts={counts} showCounts={showProjectCounts} onChange={changeOwnership} />
      {error && <p className="error">{error}</p>}
      <div className="project-catalog-content">
        <section id="project-catalog-panel" role="tabpanel" aria-labelledby={`project-tab-${ownership}`} aria-busy={!resultsCurrent && !error}>
          <div className="project-toolbar" data-expanded={filtersOpen}>
            <input aria-label={t("projects.search")} ref={projectSearchInput} type="search" placeholder={t("projects.search")} value={query} onChange={(event) => changeSearch(event.target.value)} />
            <button type="button" className="catalog-filters-toggle" aria-expanded={filtersOpen} aria-controls="catalog-filters"
              title={t("ui.filters")} aria-label={t("ui.filters")} onClick={() => { setFiltersOpen(!filtersOpen); setTagFiltersOpen(false); }}>
              <SlidersHorizontal size={16} />{(tagFilter || activity !== "active" || sort !== "updated") && <span />}
            </button>
            <div className="catalog-filters" id="catalog-filters">
            <div className="project-filter-row">
              <div ref={tagFilterControl} className={`project-tag-filter${tagFilter ? " has-active-filter" : ""}`}>
                <button
                  ref={tagFilterToggle}
                  type="button"
                  className="project-tag-toggle"
                  title={tagFilterDescription}
                  aria-label={tagFilterDescription}
                  aria-expanded={tagFiltersOpen}
                  aria-controls="dashboard-tag-filters"
                  onClick={() => setTagFiltersOpen((current) => !current)}
                >
                  <span className="project-tag-toggle-copy">
                    {favoriteFilter ? <span className="project-star" aria-hidden>★</span> : <Tags className="project-tag-toggle-icon" aria-hidden size={14} />}
                    {activeTag && <TagDot color={activeTag.color} />}
                    <span className="project-tag-toggle-label">{filterName ?? tagFilterLabel}</span>
                  </span>
                  <ChevronRight className="project-tag-toggle-chevron" aria-hidden size={13} />
                </button>
                {tagFilter && <button type="button" className="project-tag-clear" title={t("projects.allTags")} aria-label={t("projects.allTags")} onClick={() => selectTagFilter("")}><X size={13} aria-hidden="true" /></button>}
                {tagFiltersOpen && <div id="dashboard-tag-filters" className="project-tag-filters" role="group" aria-label={tagFilterLabel}>
                  <button type="button" className={!tagFilter ? "active" : ""} aria-pressed={!tagFilter} onClick={() => selectTagFilter("")}>{t("projects.allTags")}</button>
                  <button type="button" className={favoriteFilter ? "active" : ""} aria-pressed={favoriteFilter}
                    title={t("ui.local")} onClick={() => selectTagFilter(favoriteFilter ? "" : FAVORITES)}>
                    <span className="project-star" aria-hidden>★</span><span>{t("ui.favorites")}</span>
                  </button>
                  {tags.length > 0
                    ? tags.map((tag) => <button type="button" key={tag.id} className={tagFilter === tag.id ? "active" : ""} title={tag.name} aria-pressed={tagFilter === tag.id} onClick={() => selectTagFilter(tagFilter === tag.id ? "" : tag.id)}><TagDot color={tag.color} /><span>{tag.name}</span></button>)
                    : <p className="project-tag-empty">{t("tags.none")}</p>}
                </div>}
              </div>
              <div className="project-scope" role="group" aria-label={t("projects.scope")}>
                <button type="button" title={t("projects.scope")} className={activity === "all" ? "active" : ""} onClick={() => changeActivity("all")} aria-pressed={activity === "all"}><Folders aria-hidden size={14} />{t("ui.allStates")}</button>
                <button type="button" className={activity === "active" ? "active" : ""} onClick={() => changeActivity("active")} aria-pressed={activity === "active"}>
                  <FolderOpen aria-hidden size={14} />{t("projects.active")}{showProjectCounts && activeCounts[ownership] > 0 && <sup>{activeCounts[ownership]}</sup>}
                </button>
                <button type="button" className={activity === "archived" ? "active" : ""} onClick={() => changeActivity("archived")} aria-pressed={activity === "archived"}>
                  <Archive aria-hidden size={14} />{t("projects.archived")}{showProjectCounts && archivedCounts[ownership] > 0 && <sup>{archivedCounts[ownership]}</sup>}
                </button>
              </div>
            </div>
            <label className="project-sort"><ArrowDownUp size={14} /><span>{t("projects.sortBy")}</span><select value={sort} onChange={(event) => changeSort(event.target.value as ProjectSort)}><option value="updated">{t("projects.sortModified")}</option><option value="created">{t("projects.sortCreated")}</option>
            </select></label>
            </div>
            <div className="view-toggle" role="group"><button type="button" className={view === "grid" ? "active" : ""} aria-pressed={view === "grid"} aria-label={t("projects.grid")} onClick={() => changeView("grid")} title={t("projects.grid")}><LayoutGrid size={15} aria-hidden="true" /></button><button type="button" className={view === "list" ? "active" : ""} aria-pressed={view === "list"} aria-label={t("projects.list")} onClick={() => changeView("list")} title={t("projects.list")}><List size={15} aria-hidden="true" /></button></div></div>
      {!resultsCurrent && !error && <div className="sr-only" role="status">{t("common.loading")}</div>}
      <div className={`project-grid ${view === "list" ? "list-view" : ""}${projectMenuId ? " project-list-menu-active" : ""}`}>
        {!resultsCurrent && !error && displayedProjects.length === 0 && Array.from({ length: 6 }, (_, index) => (
          view === "list"
            ? <div key={`skeleton-${index}`} className="project-skeleton-row" aria-hidden="true">
                <span className="project-skeleton-avatar skeleton-shimmer" />
                <span className="project-skeleton-cell">
                  <span className="project-skeleton-bar skeleton-shimmer" style={{ width: `${52 + (index % 3) * 14}%` }} />
                  <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: `${30 + (index % 2) * 12}%` }} />
                </span>
                <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "68%" }} />
                <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "74%" }} />
                <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "62%" }} />
              </div>
            : <div key={`skeleton-${index}`} className="project-skeleton-card" aria-hidden="true">
                <div className="project-card-thumbnail">
                  <div className="project-paper project-skeleton-paper">
                    <span className="project-skeleton-bar skeleton-shimmer" style={{ width: "76%", height: 6 }} />
                    <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "44%", height: 4 }} />
                    <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "92%", height: 4 }} />
                    <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "86%", height: 4 }} />
                    <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: "68%", height: 4 }} />
                  </div>
                </div>
                <div className="project-card-caption">
                  <span className="project-skeleton-bar skeleton-shimmer" style={{ width: `${56 + (index % 3) * 14}%`, height: 14 }} />
                  <span className="project-skeleton-bar subtle skeleton-shimmer" style={{ width: `${38 + (index % 2) * 16}%`, height: 11 }} />
                </div>
              </div>
        ))}
        {view === "list" && displayedProjects.length > 0 && <div className="project-list-header" aria-hidden="true">
          <span className="project-list-header-avatar" />
          <span className="project-list-header-name">{t("projects.title")}</span>
          <span className="project-list-header-owner">{t("projects.owner")}</span>
          <span className="project-list-header-created">{t("projects.created")}</span>
          <span className="project-list-header-modified">{t("projects.modified")}</span>
          <span className="project-list-header-actions">{t("projects.actions")}</span>
        </div>}
        {view === "list"
          ? displayedProjects.map(({ item: project, removeAt }) => <ProjectListRow
            key={project.id}
            project={project}
            removing={removeAt !== null}
            onRemovalEnd={() => finishExit(project.id)}
            currentUser={user}
            archiveBusy={archiveBusy === project.id}
            menuOpen={projectMenuId === project.id}
            t={t}
            formatCreatedDate={formatProjectCreatedDate}
            formatUpdatedTime={formatProjectUpdatedTime}
            formatExactTime={formatTime}
            onOpenProject={() => { setProjectMenuId(null); openProject(project.id); }}
            onOpenMention={() => void openUnreadMention(project)}
            onToggleMenu={() => setProjectMenuId((current) => current === project.id ? null : project.id)}
            onCloseMenu={() => setProjectMenuId((current) => current === project.id ? null : current)}
            onAssignTags={() => { setTagAssignmentError(""); setTagProject(project); }}
            onRename={() => { setRenameError(""); setRenameProject(project); setRenameValue(project.name); }}
            onDuplicate={() => { setDuplicateError(""); setDuplicateProject(project); setDuplicateValue(`${project.name} (1)`); }}
            favorite={favorites.includes(project.id)} onFavorite={() => toggleFavorite(project.id)}
            onArchive={() => void toggleArchive(project)}
            onTransfer={() => void openTransfer(project)}
            onDelete={() => { setDeleteProject(project); setDeleteError(""); }}
            onChooseIcon={() => setProjectIconTarget(project)}
          />)
          : displayedProjects.map(({ item: project, removeAt }) => <ProjectGridCard
            key={project.id}
            project={project}
            currentUser={user}
            removing={removeAt !== null}
            onRemovalEnd={() => finishExit(project.id)}
            archiveBusy={archiveBusy === project.id}
            menuOpen={projectMenuId === project.id}
            t={t}
            formatUpdatedTime={(value) => formatProjectUpdatedTime(value, { singleUnit: true })}
            formatExactTime={formatTime}
            onOpenProject={() => { setProjectMenuId(null); openProject(project.id); }}
            onOpenMention={() => void openUnreadMention(project)}
            onToggleMenu={() => setProjectMenuId((current) => current === project.id ? null : project.id)}
            onCloseMenu={() => setProjectMenuId((current) => current === project.id ? null : current)}
            onAssignTags={() => { setTagAssignmentError(""); setTagProject(project); }}
            onRename={() => { setRenameError(""); setRenameProject(project); setRenameValue(project.name); }}
            onDuplicate={() => { setDuplicateError(""); setDuplicateProject(project); setDuplicateValue(`${project.name} (1)`); }}
            favorite={favorites.includes(project.id)} onFavorite={() => toggleFavorite(project.id)}
            onArchive={() => void toggleArchive(project)}
            onTransfer={() => void openTransfer(project)}
            onDelete={() => { setDeleteProject(project); setDeleteError(""); }}
          />)}
        {resultsCurrent && displayedProjects.length === 0 && (search || tagFilter
          ? <div className="project-empty project-empty-no-matches">
              <span className="project-empty-icon"><SearchX size={22} strokeWidth={1.5} aria-hidden="true" /></span>
              <div role="status"><h2>{t("projects.noMatches")}</h2><p>{t("projects.noMatchesDescription")}</p></div>
              <button type="button" className="project-empty-action" onClick={(event) => {
                changeSearch(""); changeTagFilter(""); setTagFiltersOpen(false);
                if (event.detail === 0) projectSearchInput.current?.focus();
              }}><X size={14} aria-hidden="true" />{t("projects.clearFilters")}</button>
            </div>
          : activity === "archived" ? <div className="project-empty project-empty-archived">
              <span className="project-empty-icon"><Archive aria-hidden="true" size={25} strokeWidth={1.5} /></span>
              <h2>{t("projects.noArchived")}</h2>
              <p>{t("projects.noArchivedDescription")}</p>
              <button type="button" className="project-empty-action" onClick={() => changeActivity("active")}><ArrowLeft aria-hidden="true" size={14} />{t("projects.backToActive")}</button>
            </div> : ownership === "shared" ? <div className="project-empty"><span className="project-empty-icon"><Users size={28} aria-hidden /></span><h2>{t("projects.noShared")}</h2><p>{t("projects.emptyRestricted")}</p></div>
            : ownership === "owned" && !user.canCreateProjects ? <div className="project-empty">
                <span className="project-empty-icon"><FolderOpen size={28} aria-hidden /></span>
                <h2>{t("projects.noOwned")}</h2>
                <p>{t("projects.emptyOwnedRestricted")}</p>
                <button type="button" className="project-empty-action" onClick={() => changeOwnership("shared")}><Users aria-hidden="true" size={14} />{t("projects.viewShared")}</button>
              </div>
            : <div className="project-empty"><span className="project-empty-icon"><Sparkles size={28} aria-hidden /></span><h2>{t("projects.emptyTitle")}</h2><p>{user.canCreateProjects ? t("projects.emptyDescription") : t("projects.emptyRestricted")}</p></div>)}
      </div>
      {resultsCurrent && pagination.totalPages > 1 && <nav className="project-pagination" aria-label={t("projects.pagination")}><button disabled={pagination.page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))} title={t("projects.previousPage")}><ChevronLeft size={15} />{t("projects.previousPage")}</button><span>{t("projects.pageOf", { page: pagination.page, totalPages: pagination.totalPages, count: pagination.total })}</span><button disabled={pagination.page >= pagination.totalPages} onClick={() => setPage((current) => Math.min(pagination.totalPages, current + 1))} title={t("projects.nextPage")}><ChevronRight size={15} />{t("projects.nextPage")}</button></nav>}
        </section>
      </div>
      <NewProjectDialog open={createOpen} maxUploadSizeMB={site.maxUploadSizeMB} onOpenChange={setCreateOpen} onCreated={openProject} />
      <Modal className={`management-dialog project-import-modal${importing ? " is-importing" : ""}`} open={importOpen} title={t("projects.upload")} description={t("projects.uploadDescription", { size: site.maxUploadSizeMB })} onOpenChange={(open) => { if (!open && importing) return; setImportOpen(open); if (!open) setImportError(""); }} footer={<><button disabled={importing} onClick={() => { setImportOpen(false); setImportError(""); }}>{t("common.cancel")}</button><button className="primary" disabled={!importFile || importing} aria-busy={importing} onClick={() => void importProject()}>{importing && <LoaderCircle className="spin" size={14} aria-hidden />}{importing ? t(importPhase === "processing" ? "projects.processing" : "projects.uploading") : t("projects.import")}</button></>}>
        {importing && <ProjectImportActivity />}
        <div className="form-stack" aria-busy={importing}>
          {importError && <p className="error import-error" role="alert">{importError}</p>}
          <div className={`upload-picker${importFile ? " has-file" : ""}${importing ? " is-disabled" : ""}`} onDragOver={(event) => { event.preventDefault(); if (!importing) event.dataTransfer.dropEffect = "copy"; }} onDrop={(event) => { event.preventDefault(); if (!importing) selectImportFile(event.dataTransfer.files[0] ?? null); }}>
            <input ref={importInput} className="sr-only" type="file" accept=".zip,application/zip" disabled={importing} onChange={(event) => selectImportFile(event.target.files?.[0] ?? null)} />
            <FileArchive size={34} />
            <div className="upload-picker-copy"><strong>{importFile?.name ?? t("projects.chooseZip")}</strong><span>{importFile ? t("projects.selectedFileSize", { size: formatBytes(importFile.size, { maximumUnit: "MB" }) }) : t("projects.dropZip")}</span></div>
            <button type="button" disabled={importing} onClick={() => importInput.current?.click()}><Upload size={15} />{t("projects.browse")}</button>
            {importFile && <button className="upload-clear" type="button" disabled={importing} title={t("projects.clearFile")} aria-label={t("projects.clearFile")} onClick={() => { selectImportFile(null); if (importInput.current) importInput.current.value = ""; }}><X size={14} /></button>}
          </div>
          <label className="form-field">{t("projects.name")}<input disabled={importing} value={importName} onChange={(event) => setImportName(event.target.value)} /></label>
          {importing && <div className="project-import-progress" role="status" aria-live="polite">
            <div className="project-import-progress-label"><span>{t(importPhase === "processing" ? "projects.processing" : "projects.uploading")}</span>{importPhase === "uploading" && importProgress !== null && <small aria-hidden="true">{importProgress}%</small>}</div>
            <progress aria-label={t("projects.uploadProgress")} max={100} value={importPhase === "uploading" ? importProgress ?? undefined : undefined} />
            {importPhase === "processing" && <small className="import-progress-hint">{t("projects.processingHint")}</small>}
          </div>}
        </div>
      </Modal>
      {tagManagerOpen && <LazyModal title={t("tags.manage")} onClose={() => setTagManagerOpen(false)}><TagManagementDialog open onOpenChange={setTagManagerOpen} onTagCreated={addManagedTag} onTagUpdated={updateManagedTag} onTagDeleted={deleteManagedTag} /></LazyModal>}
      {projectIconTarget && <LazyModal title={t("projectIcons.title")} onClose={() => setProjectIconTarget(null)}><ProjectIconPickerDialog project={projectIconTarget} open onOpenChange={(open) => { if (!open) setProjectIconTarget(null); }} onSave={saveProjectIcon} /></LazyModal>}
      <Modal open={Boolean(tagProject)} title={t("tags.assignTitle", { project: tagProject?.name ?? "" })} description={t("tags.assignDescription")} onOpenChange={(open) => { if (!open) { setTagProject(null); setTagAssignmentError(""); } }} footer={<button onClick={() => { setTagProject(null); setTagAssignmentError(""); }}>{t("common.close")}</button>}><div className="tag-assignment-list">{tagAssignmentError && <p className="error dialog-error">{tagAssignmentError}</p>}{tags.map((tag) => <label key={tag.id}><input type="checkbox" checked={Boolean(tagProject?.tags.some((item) => item.id === tag.id))} onChange={() => void toggleProjectTag(tag)} /><TagDot color={tag.color} /><span>{tag.name}</span></label>)}{tags.length === 0 && <p className="muted">{t("tags.empty")}</p>}</div></Modal>
      <Modal open={Boolean(renameProject)} title={t("projects.renameTitle")} onOpenChange={(open) => { if (!open && renaming) return; if (!open) { setRenameProject(null); setRenameError(""); } }} footer={<><button disabled={renaming} onClick={() => { setRenameProject(null); setRenameError(""); }}>{t("common.cancel")}</button><button className="primary" disabled={renaming || !renameValue.trim()} aria-busy={renaming} onClick={() => void rename()}>{renaming && <LoaderCircle className="spin" size={14} />}{renaming ? t("common.loading") : t("projects.rename")}</button></>}><>{renameError && <p className="error dialog-error">{renameError}</p>}<label className="form-field">{t("projects.name")}<input autoFocus value={renameValue} onChange={(event) => { setRenameValue(event.target.value); setRenameError(""); }} onKeyDown={(event) => { if (event.key === "Enter") void rename(); }} /></label></></Modal>
      <Modal open={Boolean(duplicateProject)} title={t("projects.duplicateTitle")} description={t("projects.duplicateDescription", { project: duplicateProject?.name ?? "" })} onOpenChange={(open) => { if (!open && !duplicating) { setDuplicateProject(null); setDuplicateValue(""); setDuplicateError(""); } }} footer={<><button disabled={duplicating} onClick={() => { setDuplicateProject(null); setDuplicateValue(""); setDuplicateError(""); }}>{t("common.cancel")}</button><button className="primary" disabled={duplicating || !duplicateValue.trim()} onClick={() => void duplicate()}>{duplicating ? t("projects.duplicating") : t("projects.duplicate")}</button></>}><>{duplicateError && <p className="error dialog-error">{duplicateError}</p>}<label className="form-field">{t("projects.name")}<input autoFocus value={duplicateValue} onChange={(event) => { setDuplicateValue(event.target.value); setDuplicateError(""); }} onKeyDown={(event) => { if (event.key === "Enter") void duplicate(); }} /></label></></Modal>
      <Modal open={Boolean(transferProject)} title={t("projects.transferOwnership")} description={t("projects.transferDescription", { project: transferProject?.name ?? "" })} onOpenChange={(open) => { if (!open && !transferBusy) { setTransferProject(null); setTransferUserId(""); setTransferError(""); } }} footer={<><button disabled={transferBusy} onClick={() => { setTransferProject(null); setTransferUserId(""); setTransferError(""); }}>{t("common.cancel")}</button><button className="primary" disabled={transferBusy || !transferUserId} onClick={() => void transferOwnership()}>{transferBusy ? <LoaderCircle className="spin" size={14} /> : <ArrowRightLeft size={14} />}{t("projects.transfer")}</button></>}><div className="form-stack">{transferError && <p className="error dialog-error">{transferError}</p>}<label className="form-field">{t("projects.newOwner")}<select disabled={transferBusy || transferUsers.length === 0} value={transferUserId} onChange={(event) => setTransferUserId(event.target.value)}><option value="">{transferBusy ? t("common.loading") : transferUsers.length > 0 ? t("projects.chooseNewOwner") : t("projects.noTransferUsers")}</option>{transferUsers.map((candidate) => <option value={candidate.id} key={candidate.id}>{candidate.displayName ?? candidate.username} (@{candidate.username})</option>)}</select></label><p className="warning"><AlertTriangle size={15} />{t("projects.transferWarning")}</p></div></Modal>
      <ConfirmDialog className="management-dialog" open={Boolean(deleteProject)} title={t("projects.deleteTitle")} description={<Trans i18nKey="projects.deleteDescription" values={{ project: deleteProject?.name ?? "" }} components={{ project: <strong /> }} />} confirmLabel={deleting ? t("common.loading") : t("common.delete")} danger busy={deleting} error={deleteError} onCancel={() => { if (!deleting) { setDeleteProject(null); setDeleteError(""); } }} onConfirm={() => void removeProject()} />
    </main>}{metricsOpen && <LazyModal title={t("metrics.title")} onClose={() => setMetricsOpen(false)}><SystemMetricsDialog open onOpenChange={setMetricsOpen} /></LazyModal>}
    {githubAccountOpen && <LazyModal title={t("account.githubTitle")} onClose={() => setGitHubAccountOpen(false)}>
      <GitHubAccountDialog open onOpenChange={setGitHubAccountOpen}
        onTokenConfiguredChange={(githubTokenConfigured) => onUser({ ...user, githubTokenConfigured })} />
    </LazyModal>}
    <SiteFooter />
  </div>;
}

function TagDot({ color }: { color: TagColor }) {
  return <span className={`tag-dot tag-${color}`} />;
}
