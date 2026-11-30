import { useLayoutEffect, useMemo, useRef } from "react";
import type { TFunction } from "i18next";
import type { ProjectCollaboration } from "../collaboration";
import { errorMessage } from "../errors";
import type { CitationLibraryEntry } from "../types";

let citationLibraryModule: Promise<typeof import("../citationLibrary")> | null = null;

function loadCitationLibrary() {
  if (!citationLibraryModule) {
    citationLibraryModule = import("../citationLibrary").catch((error) => {
      citationLibraryModule = null;
      throw error;
    });
  }
  return citationLibraryModule;
}

export function useWorkspaceCitationImport({ activeFile, loadedFile, drawioPath, showEditor, canWrite, collaboration, maxBytes, getOffset, setNotice, setError, t }: {
  activeFile: string;
  loadedFile: string;
  drawioPath: string | null;
  showEditor: boolean;
  canWrite: boolean;
  collaboration: Pick<ProjectCollaboration, "getText" | "applyTextEdits">;
  maxBytes: number;
  getOffset: () => number;
  setNotice: (message: string) => void;
  setError: (message: string) => void;
  t: TFunction;
}) {
  const available = showEditor && !drawioPath && /\.bib$/i.test(activeFile);
  const editablePath = available && canWrite && loadedFile === activeFile ? activeFile : null;
  // Give each committed editable target a distinct identity. A pending import
  // does not become valid again if the user leaves a file and returns later.
  const target = useMemo(() => editablePath ? { path: editablePath, collaboration } : null, [editablePath, collaboration]);
  const current = useRef<typeof target>(null);
  useLayoutEffect(() => {
    current.current = target;
    return () => { current.current = null; };
  }, [target]);

  const insert = async (entry: CitationLibraryEntry): Promise<boolean> => {
    if (!target || current.current !== target) {
      setNotice(t("citationLibrary.importRequiresWrite"));
      return false;
    }
    let library: Awaited<ReturnType<typeof loadCitationLibrary>>;
    try {
      library = await loadCitationLibrary();
    } catch (error) {
      if (current.current === target) setError(errorMessage(error));
      return false;
    }
    if (current.current !== target) return false;
    const { path, collaboration } = target;
    const source = collaboration.getText(path).toString();
    const parsed = library.parseBibEntriesResult(source, maxBytes);
    if (parsed.status === "too-large") {
      setNotice(t("citationLibrary.fileTooLarge", { size: library.citationBibtexLimitLabel(maxBytes) }));
      return false;
    }
    if (parsed.status === "invalid") {
      setNotice(t("citationLibrary.fileInvalid"));
      return false;
    }
    if (parsed.entries.some((item) => item.citationKey.toLowerCase() === entry.citationKey.toLowerCase())) {
      setNotice(t("citationErrors.alreadyInFile", { key: entry.citationKey }));
      return false;
    }
    const offset = Math.max(0, Math.min(source.length, getOffset()));
    const before = source.slice(0, offset), after = source.slice(offset);
    const prefix = !before ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const suffix = !after ? "" : after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
    collaboration.applyTextEdits(path, [{ from: offset, to: offset, replacement: `${prefix}${entry.bibtex.trim()}${suffix}` }]);
    setNotice(t("citationLibrary.imported", { key: entry.citationKey }));
    return true;
  };
  return { available, insert };
}
