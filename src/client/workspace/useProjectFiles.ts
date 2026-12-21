import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError, localizedResponseError, normalizeNetworkError, responseErrorCode, isAbortError } from "../api";
import { errorMessage } from "../errors";
import type { FileEntry, Project, SiteConfig } from "../types";
import { appPath } from "../basePath";
import { isEditableTextFile, isTextContent, resourceFileKind } from "../../shared/fileTypes";
import { DRAWIO_LOCK_HEADER, EMPTY_DRAWIO, isDrawioFile } from "../../shared/drawio";
import { prepareDrawioEditor } from "./drawioLoader";
export { isEditableTextFile } from "../../shared/fileTypes";

export type ResourcePreviewKind = "image" | "pdf" | "text" | "unsupported" | "large";
export interface ResourcePreview {
  path: string;
  kind: ResourcePreviewKind;
  size: number;
  url: string;
  content?: string;
  limitBytes?: number;
}
export interface PendingUpload {
  files: File[];
  directory: string;
  collisions: string[];
}
export type UploadFeedback =
  | { kind: "uploading"; fileName: string; current: number; total: number }
  | { kind: "success"; count: number }
  | { kind: "error"; message: string };
export interface FileLoadOptions {
  signal?: AbortSignal;
  isCurrent?: () => boolean;
}

export const MAX_DIRECT_RESOURCE_PREVIEW_BYTES = 10 * 1024 * 1024;


export function parentFolders(filePath: string): string[] {
  const parts = filePath.split("/").filter(Boolean);
  parts.pop();
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
}

export function pathContains(root: string, candidate: string): boolean {
  return Boolean(root && candidate) && (candidate === root || candidate.startsWith(`${root}/`));
}

export function resourcePreviewKind(filePath: string, textContent?: boolean): ResourcePreviewKind {
  const kind = resourceFileKind(filePath);
  return kind === "binary" || kind === "other" || (kind === "text" && textContent === false) ? "unsupported" : kind;
}

export function fileOpenKind(entry: FileEntry, maxTextBytes: number): "editor" | ResourcePreviewKind {
  const kind = resourcePreviewKind(entry.path, entry.textContent);
  if (kind === "unsupported") return kind;
  if ((entry.size ?? 0) > MAX_DIRECT_RESOURCE_PREVIEW_BYTES
    || (kind === "text" && (entry.size ?? 0) > maxTextBytes)) return "large";
  return kind === "text" ? "editor" : kind;
}

export function rawFileUrl(projectId: string, filePath: string): string {
  return appPath(`/api/projects/${projectId}/file/raw?path=${encodeURIComponent(filePath)}`);
}

interface UseProjectFilesOptions {
  beforeOpenFile?: () => Promise<boolean>;
  getDrawioLockToken?: () => string | undefined;
  onDrawioOpen?: () => void;
  onPathMoved?: (source: string, destination: string) => void;
  onPathDeleted?: (path: string) => void;
  projectId: string;
  site: SiteConfig;
  activeFile: string;
  openTabs?: readonly string[];
  dirty: boolean;
  save: () => Promise<boolean>;
  onError: (message: string) => void;
  onProject: (project: Project) => void;
  onActiveFile: (updater: string | ((current: string) => string)) => void;
  onActiveMainFile: (updater: string | ((current: string) => string)) => void;
}

export type NewFileKind = "text" | "drawio";

