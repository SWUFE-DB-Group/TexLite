export type ProjectOwnershipScope = "all" | "owned" | "shared";
export type ProjectActivityScope = "all" | "active" | "archived";

export const DEFAULT_PROJECT_PAGE_SIZE = 32;
export const PROJECT_ORDER_LIMIT = 100;

/** Bounded browser-supplied preferences, used only to rank accessible projects. */
export function projectOrderIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.slice(0, PROJECT_ORDER_LIMIT).filter((id): id is string =>
    typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
}

/** Display-only metadata from a bounded main-document read; never TeX expansion. */
export interface ProjectSourcePreview {
  title: string;
  abstract: string;
}

/** Counts per ownership scope, before ownership filtering or pagination. */
export type ProjectCatalogCounts = Record<ProjectOwnershipScope, number>;
