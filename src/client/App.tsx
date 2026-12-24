import { lazy, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "./api";
import type { DashboardData, SiteConfig, User } from "./types";
import {
  dashboardSectionFromHistory, integrationPath, integrationTabFromPath, isProjectHistoryState, mentionIdFromReturn, mentionIdFromSearch, projectIdFromPath,
  projectIdFromReturn, projectLoginPath, projectPath, sharedLinkIdFromPath, type DashboardSection, type IntegrationTab, type TexLiteHistoryState
} from "./routes";
import { loadPdfPreview, loadProjectWorkspace, preloadWorkspace, type WorkspacePreload } from "./workspacePreload";
import { ChangePassword, Login } from "./pages/AuthPages";
import { LazyPage } from "./LazyLoadBoundary";
import { appPath } from "./basePath";

const loadDashboard = () => import("./pages/Dashboard");
const Dashboard = lazy(() => loadDashboard().then((module) => ({ default: module.Dashboard })));
const ProjectWorkspace = lazy(() => loadProjectWorkspace().then((module) => ({ default: module.ProjectWorkspace })));
const SharedProjectPage = lazy(() => import("./pages/SharedProjectPage").then((module) => ({ default: module.SharedProjectPage })));
const loadIntegrations = () => import("./pages/Integrations");
const Integrations = lazy(() => loadIntegrations().then((module) => ({ default: module.Integrations })));

function preloadRoute(loader: () => Promise<unknown>): void {
  void loader().catch(() => undefined);
}

export function App() {
  const [sharedId, setSharedId] = useState(() => typeof window === "undefined" ? null : sharedLinkIdFromPath(window.location.pathname));
  useEffect(() => {
    const update = () => setSharedId(sharedLinkIdFromPath(window.location.pathname));
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  // No /api/me request, authenticated workspace or Yjs connection on this route.
  return sharedId ? <LazyPage><SharedProjectPage key={sharedId} linkId={sharedId} /></LazyPage> : <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const { t } = useTranslation();
  const [site, setSite] = useState<SiteConfig | null>(null);
  const [user, setUser] = useState<User | null | undefined>();
  const userRef = useRef<User | null | undefined>(user);
  userRef.current = user;
  const [projectId, setProjectId] = useState<string | null>(() => typeof window === "undefined" ? null : projectIdFromPath(window.location.pathname));
  const [integrationTab, setIntegrationTab] = useState<IntegrationTab | null>(() =>
    typeof window === "undefined" ? null : integrationTabFromPath(window.location.pathname));
  const [projectMentionId, setProjectMentionId] = useState<string | null>(() => typeof window === "undefined" ? null : mentionIdFromSearch(window.location.search));
  // Do not start project or PDF runtime work before /api/me confirms that the
  // current browser session may access the requested project.
  const [workspacePreload, setWorkspacePreload] = useState<WorkspacePreload | null>(null);
  const [dashboardCache, setDashboardCache] = useState<(DashboardData & { userId: string }) | null>(null);
  const routeCurrentProjectToLogin = () => {
    const returnProjectId = projectIdFromPath(window.location.pathname);
    if (!returnProjectId) return;
    const state: TexLiteHistoryState = { texliteRoute: "dashboard" };
    window.history.replaceState(state, "", projectLoginPath(returnProjectId, mentionIdFromSearch(window.location.search)));
    setProjectId(null);
    setProjectMentionId(null);
    setWorkspacePreload(null);
  };
  const completeAuthentication = (authenticatedUser: User) => {
    const canOpenWorkspace = !authenticatedUser.mustChangePassword;
    const returnProjectId = projectIdFromReturn(window.location.search);
    const returnMentionId = mentionIdFromReturn(window.location.search);
    let targetProjectId: string | null = null;
    if (returnProjectId) {
      const state: TexLiteHistoryState = { texliteRoute: "project", projectId: returnProjectId, fromDashboard: false };
      window.history.replaceState(state, "", projectPath(returnProjectId, returnMentionId));
      setProjectId(returnProjectId);
      setIntegrationTab(null);
      setProjectMentionId(returnMentionId);
      targetProjectId = returnProjectId;
    } else if (!integrationTabFromPath(window.location.pathname) && new URLSearchParams(window.location.search).has("return")) {
      const state: TexLiteHistoryState = { texliteRoute: "dashboard" };
      window.history.replaceState(state, "", appPath("/"));
      setProjectId(null);
      setProjectMentionId(null);
    } else if (projectIdFromPath(window.location.pathname)) {
      // Authenticated deep links mount the workspace immediately below.
      targetProjectId = projectIdFromPath(window.location.pathname);
    }
    if (canOpenWorkspace && targetProjectId) {
      preloadRoute(loadProjectWorkspace);
      setWorkspacePreload(preloadWorkspace(targetProjectId));
    } else if (canOpenWorkspace) {
      preloadRoute(integrationTabFromPath(window.location.pathname) ? loadIntegrations : loadDashboard);
    } else {
      setWorkspacePreload(null);
    }
    setUser(authenticatedUser);
  };

  useEffect(() => {
    const initialProjectId = projectIdFromPath(window.location.pathname);
    const initialMentionId = mentionIdFromSearch(window.location.search);
    if (initialProjectId && `${window.location.pathname}${window.location.search}` !== projectPath(initialProjectId, initialMentionId)) {
      const state: TexLiteHistoryState = { texliteRoute: "project", projectId: initialProjectId, fromDashboard: false };
      window.history.replaceState(state, "", projectPath(initialProjectId, initialMentionId));
    }
    const handlePopState = () => {
      const nextProjectId = projectIdFromPath(window.location.pathname);
      setProjectId(nextProjectId);
      setIntegrationTab(integrationTabFromPath(window.location.pathname));
      setProjectMentionId(nextProjectId ? mentionIdFromSearch(window.location.search) : null);
      const currentUser = userRef.current;
      if (nextProjectId && currentUser && !currentUser.mustChangePassword) {
        preloadRoute(loadProjectWorkspace);
        setWorkspacePreload(preloadWorkspace(nextProjectId));
      } else {
        setWorkspacePreload(null);
      }
    };
    const handleSessionExpired = () => {
      setDashboardCache(null);
      setUser(null);
      routeCurrentProjectToLogin();
    };
    window.addEventListener("popstate", handlePopState);
    window.addEventListener("texlite:session-expired", handleSessionExpired);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("texlite:session-expired", handleSessionExpired);
    };
  }, []);

  const openProject = (id: string, mentionId?: string) => {
    const nextPath = projectPath(id, mentionId);
    if (`${window.location.pathname}${window.location.search}` !== nextPath) {
      const state: TexLiteHistoryState = { texliteRoute: "project", projectId: id, fromDashboard: true };
      window.history.pushState(state, "", nextPath);
    }
    preloadRoute(loadProjectWorkspace);
    setWorkspacePreload(preloadWorkspace(id));
    setProjectId(id);
    setIntegrationTab(null);
    setProjectMentionId(mentionId ?? null);
  };
  const leaveProject = () => {
    const state = window.history.state;
    if (isProjectHistoryState(state) && state.fromDashboard) {
      window.history.back();
      return;
    }
    const dashboardState: TexLiteHistoryState = { texliteRoute: "dashboard" };
    window.history.replaceState(dashboardState, "", appPath("/"));
    setProjectId(null);
    setIntegrationTab(null);
    setProjectMentionId(null);
    setWorkspacePreload(null);
  };
  const openIntegrations = (tab: IntegrationTab) => {
    if (integrationTab === tab) return;
    const previous = window.history.state as TexLiteHistoryState | null;
    const state: TexLiteHistoryState = {
      texliteRoute: "integrations", fromDashboard: integrationTab ? previous?.texliteRoute === "integrations" && previous.fromDashboard : true
    };
    if (integrationTab) window.history.replaceState(state, "", integrationPath(tab));
    else {
      window.history.pushState(state, "", integrationPath(tab));
      window.scrollTo(0, 0);
    }
    setIntegrationTab(tab);
  };
  const leaveIntegrations = () => {
    const state = window.history.state as TexLiteHistoryState | null;
    if (state?.texliteRoute === "integrations" && state.fromDashboard === true) window.history.back();
    else leaveProject();
  };
  const openDashboardSection = (section: DashboardSection) => {
    const state: TexLiteHistoryState = { texliteRoute: "dashboard", section };
    window.history.pushState(state, "", appPath("/"));
    setIntegrationTab(null);
    window.scrollTo(0, 0);
  };
  const updateDashboardSection = (section?: DashboardSection) => {
    const state: TexLiteHistoryState = { texliteRoute: "dashboard", section };
    window.history.replaceState(state, "", appPath("/"));
  };
  const updateUser = (next: User | null) => {
    if (!next || next.id !== user?.id) setDashboardCache(null);
    setUser(next);
    if (!next) leaveProject();
  };
  const updateProjectCounts = (showProjectCounts: boolean) => {
    setUser(current => current && current.id === user?.id ? { ...current, showProjectCounts } : current);
  };

  useEffect(() => {
    void api<SiteConfig>("/api/config").then((config) => {
      setSite(config);
      document.title = config.siteName;
    });
    void api<{ user: User }>("/api/me", { suppressSessionExpired: true }).then(({ user }) => completeAuthentication(user)).catch(() => {
      routeCurrentProjectToLogin();
      setUser(null);
    });
  }, []);

  useEffect(() => {
    // PDF preview is a core authenticated feature. Warm only the PDF.js
    // module and worker while the dashboard is idle; no project PDF is
    // fetched until the user actually opens a project.
    if (!user || user.mustChangePassword || projectId || integrationTab) return;
    let cancelled = false;
    let timer: number | null = null;
    let idleHandle: number | null = null;
    const warm = () => {
      if (cancelled) return;
      void loadPdfPreview()
        .then((module) => module.preloadPdfRuntime())
        .catch(() => undefined);
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleWindow.requestIdleCallback) idleHandle = idleWindow.requestIdleCallback(warm, { timeout: 1_200 });
    else timer = window.setTimeout(warm, 400);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      if (idleHandle !== null) idleWindow.cancelIdleCallback?.(idleHandle);
    };
  }, [user?.id, user?.mustChangePassword, projectId, integrationTab]);

  if (user === undefined || !site) return <div className="center-card">{t("common.loading")}</div>;
  if (!user) return <Login site={site} onLogin={completeAuthentication} />;
  if (user.mustChangePassword) return <ChangePassword site={site} user={user} onChanged={(updated) => setUser(updated)} />;
  if (integrationTab) return <LazyPage key={`integrations:${user.id}`} onClose={leaveIntegrations}>
    <Integrations site={site} user={user} tab={integrationTab} onTabChange={openIntegrations} onBack={leaveIntegrations}
      onDashboardSection={openDashboardSection} onUser={updateUser} onProjectCountsChange={updateProjectCounts} />
  </LazyPage>;
  if (projectId) {
    return <LazyPage key={`project:${projectId}`} onClose={leaveProject}><ProjectWorkspace key={projectId} site={site} user={user} projectId={projectId}
      preload={workspacePreload?.projectId === projectId ? workspacePreload : null} mentionId={projectMentionId}
      onMentionTargeted={() => {
        const currentState = window.history.state;
        const state: TexLiteHistoryState = isProjectHistoryState(currentState)
          ? { ...currentState, projectId }
          : { texliteRoute: "project", projectId, fromDashboard: false };
        window.history.replaceState(state, "", projectPath(projectId));
        setProjectMentionId(null);
      }}
      onMentionsRead={(count, all) => setDashboardCache((current) => current && current.userId === user.id ? {
        ...current,
        projects: current.projects.map((project) => project.id === projectId
          ? { ...project, unreadMentionCount: all ? 0 : Math.max(0, (project.unreadMentionCount ?? 0) - count) }
          : project)
      } : current)}
      onBack={leaveProject} /></LazyPage>;
  }
  const cachedDashboard = dashboardCache?.userId === user.id ? dashboardCache : null;
  return <LazyPage key="dashboard"><Dashboard site={site} user={user}
    initialData={cachedDashboard} initialSection={dashboardSectionFromHistory(window.history.state)} onSectionChange={updateDashboardSection}
    onDataChange={(data) => setDashboardCache({ userId: user.id, ...data })}
    onUser={updateUser} onProjectCountsChange={updateProjectCounts}
    onOpenProject={openProject} onOpenIntegrations={() => openIntegrations("github")} /></LazyPage>;
}