export function useProjectFiles({
  projectId, site, activeFile, openTabs, dirty, save, onError, onProject, onActiveFile, onActiveMainFile, beforeOpenFile, getDrawioLockToken, onDrawioOpen,
  onPathMoved, onPathDeleted
}: UseProjectFilesOptions) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [newFileKind, setNewFileKind] = useState<NewFileKind | null>(null);
  const [newFilePath, setNewFilePath] = useState("");
  const [drawioPath, setDrawioPath] = useState<string | null>(null);
  const [resourcePreview, setResourcePreview] = useState<ResourcePreview | null>(null);
  const [resourcePreviewLoading, setResourcePreviewLoading] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [fileDialogError, setFileDialogError] = useState("");
  // A selected folder takes visual precedence over the active editor file.
  // `null` means that no folder is selected, so the active file is highlighted.
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState("");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [moveEntry, setMoveEntry] = useState<FileEntry | null>(null);
  const [moveName, setMoveName] = useState("");
  const [moveDestination, setMoveDestination] = useState("");
  const [deleteEntry, setDeleteEntry] = useState<FileEntry | null>(null);
  const [deletingPath, setDeletingPath] = useState(false);
  const deleteInFlight = useRef(false);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [uploadConflict, setUploadConflict] = useState<PendingUpload | null>(null);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [uploadFeedback, setUploadFeedback] = useState<UploadFeedback | null>(null);
  const uploadInFlight = useRef(false);
  const uploadFeedbackTimer = useRef<number | null>(null);
  const filesRequest = useRef<AbortController | null>(null);
  const resourceRequest = useRef<AbortController | null>(null);

  const loadFiles = async (options: FileLoadOptions = {}) => {
    filesRequest.current?.abort();
    filesRequest.current = null;
    const controller = options.signal ? null : new AbortController();
    if (controller) filesRequest.current = controller;
    try {
      const result = await api<{ files: FileEntry[] }>(
        `/api/projects/${projectId}/files`,
        { signal: options.signal ?? controller?.signal }
      );
      if (!options.isCurrent || options.isCurrent()) setFiles(result.files);
      return result.files;
    } catch (error) {
      if (!isAbortError(error)) throw error;
      return undefined;
    } finally {
      if (controller && filesRequest.current === controller) filesRequest.current = null;
    }
  };

  /** Creates a file that must not exist yet and opens it. */
  const addFile = async (path: string, content: string) => {
    await api(`/api/projects/${projectId}/file`, { method: "POST", body: JSON.stringify({ path, content }) });
    const nextFiles = await loadFiles();
    const created = nextFiles?.find((entry) => entry.path === path);
    if (created) await openFile(created);
    setSelectedFolder(null);
    setExpandedFolders((current) => new Set([...current, ...parentFolders(path)]));
  };

  const openNewFile = (kind: NewFileKind) => {
    setFileDialogError("");
    setNewFilePath(kind === "drawio" ? `${selectedFolder ?? "figures"}/diagram.drawio` : selectedFolder ? `${selectedFolder}/` : "");
    setNewFileKind(kind);
  };

  const closeNewFile = () => {
    setNewFileKind(null);
    setFileDialogError("");
  };

  const createFile = async () => {
    if (!newFilePath.trim() || newFilePath.trim().endsWith("/")) return;
    setFileDialogError("");
    try {
      await addFile(newFilePath, isDrawioFile(newFilePath) ? EMPTY_DRAWIO : "");
      closeNewFile();
      setNewFilePath("");
    } catch (error) { setFileDialogError(errorMessage(error)); }
  };

  const createFolder = async () => {
    if (!newFolderName.trim()) return;
    setFileDialogError("");
    const folderPath = selectedFolder ? `${selectedFolder}/${newFolderName.trim()}` : newFolderName.trim();
    try {
      const result = await api<{ path: string }>(`/api/projects/${projectId}/folders`, {
        method: "POST", body: JSON.stringify({ path: folderPath })
      });
      await loadFiles();
      setExpandedFolders((current) => new Set([...current, ...parentFolders(result.path), result.path]));
      setSelectedFolder(result.path);
      setNewFolderOpen(false);
      setNewFolderName("");
    } catch (error) { setFileDialogError(errorMessage(error)); }
  };

  const uploadFiles = async (
    filesToUpload: File[], overwritePaths: ReadonlySet<string> = new Set(), directoryOverride = selectedFolder
  ) => {
    if (!filesToUpload.length || uploadInFlight.current) return;
    const maxSize = site.maxUploadSizeMB;
    const oversized = filesToUpload.find((file) => file.size > maxSize * 1024 * 1024);
    if (oversized) {
      setUploadFeedback({ kind: "error", message: t("errors.fileTooLarge", { size: maxSize }) });
      return;
    }
    const directory = directoryOverride ?? "";
    const uploadPaths = filesToUpload.map((file) => directory ? `${directory}/${file.name}` : file.name);
    const pathCounts = new Map<string, number>();
    for (const uploadPath of uploadPaths) pathCounts.set(uploadPath, (pathCounts.get(uploadPath) ?? 0) + 1);
    const duplicateNames = [...pathCounts.entries()].filter(([, count]) => count > 1).map(([uploadPath]) => uploadPath);
    if (duplicateNames.length) {
      setUploadFeedback({ kind: "error", message: t("errors.duplicateUploadNames", { files: duplicateNames.join(", ") }) });
      return;
    }
    const existingPaths = new Set(files.map((entry) => entry.path));
    const collisions = [...new Set(uploadPaths.filter((uploadPath) => existingPaths.has(uploadPath) && !overwritePaths.has(uploadPath)))];
    if (collisions.length) {
      setUploadFeedback(null);
      setUploadConflict({ files: filesToUpload, directory, collisions });
      return;
    }
    setUploadConflict(null);
    if (uploadFeedbackTimer.current !== null) window.clearTimeout(uploadFeedbackTimer.current);
    uploadFeedbackTimer.current = null;
    setUploadFeedback(null);
    uploadInFlight.current = true;
    setUploadingFiles(true);
    let uploaded = 0;
    try {
      const query = new URLSearchParams();
      if (directory) query.set("directory", directory);
      let lastTextPath = "";
      for (const [index, file] of filesToUpload.entries()) {
        const uploadPath = uploadPaths[index];
        query.delete("overwrite");
        if (overwritePaths.has(uploadPath)) query.set("overwrite", "1");
        const destination = query.toString() ? `?${query.toString()}` : "";
        const data = new FormData();
        data.append("file", file);
        try {
          setUploadFeedback({ kind: "uploading", fileName: file.name, current: index + 1, total: filesToUpload.length });
          const result = await api<{ path?: unknown }>(`/api/projects/${projectId}/upload${destination}`, { method: "POST", body: data });
          uploaded += 1;
          if (typeof result.path === "string" && isEditableTextFile(result.path)) lastTextPath = result.path;
        } catch (error) {
          if (error instanceof ApiError && error.status === 409 && !overwritePaths.has(uploadPath) && error.code === "FILE_EXISTS") {
            setUploadFeedback(null);
            if (index > 0) try { await loadFiles(); } catch { /* The overwrite dialog still explains the conflict. */ }
            setUploadConflict({
              files: filesToUpload.slice(index),
              directory,
              collisions: [uploadPath]
            });
            return;
          }
          throw error;
        }
      }
      let lastTextFile: FileEntry | undefined;
      try {
        const nextFiles = await loadFiles();
        lastTextFile = nextFiles?.find((entry) => entry.path === lastTextPath && isEditableTextFile(entry.path, entry.textContent)
          && (entry.size ?? 0) <= site.maxCollaborativeFileSizeMB * 1024 * 1024);
      } catch (error) {
        setUploadFeedback({
          kind: "error",
          message: t("editor.uploadSucceededRefreshFailed", { message: errorMessage(error) })
        });
        return;
      }
      if (lastTextFile) await openFile(lastTextFile);
      setUploadFeedback({ kind: "success", count: uploaded });
      uploadFeedbackTimer.current = window.setTimeout(() => {
        setUploadFeedback((current) => current?.kind === "success" ? null : current);
        uploadFeedbackTimer.current = null;
      }, 3000);
    } catch (error) {
      // Some earlier files may already have reached disk. Refresh even on a
      // transport error because the failed request itself may have completed
      // server-side before its response was lost.
      try { await loadFiles(); } catch { /* Keep the upload error visible. */ }
      const message = uploaded > 0
        ? t("editor.uploadFailedPartial", { count: filesToUpload.length, uploaded, total: filesToUpload.length, message: errorMessage(error) })
        : t("editor.uploadFailed", { message: errorMessage(error) });
      setUploadFeedback({ kind: "error", message });
    } finally {
      uploadInFlight.current = false;
      setUploadingFiles(false);
    }
  };

  const dismissUploadFeedback = () => {
    if (uploadFeedbackTimer.current !== null) window.clearTimeout(uploadFeedbackTimer.current);
    uploadFeedbackTimer.current = null;
    setUploadFeedback(null);
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    await uploadFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  };

  const previewFile = async (entry: FileEntry) => {
    resourceRequest.current?.abort();
    resourceRequest.current = null;
    setResourcePreviewLoading(false);
    const url = rawFileUrl(projectId, entry.path);
    if (fileOpenKind(entry, site.maxCollaborativeFileSizeMB * 1024 * 1024) === "large") {
      const limitBytes = isEditableTextFile(entry.path, entry.textContent)
        ? Math.min(MAX_DIRECT_RESOURCE_PREVIEW_BYTES, site.maxCollaborativeFileSizeMB * 1024 * 1024)
        : MAX_DIRECT_RESOURCE_PREVIEW_BYTES;
      setResourcePreview({ path: entry.path, kind: "large", size: entry.size ?? 0, url, limitBytes });
      return;
    }
    const kind = resourcePreviewKind(entry.path, entry.textContent);
    if (kind !== "text") {
      setResourcePreview({ path: entry.path, kind, size: entry.size ?? 0, url });
      return;
    }
    setResourcePreview({ path: entry.path, kind, size: entry.size ?? 0, url, content: "" });
    setResourcePreviewLoading(true);
    const controller = new AbortController();
    resourceRequest.current = controller;
    try {
      let response: Response;
      try {
        response = await fetch(url, { signal: controller.signal });
      } catch (error) {
        throw normalizeNetworkError(error);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok) {
        let body: unknown = null;
        try {
          body = contentType.includes("application/json") ? await response.json() : await response.text();
        } catch {
          // The status remains enough for a localized fallback below.
        }
        throw new ApiError(localizedResponseError(body, response.status), response.status, responseErrorCode(body));
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!isTextContent(bytes)) {
        setResourcePreview((current) => current?.path === entry.path ? { ...current, kind: "unsupported", content: undefined } : current);
        return;
      }
      const text = new TextDecoder().decode(bytes);
      setResourcePreview((current) => current?.path === entry.path ? { ...current, content: text } : current);
    } catch (error) {
      if (!isAbortError(error)) {
        setResourcePreview(null);
        onError(errorMessage(error));
      }
    } finally {
      if (resourceRequest.current === controller) {
        resourceRequest.current = null;
        setResourcePreviewLoading(false);
      }
    }
  };

  const openFile = async (entry: FileEntry) => {
    if (drawioPath === entry.path) {
      setSelectedFolder(null); setSelectedFile(entry.path); setResourcePreview(null);
      return;
    }
    const maxCollaborativeBytes = site.maxCollaborativeFileSizeMB * 1024 * 1024;
    const diagram = isDrawioFile(entry.path) && entry.textContent !== false && (entry.size ?? 0) <= Math.min(maxCollaborativeBytes, 5 * 1024 * 1024);
    // Resource dialogs do not replace the editor or release its diagram lease.
    if (!diagram && fileOpenKind(entry, maxCollaborativeBytes) !== "editor") {
      setSelectedFolder(null); setSelectedFile(entry.path);
      await previewFile(entry);
      return;
    }
    if (beforeOpenFile && !(await beforeOpenFile())) return;
    resourceRequest.current?.abort();
    resourceRequest.current = null;
    setResourcePreviewLoading(false);
    setSelectedFolder(null);
    setSelectedFile(entry.path);
    if (diagram) {
      prepareDrawioEditor(site.drawioEditorUrl);
      setResourcePreview(null);
      setDrawioPath(entry.path);
      onDrawioOpen?.();
      return;
    }
    // Open tabs already have a collaborative document. Keep the same
    // resource checks, diagram close guard and request cancellation above.
    if (openTabs?.includes(entry.path)) {
      setResourcePreview(null);
      setDrawioPath(null);
      onActiveFile(entry.path);
      return;
    }
    const controller = new AbortController();
    resourceRequest.current = controller;
    try {
      // Suffixes decide the file-tree presentation, not whether arbitrary bytes
      // may enter an editor. Validate only the file the user actually opens;
      // its source is already delivered by Yjs, so request no duplicate body.
      await api<{ path: string }>(`/api/projects/${projectId}/file?path=${encodeURIComponent(entry.path)}&validate=1`, {
        signal: controller.signal
      });
      if (controller.signal.aborted || resourceRequest.current !== controller) return;
      setResourcePreview(null);
      setDrawioPath(null);
      onActiveFile(entry.path);
    } catch (error) {
      if (controller.signal.aborted || resourceRequest.current !== controller || isAbortError(error)) return;
      if (error instanceof ApiError && error.code === "FILE_CONTENT_INVALID") {
        setFiles((current) => current.map((file) => file.path === entry.path ? { ...file, textContent: false } : file));
        setResourcePreview({ path: entry.path, kind: "unsupported", size: entry.size ?? 0, url: rawFileUrl(projectId, entry.path) });
      } else onError(errorMessage(error));
    } finally {
      if (resourceRequest.current === controller) resourceRequest.current = null;
    }
  };

  const relocatePath = async (entry: FileEntry, destinationDirectory: string, destinationName: string) => {
    if (dirty && !(await save())) throw new Error(t("editor.saveFailed"));
    const result = await api<{ path: string }>(`/api/projects/${projectId}/path`, {
      method: "PATCH", body: JSON.stringify({ source: entry.path, destinationDirectory, destinationName })
    });
    onPathMoved?.(entry.path, result.path);
    const remap = (value: string) => value === entry.path
      ? result.path
      : value.startsWith(`${entry.path}/`) ? `${result.path}${value.slice(entry.path.length)}` : value;
    onActiveFile((current) => remap(current));
    onActiveMainFile((current) => remap(current));
    setSelectedFolder((current) => current ? remap(current) : current);
    setSelectedFile((current) => current ? remap(current) : current);
    const [fileResult, projectResult] = await Promise.all([
      api<{ files: FileEntry[] }>(`/api/projects/${projectId}/files`),
      api<{ project: Project }>(`/api/projects/${projectId}`)
    ]);
    setFiles(fileResult.files);
    onProject(projectResult.project);
    setExpandedFolders((current) => new Set([...current, ...parentFolders(result.path), destinationDirectory].filter(Boolean)));
    return result.path;
  };

  const movePath = async () => {
    if (!moveEntry) return;
    const destinationName = moveName.trim();
    if (!destinationName) return;
    setFileDialogError("");
    try {
      if (!(await relocatePath(moveEntry, moveDestination, destinationName))) return;
      setMoveEntry(null);
      setMoveName("");
      setMoveDestination("");
    } catch (error) { setFileDialogError(errorMessage(error)); }
  };

  const movePathToFolder = async (entry: FileEntry, destinationDirectory: string) => {
    if (parentFolder(entry.path) === destinationDirectory) return;
    if (entry.type === "directory" && (destinationDirectory === entry.path || destinationDirectory.startsWith(`${entry.path}/`))) return;
    try {
      await relocatePath(entry, destinationDirectory, entry.path.split("/").at(-1) ?? entry.path);
    } catch (error) { onError(errorMessage(error)); }
  };

  const copyPath = async (entry: FileEntry) => {
    try {
      // The server copies the flushed collaborative text; saving first also
      // covers a local draft that has not reached the room yet.
      if (dirty && !(await save())) return;
      // The copy appears beside the original; the open file stays selected.
      await api(`/api/projects/${projectId}/file/copy`, { method: "POST", body: JSON.stringify({ path: entry.path }) });
      setFiles((await api<{ files: FileEntry[] }>(`/api/projects/${projectId}/files`)).files);
    } catch (error) { onError(errorMessage(error)); }
  };

  const removePath = async () => {
    if (!deleteEntry || deleteInFlight.current) return;
    const path = deleteEntry.path;
    const closesDrawio = drawioPath !== null && pathContains(path, drawioPath);
    deleteInFlight.current = true;
    setDeletingPath(true);
    setFileDialogError("");
    try {
      if (dirty && !(await save())) return;
      // Keep the diagram open and its lease alive until deletion succeeds.
      const lockToken = closesDrawio ? getDrawioLockToken?.() : undefined;
      await api(`/api/projects/${projectId}/file?path=${encodeURIComponent(path)}`, {
        method: "DELETE", ...(lockToken && { headers: { [DRAWIO_LOCK_HEADER]: lockToken } })
      });
      onPathDeleted?.(path);
      if (closesDrawio) {
        setDrawioPath((current) => current === drawioPath ? null : current);
        setSelectedFile((current) => (!current || pathContains(path, current)) && !pathContains(path, activeFile) ? activeFile : current);
      }
      setDeleteEntry(null);
    } catch (error) { setFileDialogError(errorMessage(error)); }
    finally { deleteInFlight.current = false; setDeletingPath(false); }
  };

  useEffect(() => () => {
    filesRequest.current?.abort();
    resourceRequest.current?.abort();
    if (uploadFeedbackTimer.current !== null) window.clearTimeout(uploadFeedbackTimer.current);
  }, []);

  useEffect(() => {
    resourceRequest.current?.abort();
    resourceRequest.current = null;
    setResourcePreviewLoading(false);
  }, [activeFile]);

  useEffect(() => {
    if (selectedFolder === null) return;
    resourceRequest.current?.abort();
    resourceRequest.current = null;
    setResourcePreviewLoading(false);
  }, [selectedFolder]);

  useEffect(() => {
    if (activeFile) setSelectedFile(activeFile);
  }, [activeFile]);

  const directoryEntries = files.filter((entry) => entry.type === "directory");
  const visibleEntries = files.filter((entry) => parentFolders(entry.path).every((folder) => expandedFolders.has(folder)));

  return {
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
  };
}

function parentFolder(filePath: string): string {
  const separator = filePath.lastIndexOf("/");
  return separator < 0 ? "" : filePath.slice(0, separator);
}
