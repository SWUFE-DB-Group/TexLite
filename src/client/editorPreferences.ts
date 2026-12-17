import { scopedStorageKey } from "./basePath";
import { readStorage, readStorageJson, writeStorageJson } from "./browserStorage";
import { DEFAULT_TEX_FMT_CONFIG } from "../shared/texFmt";

export type EditorFont = "jetbrains" | "source-code" | "ibm-plex" | "fira-code" | "iosevka";
export type SpellCheckProvider = "browser" | "harper";
export type SpellCheckPreference = SpellCheckProvider | "auto";

export interface EditorPreferences {
  font: EditorFont;
  fontSize: number;
  lineHeight: number;
  lineWrapping: boolean;
  /** Show ordinary workspace control hover hints. */
  showTooltips: boolean;
  spellCheck: boolean;
  spellCheckProvider: SpellCheckPreference;
  mathPreviewOnHover: boolean;
  citationHover: boolean;
  showPdfOutline: boolean;
  dimPdfPaper: boolean;
  vimMode: boolean;
  formatOnCompile: boolean;
  joinParagraphLines: boolean;
  openFilesInTabs: boolean;
}

export const defaultTexFmtConfig = DEFAULT_TEX_FMT_CONFIG;

export const editorFonts: Array<{ id: EditorFont; labelKey: string; stack: string }> = [
  { id: "jetbrains", labelKey: "projectSettings.fontJetBrains", stack: '"JetBrains Mono", ui-monospace, monospace' },
  { id: "source-code", labelKey: "projectSettings.fontSourceCode", stack: '"Source Code Pro", ui-monospace, monospace' },
  { id: "ibm-plex", labelKey: "projectSettings.fontIbmPlex", stack: '"IBM Plex Mono", ui-monospace, monospace' },
  { id: "fira-code", labelKey: "projectSettings.fontFiraCode", stack: '"Fira Code", ui-monospace, monospace' },
  { id: "iosevka", labelKey: "projectSettings.fontIosevka", stack: '"Iosevka", ui-monospace, monospace' }
];

export const defaultEditorPreferences: EditorPreferences = {
  font: "jetbrains",
  fontSize: 14,
  lineHeight: 1.65,
  lineWrapping: true,
  showTooltips: false,
  spellCheck: true,
  spellCheckProvider: "auto",
  mathPreviewOnHover: false,
  citationHover: true,
  showPdfOutline: true,
  dimPdfPaper: true,
  vimMode: false,
  formatOnCompile: false,
  joinParagraphLines: true,
  openFilesInTabs: false
};

const storageKeyPrefix = "texlite-editor-preferences";

function storageKey(userId: string, projectId: string): string {
  return scopedStorageKey(`${storageKeyPrefix}:${encodeURIComponent(userId)}:${encodeURIComponent(projectId)}`);
}

export function editorFontStack(font: EditorFont): string {
  return editorFonts.find((option) => option.id === font)?.stack ?? editorFonts[0].stack;
}

export function preferredSpellCheckProvider(preference: SpellCheckPreference, harperAvailable: boolean): SpellCheckProvider {
  return preference === "auto" ? (harperAvailable ? "harper" : "browser") : preference;
}

function legacyDimPdfPaper(): boolean {
  const value = readStorage(scopedStorageKey("texlite-dim-paper"));
  return value === "0" || value === "1" ? value === "1" : defaultEditorPreferences.dimPdfPaper;
}

export function loadEditorPreferences(userId: string, projectId: string): EditorPreferences {
  const value = readStorageJson(storageKey(userId, projectId));
  const stored = (value && typeof value === "object" ? value : {}) as Partial<EditorPreferences>;
  return {
      font: editorFonts.some((option) => option.id === stored.font) ? stored.font! : defaultEditorPreferences.font,
      fontSize: [12, 13, 14, 15, 16, 18, 20].includes(Number(stored.fontSize)) ? Number(stored.fontSize) : defaultEditorPreferences.fontSize,
      lineHeight: [1.45, 1.65, 1.85].includes(Number(stored.lineHeight)) ? Number(stored.lineHeight) : defaultEditorPreferences.lineHeight,
      lineWrapping: typeof stored.lineWrapping === "boolean" ? stored.lineWrapping : defaultEditorPreferences.lineWrapping,
      showTooltips: typeof stored.showTooltips === "boolean" ? stored.showTooltips : defaultEditorPreferences.showTooltips,
      spellCheck: typeof stored.spellCheck === "boolean" ? stored.spellCheck : defaultEditorPreferences.spellCheck,
      spellCheckProvider: stored.spellCheckProvider === "harper" || stored.spellCheckProvider === "browser"
        ? stored.spellCheckProvider : defaultEditorPreferences.spellCheckProvider,
      mathPreviewOnHover: typeof stored.mathPreviewOnHover === "boolean" ? stored.mathPreviewOnHover : defaultEditorPreferences.mathPreviewOnHover,
      citationHover: typeof stored.citationHover === "boolean" ? stored.citationHover : defaultEditorPreferences.citationHover,
      showPdfOutline: typeof stored.showPdfOutline === "boolean" ? stored.showPdfOutline : defaultEditorPreferences.showPdfOutline,
      dimPdfPaper: typeof stored.dimPdfPaper === "boolean" ? stored.dimPdfPaper : legacyDimPdfPaper(),
      vimMode: typeof stored.vimMode === "boolean" ? stored.vimMode : defaultEditorPreferences.vimMode,
      joinParagraphLines: typeof stored.joinParagraphLines === "boolean" ? stored.joinParagraphLines : defaultEditorPreferences.joinParagraphLines,
      formatOnCompile: typeof stored.formatOnCompile === "boolean" ? stored.formatOnCompile : defaultEditorPreferences.formatOnCompile,
      openFilesInTabs: typeof stored.openFilesInTabs === "boolean" ? stored.openFilesInTabs : defaultEditorPreferences.openFilesInTabs
  };
}

/** Keeps the in-memory preference usable even when the browser refuses to store it. */
export function saveEditorPreferences(userId: string, projectId: string, preferences: EditorPreferences): void {
  writeStorageJson(storageKey(userId, projectId), preferences);
}
