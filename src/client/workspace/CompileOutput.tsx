import { formatBytes } from "../formatBytes";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CircleHelp, Download, Eraser, FileText, LoaderCircle, PackageOpen, ScrollText, Trash2, XCircle } from "lucide-react";
import type { CompileDiagnostic } from "../compileDiagnostics";
import type { FileEntry } from "../types";
import type { CompileArtifact } from "./types";
import { appPath } from "../basePath";
import { FileTypeIcon } from "../fileIcons";
import { InfoPopover } from "../InfoPopover";
import { LATEX_ENGINE_LABELS, isLatexEngine } from "../../shared/latexEngines";
import { SubmissionPackage } from "./SubmissionPackage";
import type { SubmissionPackagePreview } from "../../shared/submissionPackage";

function diagnosticHelp(message: string) {
  if (/Undefined control sequence/i.test(message)) return "ui.command";
  if (/Missing \$ inserted|math mode/i.test(message)) return "ui.math";
  if (/Missing } inserted|Too many }|Runaway argument/i.test(message)) return "ui.braces";
  if (/not found|can't find file/i.test(message)) return "ui.missing";
  if (/(citation|reference).*undefined/i.test(message)) return "ui.reference";
  return null;
}

export function CompileDiagnosticOutput({ diagnostics, files, empty, tone, onJump, onLog }: {
  diagnostics: CompileDiagnostic[];
  onLog?: () => void;
  files: FileEntry[];
  empty: string;
  tone: "warning" | "error";
  onJump: (path: string, line: number, column: number) => void;
}) {
  const { t } = useTranslation();
  const Icon = tone === "error" ? XCircle : AlertTriangle;
  if (!diagnostics.length) return <div className={`compile-empty compile-${tone}`}><Icon size={26} /><span>{empty}</span></div>;
  return <div className={`compile-diagnostic-list compile-${tone}`}>{diagnostics.map((diagnostic, index) => {
    const projectPath = resolveDiagnosticPath(diagnostic.file, files, diagnostic.windowsPath);
    const canJump = Boolean(projectPath && diagnostic.line);
    const help = diagnosticHelp(diagnostic.message);
    const unparsed = diagnostic.phase === "system" && diagnostic.message.includes("without a parsed diagnostic");
    return <div className="diagnostic-item" key={`${diagnostic.phase}-${diagnostic.file ?? ""}-${diagnostic.line ?? 0}-${index}`}>
    <button type="button" disabled={!canJump} className="compile-diagnostic-row" onClick={() => {
      if (projectPath && diagnostic.line) onJump(projectPath, diagnostic.line, diagnostic.column ?? 1);
    }}>
      <Icon size={15} /><span><strong>{unparsed ? t("ui.noDiagnostic") : diagnostic.message}</strong><small>{isLatexEngine(diagnostic.phase) ? LATEX_ENGINE_LABELS[diagnostic.phase] : diagnostic.phase}{projectPath ? ` · ${projectPath}${diagnostic.line ? `:${diagnostic.line}` : ""}` : diagnostic.line ? ` · ${t("editor.lineNumber", { line: diagnostic.line })}` : ""}</small></span>
    </button>
    {help && <details><summary>{t("ui.help")}</summary>{t(help)}</details>}
    {!canJump && onLog && <button type="button" className="diagnostic-log" onClick={onLog}>{t("ui.raw")}</button>}
    </div>;
  })}</div>;
}

export function CompileOutput({ lines, empty }: { lines: string[]; empty: string }) {
  if (!lines.length) return <div className="compile-empty compile-log"><ScrollText size={26} /><span>{empty}</span></div>;
  return <pre className="compile-output compile-log">{lines.join("\n")}</pre>;
}

