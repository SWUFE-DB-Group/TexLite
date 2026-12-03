/**
 * A curated project-icon vocabulary shared by the browser and server.
 *
 * The browser renders these with the Lucide icons already used throughout the
 * application. They are the fast, searchable defaults; the server separately
 * validates advanced choices against the installed Lucide catalogue.
 */
export const projectIconNames = [
  "file-text",
  "book-open",
  "notebook-pen",
  "library",
  "graduation-cap",
  "presentation",
  "image",
  "folder-kanban",
  "microscope",
  "flask-conical",
  "atom",
  "dna",
  "telescope",
  "earth",
  "map",
  "languages",
  "university",
  "code-2",
  "database",
  "server",
  "network",
  "circuit-board",
  "brain-circuit",
  "bot",
  "shield-check",
  "workflow",
  "sigma",
  "line-chart",
  "bar-chart-3",
  "pie-chart",
  "chart-scatter",
  "file-spreadsheet",
  "lightbulb",
  "rocket",
  "target",
  "sparkles",
  "file-pen-line",
  "folder",
  "archive",
  "bookmark",
  "newspaper",
  "quote",
  "list-tree",
  "git-branch",
  "terminal",
  "cpu",
  "cloud",
  "users-round",
  "calendar-days"
] as const;

export type ProjectIconName = typeof projectIconNames[number];

export const projectIconColors = ["green", "teal", "blue", "indigo", "purple", "rose", "amber", "slate"] as const;
export type PresetProjectIconColor = typeof projectIconColors[number];
export type ProjectIconColor = PresetProjectIconColor | `#${string}`;
export const defaultProjectIconColor = "green";
export const projectIconSwatches = {
  green: "#263a33", teal: "#17645e", blue: "#315b8a", indigo: "#484c8a",
  purple: "#614577", rose: "#85445b", amber: "#845023", slate: "#4b596a"
} as const satisfies Record<PresetProjectIconColor, string>;
export interface ProjectIconUpdate { icon?: string | null; iconColor?: ProjectIconColor }

export function isProjectIconColor(value: unknown): value is ProjectIconColor {
  return typeof value === "string" && ((projectIconColors as readonly string[]).includes(value) || /^#[0-9a-f]{6}$/i.test(value));
}

const projectIconNameSet = new Set<string>(projectIconNames);

export function isProjectIconName(value: unknown): value is ProjectIconName {
  return typeof value === "string" && projectIconNameSet.has(value);
}

/**
 * Normalize a plain Lucide icon slug (`file-text`). Namespaced values and
 * React component names are not accepted.
 * Availability is intentionally checked by the server-only Lucide module.
 */
export function normalizeLucideIconName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.trim();
  if (!compact || compact.length > 96) return null;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(compact) ? compact : null;
}
