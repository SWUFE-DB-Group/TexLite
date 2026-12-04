import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Download, FileClock, FileDiff, FileText, LoaderCircle } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { ApiError, apiPdf, isAbortError } from "./api";
import { formatDateTime } from "./dateTime";
import { Modal } from "./Dialog";
import { errorMessage } from "./errors";
import { InfoPopover } from "./InfoPopover";
import { loadPdfPreview } from "./workspacePreload";
import { defaultSnapshotDiffStyle, isSnapshotDiffStyle, snapshotDiffStyles, type SnapshotDiffStyle } from "../shared/snapshotDiff";

const PdfPreview = lazy(() => loadPdfPreview().then(({ PdfPreview }) => ({ default: PdfPreview })));
const ignoreViewport = () => {};

export function DifferencePdfDrawer({ open, endpoint, filename, descriptionKey, infoLabel, info, pair, onClose, onCloseAutoFocus, children }: {
  open: boolean;
  endpoint: string;
  filename: string;
  descriptionKey: "history.snapshotDiff.description" | "git.diffPdf.description";
  infoLabel: string;
  info: string;
  pair: Record<string, unknown> | null;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  children: (state: { busy: boolean; styleSelect: ReactNode }) => ReactNode;
}) {
  const { t } = useTranslation();
  const [style, setStyle] = useState<SnapshotDiffStyle>(defaultSnapshotDiffStyle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; log: string } | null>(null);
  const [pdfUrl, setPdfUrl] = useState("");
  const generation = useRef<AbortController | null>(null);
  const body = pair ? JSON.stringify({ ...pair, style }) : null;

  useEffect(() => () => { generation.current?.abort(); generation.current = null; }, [open, endpoint]);
  useEffect(() => { setPdfUrl(""); setError(null); }, [body]);
  useEffect(() => {
    if (!pdfUrl) return;
    return () => {
      URL.revokeObjectURL(pdfUrl);
      void loadPdfPreview().then(({ evictPdfDocument }) => evictPdfDocument(pdfUrl, "full"), () => {});
    };
  }, [pdfUrl]);

  const generate = async () => {
    if (!body || generation.current) return;
    const controller = new AbortController();
    generation.current = controller;
    setError(null);
    setPdfUrl("");
    setBusy(true);
    try {
      const pdf = await apiPdf(endpoint, { method: "POST", signal: controller.signal, body });
      if (!controller.signal.aborted) setPdfUrl(URL.createObjectURL(pdf));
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
    description={<><Trans i18nKey={descriptionKey} components={{ tool: <code className="snapshot-diff-tool" /> }} />{" "}
      <InfoPopover className="snapshot-diff-info" label={infoLabel} content={info} side="bottom" />
    </>} onOpenChange={(next) => { if (!next) close(); }} onCloseAutoFocus={onCloseAutoFocus}
    footer={<>
      <button type="button" onClick={close}>{t("common.close")}</button>
      {busy ? <button type="button" onClick={cancel}>{t("common.cancel")}</button>
        : <button type="button" className="primary" disabled={!body} onClick={() => void generate()}><FileDiff size={15} aria-hidden />{t("history.snapshotDiff.generate")}</button>}
    </>}>
    <div className="snapshot-diff-form">
      {children({ busy, styleSelect: <label className="form-field">{t("history.snapshotDiff.style")}
        <select value={style} disabled={busy} onChange={(event) => {
          if (isSnapshotDiffStyle(event.target.value)) setStyle(event.target.value);
        }}>
          {snapshotDiffStyles.map((option) => <option value={option} key={option}>{t(`history.snapshotDiff.styles.${option}`)}</option>)}
        </select>
      </label> })}
      {busy && <div className="git-loading" role="status"><LoaderCircle className="spin" size={16} aria-hidden />{t("history.snapshotDiff.generating")}</div>}
      {error && <div className="snapshot-diff-error">
        <p className="error" role="alert">{error.message}</p>
        {error.log && <details><summary>{t("history.snapshotDiff.log")}</summary><pre className="git-diff">{error.log}</pre></details>}
      </div>}
      {pdfUrl && <>
        <a className="snapshot-diff-download" href={pdfUrl} download={filename}><Download size={15} aria-hidden />{t("history.snapshotDiff.download")}</a>
        <div className="snapshot-diff-preview">
          <Suspense fallback={<div className="pdf-loading-state" role="status">{t("editor.loadingPdf")}</div>}>
            <PdfPreview url={pdfUrl} loadingMode="full" target={null} onViewportLocation={ignoreViewport} />
          </Suspense>
        </div>
      </>}
    </div>
  </Modal>;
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
