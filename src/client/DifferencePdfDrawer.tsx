import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronRight, Download, FileClock, FileText, GitCompareArrows, Highlighter, Image, LoaderCircle, Sigma, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { ApiError, apiPdf, isAbortError } from "./api";
import { formatDateTime } from "./dateTime";
import { Modal } from "./Dialog";
import { errorMessage } from "./errors";
import { InfoPopover } from "./InfoPopover";
import { loadPdfPreview } from "./workspacePreload";
import {
  defaultSnapshotDiffOptions, parseSnapshotDiffOptions, snapshotDiffGraphicsModes, snapshotDiffMathModes, snapshotDiffStyles, type SnapshotDiffOptions
} from "../shared/snapshotDiff";

const PdfPreview = lazy(() => loadPdfPreview().then(({ PdfPreview }) => ({ default: PdfPreview })));
const ignoreViewport = () => {};

function LatexdiffLink({ children }: { children?: ReactNode }) {
  return <a className="snapshot-diff-tool-link" href="https://github.com/ftilmann/latexdiff/" target="_blank" rel="noopener noreferrer">
    <code className="snapshot-diff-tool">{children}</code>
  </a>;
}

export function DifferencePdfDrawer({ open, endpoint, descriptionKey, infoLabel, info, pair, onClose, onCloseAutoFocus, children }: {
  open: boolean;
  endpoint: string;
  descriptionKey: "history.snapshotDiff.description" | "git.diffPdf.description";
  infoLabel: string;
  info: string;
  pair: Record<string, unknown> | null;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  children: (state: { busy: boolean }) => ReactNode;
}) {
  const { t } = useTranslation();
  const boldHintId = useId();
  const [options, setOptions] = useState<SnapshotDiffOptions>(defaultSnapshotDiffOptions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; log: string } | null>(null);
  const [pdf, setPdf] = useState<{ url: string; filename: string } | null>(null);
  const generation = useRef<AbortController | null>(null);
  const body = pair ? JSON.stringify({ ...pair, ...options }) : null;
  const customized = options.graphicsMarkup !== defaultSnapshotDiffOptions.graphicsMarkup || options.mathMarkup !== defaultSnapshotDiffOptions.mathMarkup;
  const updateOption = (key: keyof SnapshotDiffOptions, value: string) => {
    setOptions((current) => parseSnapshotDiffOptions({ ...current, [key]: value }) ?? current);
  };
  const renderMarkupOptions = <K extends keyof SnapshotDiffOptions>(key: K, choices: readonly SnapshotDiffOptions[K][]) =>
    choices.map((option) => {
      // `auto` is internal: the server omits --graphics-markup for this choice.
      const label = option === "auto" ? "Automatic" : option;
      return <option value={option} key={option}>{option === defaultSnapshotDiffOptions[key]
        ? t("history.snapshotDiff.defaultOption", { label }) : label}</option>;
    });

  useEffect(() => () => { generation.current?.abort(); generation.current = null; }, [open, endpoint]);
  useEffect(() => { setPdf(null); setError(null); }, [body]);
  useEffect(() => {
    if (!pdf) return;
    return () => {
      URL.revokeObjectURL(pdf.url);
      void loadPdfPreview().then(({ evictPdfDocument }) => evictPdfDocument(pdf.url, "full"), () => {});
    };
  }, [pdf]);

  const generate = async () => {
    if (!body || generation.current) return;
    const controller = new AbortController();
    generation.current = controller;
    setError(null);
    setPdf(null);
    setBusy(true);
    try {
      const { blob, filename } = await apiPdf(endpoint, { method: "POST", signal: controller.signal, body });
      if (!controller.signal.aborted) setPdf({ url: URL.createObjectURL(blob), filename: filename ?? "latexdiff.pdf" });
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) return;
      const response = reason instanceof ApiError ? reason.body : null;
      const log = response && typeof response === "object" && "log" in response && typeof response.log === "string" ? response.log : "";
      setError({ message: errorMessage(reason), log });
    } finally {
      if (generation.current === controller) {
        generation.current = null;
        setBusy(false);
      }
    }
  };
  const cancel = () => {
    generation.current?.abort();
    generation.current = null;
    setBusy(false);
  };
  const close = () => { cancel(); onClose(); };

  return <Modal open={open} variant="drawer" className="snapshot-diff-dialog" title={t("history.snapshotDiff.title")}
    description={<><Trans i18nKey={descriptionKey} components={{ tool: <LatexdiffLink /> }} />{" "}
      <InfoPopover className="snapshot-diff-info" label={infoLabel} content={info} side="bottom" />
    </>} onOpenChange={(next) => { if (!next) close(); }} onCloseAutoFocus={onCloseAutoFocus}
    footer={<>
      <button type="button" onClick={close}>{t("common.close")}</button>
      {busy ? <button type="button" onClick={cancel}>{t("common.cancel")}</button>
        : <button type="button" className="primary" disabled={!body} onClick={() => void generate()}><GitCompareArrows size={15} aria-hidden />{t("history.snapshotDiff.generate")}</button>}
    </>}>
    <div className="snapshot-diff-form">
      <div className="snapshot-diff-comparison">{children({ busy })}</div>
      <div className="snapshot-diff-markup">
        <label className="form-field">
          <DifferencePdfFieldLabel icon={Highlighter}>{t("history.snapshotDiff.style")}</DifferencePdfFieldLabel>
          <select value={options.style} disabled={busy} aria-describedby={options.style === "BOLD" ? boldHintId : undefined}
            onChange={(event) => updateOption("style", event.target.value)}>
            {renderMarkupOptions("style", snapshotDiffStyles)}
          </select>
        </label>
        {options.style === "BOLD" && <small className="muted" id={boldHintId}>{t("history.snapshotDiff.boldHint")}</small>}
        <details className="snapshot-diff-advanced">
          <summary>
            <DifferencePdfFieldLabel icon={SlidersHorizontal}>{t("history.snapshotDiff.advanced")}</DifferencePdfFieldLabel>
            {customized && <span className="snapshot-diff-customized">{t("history.snapshotDiff.customized")}</span>}
            <ChevronRight className="snapshot-diff-disclosure-arrow" size={15} aria-hidden />
          </summary>
          <div className="snapshot-diff-settings">
            <label className="form-field">
              <DifferencePdfFieldLabel icon={Image}>{t("history.snapshotDiff.graphicsMarkup")}</DifferencePdfFieldLabel>
              <select value={options.graphicsMarkup} disabled={busy} onChange={(event) => updateOption("graphicsMarkup", event.target.value)}>
                {renderMarkupOptions("graphicsMarkup", snapshotDiffGraphicsModes)}
              </select>
            </label>
            <label className="form-field">
              <DifferencePdfFieldLabel icon={Sigma}>{t("history.snapshotDiff.mathMarkup")}</DifferencePdfFieldLabel>
              <select value={options.mathMarkup} disabled={busy} onChange={(event) => updateOption("mathMarkup", event.target.value)}>
                {renderMarkupOptions("mathMarkup", snapshotDiffMathModes)}
              </select>
            </label>
          </div>
        </details>
      </div>
      {busy && <div className="git-loading" role="status"><LoaderCircle className="spin" size={16} aria-hidden />{t("history.snapshotDiff.generating")}</div>}
      {error && <div className="snapshot-diff-error">
        <p className="error" role="alert">{error.message}</p>
        {error.log && <details><summary>{t("history.snapshotDiff.log")}</summary><pre className="git-diff">{error.log}</pre></details>}
      </div>}
      {pdf && <>
        <a className="snapshot-diff-download" href={pdf.url} download={pdf.filename}><Download size={15} aria-hidden />{t("history.snapshotDiff.download")}</a>
        <div className="snapshot-diff-preview">
          <Suspense fallback={<div className="pdf-loading-state" role="status">{t("editor.loadingPdf")}</div>}>
            <PdfPreview url={pdf.url} loadingMode="full" target={null} onViewportLocation={ignoreViewport} />
          </Suspense>
        </div>
      </>}
    </div>
  </Modal>;
}

export function DifferencePdfFieldLabel({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return <span className="snapshot-diff-field-label"><Icon size={14} aria-hidden />{children}</span>;
}

type Version = { label: string; createdAt: string };

export function DifferencePdfDirection({ older, newer }: { older: Version; newer: Version }) {
  const { t, i18n } = useTranslation();
  const time = (version: Version) => formatDateTime(version.createdAt, i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" });
  return <div className="snapshot-diff-direction" role="group" aria-label={t("history.snapshotDiff.direction")}>
    <div className="snapshot-diff-version" data-role="older">
      <span className="snapshot-diff-version-label"><FileClock size={14} aria-hidden />{t("history.snapshotDiff.older")}</span>
      <strong>{older.label}</strong><time dateTime={older.createdAt}>{time(older)}</time>
    </div>
    <ArrowRight className="snapshot-diff-arrow" size={17} aria-hidden />
    <div className="snapshot-diff-version" data-role="newer">
      <span className="snapshot-diff-version-label"><FileText size={14} aria-hidden />{t("history.snapshotDiff.newer")}</span>
      <strong>{newer.label}</strong><time dateTime={newer.createdAt}>{time(newer)}</time>
    </div>
  </div>;
}
