import { appPath, currentBasePath, stripAppBasePath } from "./basePath";

const projectRoutePattern = /^\/projects?\/([^/]+)\/?$/;

export const integrationTabs = ["github", "notifications", "mcp"] as const;
export type IntegrationTab = typeof integrationTabs[number];
export type DashboardSection = "agents" | "users" | "citations";

export function integrationPath(tab: IntegrationTab, basePath = currentBasePath()): string {
  return appPath(`/integrations/${tab}`, basePath);
}

export function integrationTabFromPath(pathname: string, basePath = currentBasePath()): IntegrationTab | null {
  const path = stripAppBasePath(pathname, basePath);
  if (path === "/integrations" || path === "/integrations/") return "github";
  const tab = path ? /^\/integrations\/([^/]+)\/?$/.exec(path)?.[1] : undefined;
  return integrationTabs.find(value => value === tab) ?? null;
}

/** The independent public reader route never identifies a logged-in project. */
export function sharedLinkIdFromPath(pathname: string, basePath = currentBasePath()): string | null {
  const path = stripAppBasePath(pathname, basePath);
  return path ? /^\/share\/([a-f0-9-]{36})\/?$/i.exec(path)?.[1] ?? null : null;
}

/** Return the canonical browser URL for a project. */
export function projectPath(projectId: string, mentionId?: string | null, basePath = currentBasePath()): string {
  const path = appPath(`/project/${encodeURIComponent(projectId)}`, basePath);
  return mentionId ? `${path}?${new URLSearchParams({ mention: mentionId }).toString()}` : path;
}

/** Read one optional personal mention target from a project route. */
export function mentionIdFromSearch(search: string): string | null {
  const mentionId = new URLSearchParams(search).get("mention");
  return mentionId && mentionId.length <= 128 ? mentionId : null;
}

/** Read a project id from either the canonical route or its plural alias. */
export function projectIdFromPath(pathname: string, basePath = currentBasePath()): string | null {
  const relativePath = stripAppBasePath(pathname, basePath);
  const match = relativePath ? projectRoutePattern.exec(relativePath) : null;
  if (!match) return null;
  try {
    const projectId = decodeURIComponent(match[1]);
    return projectId && !projectId.includes("/") ? projectId : null;
  } catch {
    return null;
  }
}

/** Build the login URL that remembers one validated project destination. */
export function projectLoginPath(projectId: string, mentionId?: string | null, basePath = currentBasePath()): string {
  const query = new URLSearchParams({ return: projectPath(projectId, mentionId, basePath) });
  return appPath("/", basePath) + "?" + query.toString();
}

/** Accept only an internal project route from the login return parameter. */
function projectReturnUrl(search: string): URL | null {
  const value = new URLSearchParams(search).get("return");
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  try {
    return new URL(value, "https://texlite.invalid");
  } catch {
    return null;
  }
}

export function projectIdFromReturn(search: string, basePath = currentBasePath()): string | null {
  const url = projectReturnUrl(search);
  return url ? projectIdFromPath(url.pathname, basePath) : null;
}

export function mentionIdFromReturn(search: string, basePath = currentBasePath()): string | null {
  const url = projectReturnUrl(search);
  return url && projectIdFromPath(url.pathname, basePath) ? mentionIdFromSearch(url.search) : null;
}

export type TexLiteHistoryState =
  | { texliteRoute: "dashboard"; section?: DashboardSection }
  | { texliteRoute: "integrations"; fromDashboard: boolean }
  | { texliteRoute: "project"; projectId: string; fromDashboard: boolean };

export function dashboardSectionFromHistory(value: unknown): DashboardSection | undefined {
  if (!value || typeof value !== "object") return;
  const state = value as { texliteRoute?: unknown; section?: unknown };
  if (state.texliteRoute === "dashboard" && (state.section === "agents" || state.section === "citations" || state.section === "users")) {
    return state.section;
  }
}

export function isProjectHistoryState(value: unknown): value is Extract<TexLiteHistoryState, { texliteRoute: "project" }> {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<Extract<TexLiteHistoryState, { texliteRoute: "project" }>>;
  return state.texliteRoute === "project" && typeof state.projectId === "string" && typeof state.fromDashboard === "boolean";
}
