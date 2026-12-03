import type { CSSProperties } from "react";
import type { LucideIcon } from "lucide-react";
import { appPath } from "./basePath";
import {
  Archive,
  Atom,
  BarChart3,
  BookOpen,
  Bookmark,
  Bot,
  BrainCircuit,
  CalendarDays,
  ChartScatter,
  CircuitBoard,
  Cloud,
  Code2,
  Cpu,
  Database,
  Dna,
  Earth,
  FilePenLine,
  FileSpreadsheet,
  FileText,
  FlaskConical,
  Folder,
  FolderKanban,
  GitBranch,
  GraduationCap,
  Image,
  Languages,
  Library,
  Lightbulb,
  LineChart,
  ListTree,
  Map,
  Microscope,
  Network,
  Newspaper,
  NotebookPen,
  PieChart,
  Presentation,
  Quote,
  Rocket,
  Server,
  ShieldCheck,
  Sigma,
  Sparkles,
  Target,
  Telescope,
  Terminal,
  University,
  UsersRound,
  Workflow
} from "lucide-react";
import { defaultProjectIconColor, isProjectIconColor, isProjectIconName, normalizeLucideIconName, projectIconNames, projectIconSwatches, type PresetProjectIconColor, type ProjectIconColor, type ProjectIconName } from "../shared/projectIcons.js";

const icons: Record<ProjectIconName, LucideIcon> = {
  "file-text": FileText,
  "book-open": BookOpen,
  "notebook-pen": NotebookPen,
  library: Library,
  "graduation-cap": GraduationCap,
  presentation: Presentation,
  image: Image,
  "folder-kanban": FolderKanban,
  microscope: Microscope,
  "flask-conical": FlaskConical,
  atom: Atom,
  dna: Dna,
  telescope: Telescope,
  earth: Earth,
  map: Map,
  languages: Languages,
  university: University,
  "code-2": Code2,
  database: Database,
  server: Server,
  network: Network,
  "circuit-board": CircuitBoard,
  "brain-circuit": BrainCircuit,
  bot: Bot,
  "shield-check": ShieldCheck,
  workflow: Workflow,
  sigma: Sigma,
  "line-chart": LineChart,
  "bar-chart-3": BarChart3,
  "pie-chart": PieChart,
  "chart-scatter": ChartScatter,
  "file-spreadsheet": FileSpreadsheet,
  lightbulb: Lightbulb,
  rocket: Rocket,
  target: Target,
  sparkles: Sparkles,
  "file-pen-line": FilePenLine,
  folder: Folder,
  archive: Archive,
  bookmark: Bookmark,
  newspaper: Newspaper,
  quote: Quote,
  "list-tree": ListTree,
  "git-branch": GitBranch,
  terminal: Terminal,
  cpu: Cpu,
  cloud: Cloud,
  "users-round": UsersRound,
  "calendar-days": CalendarDays
};

export const projectIconEntries = projectIconNames.map((name) => ({ name }));

export function projectInitial(projectName: string): string {
  const initial = Array.from(projectName.trim())[0];
  return initial ? initial.toLocaleUpperCase() : "?";
}

export function ProjectIconGlyph({ icon, fallback, size = 18 }: {
  icon?: string | null;
  fallback: string;
  size?: number;
}) {
  const Icon = isProjectIconName(icon) ? icons[icon] : null;
  if (Icon) return <Icon aria-hidden="true" size={size} strokeWidth={1.9} />;
  const advancedName = normalizeLucideIconName(icon);
  if (advancedName) {
    const iconUrl = appPath(`/api/project-icons/${encodeURIComponent(advancedName)}`);
    const mask = `url(${iconUrl})`;
    const style: CSSProperties = { maskImage: mask, WebkitMaskImage: mask };
    return <span aria-hidden="true" className="project-icon-external-glyph" style={style} />;
  }
  return <span aria-hidden="true">{fallback}</span>;
}

export function projectIconHex(color: ProjectIconColor): string {
  return color.startsWith("#") ? color : projectIconSwatches[color as PresetProjectIconColor];
}

export function projectIconTone(value: ProjectIconColor | undefined): CSSProperties {
  const hex = projectIconHex(isProjectIconColor(value) ? value : defaultProjectIconColor);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  // Pick whichever of black and white has higher contrast with this color.
  const foreground = .2126 * r + .7152 * g + .0722 * b > Math.sqrt(.0525) - .05 ? "#000" : "#fff";
  return { "--project-icon-bg": hex, "--project-icon-fg": foreground } as CSSProperties;
}

export function ProjectIconAvatar({
  icon,
  color,
  projectName,
  editable = false,
  onEdit,
  editLabel,
  title,
  className = ""
}: {
  icon?: string | null;
  color?: ProjectIconColor;
  projectName: string;
  editable?: boolean;
  onEdit?: () => void;
  editLabel?: string;
  title?: string;
  className?: string;
}) {
  const content = <ProjectIconGlyph icon={icon} fallback={projectInitial(projectName)} />;
  const classes = `project-icon-avatar${editable ? " editable" : ""}${className ? ` ${className}` : ""}`;
  const style = projectIconTone(color);
  if (editable && onEdit) {
    return <button type="button" className={classes} style={style} title={editLabel} aria-label={editLabel} onClick={onEdit}>{content}</button>;
  }
  return <span className={classes} style={style} title={title} aria-hidden="true">{content}</span>;
}
