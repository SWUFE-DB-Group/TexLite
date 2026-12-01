import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "../Dialog";
import { FileTypeIcon } from "../fileIcons";
import type { NewFileKind } from "./useProjectFiles";

const suggestedExtensions = ["tex", "md", "bib", "json", "txt"] as const;

export function NewFileDialog({ kind, path, error, onPathChange, onClose, onCreate }: {
  kind: NewFileKind;
  path: string;
  error: string;
  onPathChange: (path: string) => void;
  onClose: () => void;
  onCreate: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const pendingSelection = useRef<{ path: string; start: number; end: number } | null>(null);
  const trimmedPath = path.trim();
  const nameStart = trimmedPath.lastIndexOf("/") + 1;
  const lastDot = trimmedPath.lastIndexOf(".");
  // Dots in the directory and a leading dot in the filename do not start an extension.
  const suffixStart = lastDot > nameStart ? lastDot : trimmedPath.length;
  const currentExtension = trimmedPath.slice(suffixStart + 1).toLowerCase();

  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    pendingSelection.current = null;
    if (selection?.path === path) input.current?.setSelectionRange(selection.start, selection.end);
  }, [path]);

  function applyExtension(extension: typeof suggestedExtensions[number]) {
    const name = trimmedPath.slice(nameStart, suffixStart);
    const base = name || "file";
    const nextPath = `${trimmedPath.slice(0, nameStart)}${base}.${extension}`;
    const end = nameStart + base.length;
    const start = base === "file" ? nameStart : end;
    input.current?.focus({ preventScroll: true });
    if (nextPath === path) {
      input.current?.setSelectionRange(start, end);
    } else {
      pendingSelection.current = { path: nextPath, start, end };
      onPathChange(nextPath);
    }
  }

  return <Modal open title={t(kind === "drawio" ? "drawio.new" : "editor.newFile")} description={t("editor.newFileDescription")}
    onOpenChange={(open) => { if (!open) onClose(); }}
    footer={<><button type="button" onClick={onClose}>{t("common.cancel")}</button>
      <button type="button" className="primary" disabled={nameStart === trimmedPath.length} onClick={() => void onCreate()}>{t("common.create")}</button></>}>
    <div className="new-file-fields">
      {error && <p className="error dialog-error" role="alert">{error}</p>}
      <label className="form-field">{t("editor.filePath")}
        <input ref={input} autoFocus autoCapitalize="none" autoCorrect="off" spellCheck={false} value={path} onChange={(event) => onPathChange(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void onCreate(); }
        }} />
      </label>
      {kind === "text" && <div className="new-file-types" role="group" aria-label={t("editor.newFileTypes")}>
        {suggestedExtensions.map((extension) => {
          const suffix = `.${extension}`;
          const label = t("editor.newFileUseExtension", { extension: suffix });
          return <button key={extension} type="button" aria-label={label} title={label} aria-pressed={currentExtension === extension}
            onClick={() => applyExtension(extension)}><FileTypeIcon path={`file${suffix}`} size={16} /><span>{suffix}</span></button>;
        })}
      </div>}
    </div>
  </Modal>;
}