export function CompileArtifacts({ projectId, mainFile, artifacts, submission, preview, loading, onView }: {
  projectId: string;
  mainFile: string;
  artifacts: CompileArtifact[];
  submission?: SubmissionPackagePreview | null;
  preview: { path: string; content: string } | null;
  loading: boolean;
  onView: (artifact: CompileArtifact) => void;
}) {
  const { t } = useTranslation();
  const downloadUrl = (filePath: string) => appPath(`/api/projects/${projectId}/compile/artifacts?mainFile=${encodeURIComponent(mainFile)}&path=${encodeURIComponent(filePath)}&download=1`);
  return <div className="artifact-panel">
    <SubmissionPackage key={`${projectId}:${mainFile}:${submission?.runId ?? ""}`} projectId={projectId} mainFile={mainFile} available={submission} />
    {!artifacts.length ? <div className="compile-empty"><PackageOpen size={26} /><span>{t("editor.noArtifacts")}</span></div> : <div className="artifact-browser">
      <div className="artifact-list">
        {artifacts.map((artifact) => <div className={`artifact-row${preview?.path === artifact.path ? " active" : ""}`} key={artifact.path}>
          <button type="button" disabled={!artifact.viewable} title={artifact.viewable ? t("editor.viewArtifact") : t("editor.downloadToView")} onClick={() => onView(artifact)}>
            <FileTypeIcon path={artifact.path} size={14} /><span><strong>{artifact.path}</strong><small>{formatBytes(artifact.size, { maximumUnit: "MB" })}</small></span>
          </button>
          <a href={downloadUrl(artifact.path)} title={t("editor.downloadArtifact")} aria-label={t("editor.downloadArtifact")}><Download size={14} /></a>
        </div>)}
      </div>
      <div className="artifact-preview">
        {loading ? <div className="compile-empty"><LoaderCircle className="spin" size={24} /><span>{t("common.loading")}</span></div>
          : preview ? <><header><strong>{preview.path}</strong><a href={downloadUrl(preview.path)}><Download size={13} />{t("projects.download")}</a></header><pre>{preview.content}</pre></>
            : <div className="compile-empty"><FileText size={24} /><span>{t("editor.selectArtifact")}</span></div>}
      </div>
    </div>}
  </div>;
}

export function CompileCleanup({ mainFile, disabled, cleaning, onCleanCache, onCleanArtifacts }: {
  mainFile: string;
  disabled: boolean;
  cleaning: boolean;
  onCleanCache: () => void;
  onCleanArtifacts: () => void;
}) {
  const { t } = useTranslation();
  return <div className="compile-clean-panel">
    <div className="compile-clean-intro"><AlertTriangle size={28} /><div><strong>{t("editor.cleanTitle")}</strong><p>{t("editor.cleanDescription", { file: mainFile })}</p></div></div>
    <div className="compile-clean-actions">
      <article><div className="compile-clean-action-icon"><Eraser size={19} /></div><div>
        <div className="compile-clean-action-heading"><strong>{t("editor.cleanCache")}</strong><InfoPopover className="compile-clean-help" content={t("editor.cleanCacheDescription")} icon={CircleHelp} size={13} /></div>
        <button type="button" className="compile-clean-operation" disabled={disabled || cleaning} onClick={onCleanCache}>{cleaning ? <LoaderCircle className="spin" size={14} /> : <Eraser size={14} />}{t("editor.cleanCache")}</button>
      </div></article>
      <article className="danger"><div className="compile-clean-action-icon"><Trash2 size={19} /></div><div>
        <div className="compile-clean-action-heading"><strong>{t("editor.cleanArtifacts")}</strong><InfoPopover className="compile-clean-help" content={t("editor.cleanArtifactsDescription")} icon={CircleHelp} size={13} /></div>
        <button type="button" className="compile-clean-operation danger" disabled={disabled || cleaning} onClick={onCleanArtifacts}>{cleaning ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}{t("editor.cleanArtifacts")}</button>
      </div></article>
    </div>
  </div>;
}

function resolveDiagnosticPath(input: string | undefined, files: FileEntry[], windowsPath = false): string | null {
  if (!input || input.includes("\uFFFD")) return null;
  const filePaths = files.filter((entry) => entry.type === "file").map((entry) => entry.path);
  const normalized = input.replaceAll("\\", "/").replace(/^\.\//, "");
  if (filePaths.includes(normalized)) return normalized;
  if (windowsPath && !/^(?:[A-Za-z]:\/|\/)/.test(normalized)) {
    const key = normalized.toLowerCase();
    const matches = filePaths.filter(file => file.toLowerCase() === key);
    if (matches.length || normalized.includes("/")) return matches.length === 1 ? matches[0] : null;
  }
  if (/^(?:[A-Za-z]:\/|\/\/)/.test(normalized)) {
    // A Windows tool may change the case of a path. Prefer the most specific
    // project suffix over a same-named file at the project root.
    const absolute = normalized.toLowerCase();
    const matches = filePaths.filter((file) => absolute.endsWith(`/${file.toLowerCase()}`))
      .sort((a, b) => b.length - a.length);
    if (!matches.length || matches[0].length === matches[1]?.length) return null;
    if (!matches[0].includes("/") && filePaths.some(file => file.toLowerCase().endsWith("/" + matches[0].toLowerCase()))) return null;
    return matches[0];
  }
  const suffixMatches = filePaths.filter((filePath) => normalized.endsWith(`/${filePath}`));
  if (suffixMatches.length === 1) return suffixMatches[0];
  const basename = normalized.split("/").at(-1);
  const basenameMatches = filePaths.filter((filePath) => filePath.split("/").at(-1) === basename);
  return basenameMatches.length === 1 ? basenameMatches[0] : null;
}
