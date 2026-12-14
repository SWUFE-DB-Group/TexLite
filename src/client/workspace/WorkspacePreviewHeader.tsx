import { SlidingTabs } from "../SlidingTabs";
import type { ReactNode } from "react";
import { Download, ScrollText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PdfDocumentIcon } from "../PdfDocumentIcon";
import { MarkdownDocumentIcon } from "../MarkdownDocumentIcon";
import { formatBytes } from "../formatBytes";
import { formatDateTime } from "../dateTime";
import type { PreviewSurface } from "./types";
import { LATEX_ENGINE_LABELS, type LatexEngine } from "../../shared/latexEngines";

/** Presentation shared by authenticated workspaces and anonymous readers. */
export function WorkspacePreviewHeader({ mainFile, targetLabel, compiledAt, compiledLabel, engine, sizeBytes, downloadUrl,
  mobileAction, activeSurface, onSelect, diagnosticCount, diagnosticsDisabled = false, markdownFile = "", compiling = false }: {
  mobileAction?: ReactNode;
  mainFile: string; targetLabel: string; compiledAt: string | null; compiledLabel: string;
  engine?: LatexEngine | null; sizeBytes: number | null; downloadUrl: string; activeSurface: PreviewSurface;
  onSelect: (surface: PreviewSurface) => void;
  /** Omit entirely for readers who cannot access compilation output. */
  diagnosticCount?: number;
  diagnosticsDisabled?: boolean;
  /** The active Markdown file, which adds a rendered-preview tab. */
  markdownFile?: string;
  /** Show a subtle edge progress indicator while a compilation is active. */
  compiling?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const download = t("editor.downloadPdf");
  const engineLabel = engine ? LATEX_ENGINE_LABELS[engine] : "";
  const metaLabel = [sizeBytes == null ? "" : formatBytes(sizeBytes), compiledLabel ? t("editor.pdfUpdatedAt", { time: compiledLabel }) : ""].filter(Boolean).join(" · ");
  const documentTitle = compiledAt ? t("editor.pdfCompiledAtFor", { file: mainFile, time: formatDateTime(compiledAt, i18n.resolvedLanguage) }) : t("editor.currentMainDocument", { path: mainFile });
  return <div className="preview-tabs">
    {mobileAction}
    <SlidingTabs className={`preview-tab-list${markdownFile ? " has-markdown" : ""}`} role="tablist" aria-label={t("editor.outputTabs")}>
      <button role="tab" aria-selected={activeSurface === "pdf"} className={`pdf-tab${activeSurface === "pdf" ? " active" : ""}`} onClick={() => onSelect("pdf")} aria-description={[documentTitle, engineLabel].filter(Boolean).join(" · ")}><PdfDocumentIcon className="pdf-tab-icon" /><span className="pdf-tab-label"><span className="pdf-tab-title">PDF · {targetLabel}</span>{metaLabel && <small>{metaLabel}</small>}</span></button>
      {markdownFile && <button role="tab" aria-selected={activeSurface === "markdown"} className={`markdown-tab${activeSurface === "markdown" ? " active" : ""}`} onClick={() => onSelect("markdown")} title={t("editor.markdown.tabTitle", { path: markdownFile })}><MarkdownDocumentIcon className="markdown-tab-icon" /><span className="markdown-tab-label"><span className="markdown-tab-title">{t("editor.markdown.tab")}</span><small>{markdownFile.split("/").at(-1)}</small></span></button>}
      {diagnosticCount !== undefined && <button role="tab" disabled={diagnosticsDisabled} aria-label={t("editor.outputTabs")} title={diagnosticCount > 0 ? `${t("editor.outputTabs")} (${diagnosticCount})` : t("editor.outputTabs")} aria-selected={activeSurface === "diagnostics"} className={`diagnostics-tab${activeSurface === "diagnostics" ? " active" : ""}`} onClick={() => onSelect("diagnostics")}><ScrollText size={14} aria-hidden /><span className="diagnostics-tab-label">{t("editor.outputTabs")}</span><span className="diagnostic-count">{diagnosticCount}</span></button>}
    </SlidingTabs>
    {downloadUrl && <a className="pdf-download-top" href={downloadUrl} download title={download} aria-label={download}><Download size={15} aria-hidden /><span className="pdf-download-label">{download}</span></a>}
    {compiling && <span className="preview-compile-progress" aria-hidden="true" />}
  </div>;
}
