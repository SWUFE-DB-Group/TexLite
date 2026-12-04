import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowRight, Download, FileClock, FileDiff, FileText, LoaderCircle } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { api, ApiError, apiPdf, isAbortError } from "./api";
import { formatDateTime } from "./dateTime";
import { Modal } from "./Dialog";
import { errorMessage } from "./errors";
import { InfoPopover } from "./InfoPopover";
import { loadPdfPreview } from "./workspacePreload";
import type { HistoryPage, HistoryVersion } from "../shared/historyProtocol";
import { defaultSnapshotDiffStyle, isSnapshotDiffStyle, snapshotDiffStyles, type SnapshotDiffStyle } from "../shared/snapshotDiff";

const PdfPreview = lazy(() => loadPdfPreview().then(({ PdfPreview }) => ({ default: PdfPreview })));
const ignoreViewport = () => {};

export function SnapshotDiffDialog({ open, projectId, anchor, onClose, onCloseAutoFocus }: {
  open: boolean;
  projectId: string;
  anchor: HistoryVersion;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t, i18n } = useTranslation();
  const [versions, setVersions] = useState<HistoryVersion[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [style, setStyle] = useState<SnapshotDiffStyle>(defaultSnapshotDiffStyle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; log: string } | null>(null);
  const [pdfUrl, setPdfUrl] = useState("");
  const listing = useRef<AbortController | null>(null);
  const generation = useRef<AbortController | null>(null);
  const selected = versions.find((version) => version.id === selectedId);
  const anchorIndex = versions.findIndex(({ id }) => id === anchor.id);
  const selectedIndex = versions.findIndex(({ id }) => id === selectedId);
  const anchorIsOlder = selected && (anchor.createdAt < selected.createdAt
    || (anchor.createdAt === selected.createdAt && (anchorIndex < 0 || anchorIndex > selectedIndex)));
  const pair = selected ? (anchorIsOlder ? [anchor, selected] : [selected, anchor]) as [HistoryVersion, HistoryVersion] : null;

  const load = async (before?: string) => {
    const controller = new AbortController();
    listing.current?.abort();
    listing.current = controller;
    setListError("");
    setLoading(true);
    const params = new URLSearchParams({ namedOnly: "1", limit: "100" });
    if (before) params.set("before", before);
    try {
      const result = await api<HistoryPage>(`/api/projects/${projectId}/history?${params}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setVersions((current) => before
        ? [...current, ...result.versions.filter((version) => !current.some(({ id }) => id === version.id))]
        : result.versions);
      setNextCursor(result.nextCursor);
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason)) setListError(errorMessage(reason));
    } finally {
      if (listing.current === controller && !controller.signal.aborted) {
        listing.current = null;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    void load();
    return () => { listing.current?.abort(); generation.current?.abort(); };
  }, [open, projectId]);
  useEffect(() => {
    if (!pdfUrl) return;
    return () => {
      URL.revokeObjectURL(pdfUrl);
      void loadPdfPreview().then(({ evictPdfDocument }) => evictPdfDocument(pdfUrl, "full"), () => {});
    };
  }, [pdfUrl]);

  const generate = async () => {
    if (!pair || generation.current) return;
    const [older, newer] = pair;
    const controller = new AbortController();
    generation.current = controller;
    setError(null);
    setPdfUrl("");
    setBusy(true);
    try {
      const pdf = await apiPdf(`/api/projects/${projectId}/history/diff-pdf`, {
        method: "POST", signal: controller.signal,
        body: JSON.stringify({ olderId: older.id, newerId: newer.id, olderHash: older.snapshotHash, newerHash: newer.snapshotHash, style })
      });
      if (!controller.signal.aborted) setPdfUrl(URL.createObjectURL(pdf));
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) return;
      const body = reason instanceof ApiError ? reason.body : null;
      const log = body && typeof body === "object" && "log" in body && typeof body.log === "string" ? body.log : "";
      setError({ message: errorMessage(reason), log });
    } finally {
      if (generation.current === controller) {
        generation.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  };
  const cancel = () => {
    generation.current?.abort();
    generation.current = null;
    setBusy(false);
  };
  const resetResult = () => { setPdfUrl(""); setError(null); };
  const formatVersionTime = (version: HistoryVersion) => formatDateTime(
    version.createdAt, i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" });
  const formatVersion = (version: HistoryVersion) => `${version.label} · ${formatVersionTime(version)}`;
  const candidates = versions.filter((version) => version.id !== anchor.id && version.label);

  return <Modal open={open} variant="drawer" className="snapshot-diff-dialog" title={t("history.snapshotDiff.title")}
    description={<><Trans i18nKey="history.snapshotDiff.description" components={{ tool: <code className="snapshot-diff-tool" /> }} />{" "}
      <InfoPopover className="snapshot-diff-info" label={t("history.snapshotDiff.imageInfoLabel")}
        content={t("history.snapshotDiff.imageInfo")} side="bottom" />
    </>} onOpenChange={(next) => { if (!next) onClose(); }} onCloseAutoFocus={onCloseAutoFocus}
    footer={<>
      <button type="button" onClick={onClose}>{t("common.close")}</button>
      {busy ? <button type="button" onClick={cancel}>{t("common.cancel")}</button>
        : <button type="button" className="primary" disabled={!pair} onClick={() => void generate()}><FileDiff size={15} aria-hidden />{t("history.snapshotDiff.generate")}</button>}
    </>}>
    <div className="snapshot-diff-form">
      <div aria-live="polite">
        {pair ? <div className="snapshot-diff-direction" role="group" aria-label={t("history.snapshotDiff.direction")}>
          <div className="snapshot-diff-version" data-role="older">
            <span className="snapshot-diff-version-label"><FileClock size={14} aria-hidden />{t("history.snapshotDiff.older")}</span>
            <strong>{pair[0].label}</strong>
            <time dateTime={pair[0].createdAt}>{formatVersionTime(pair[0])}</time>
          </div>
          <ArrowRight className="snapshot-diff-arrow" size={20} aria-hidden />
          <div className="snapshot-diff-version" data-role="newer">
            <span className="snapshot-diff-version-label"><FileText size={14} aria-hidden />{t("history.snapshotDiff.newer")}</span>
            <strong>{pair[1].label}</strong>
            <time dateTime={pair[1].createdAt}>{formatVersionTime(pair[1])}</time>
          </div>
        </div> : <p className="snapshot-diff-anchor"><strong>{t("history.snapshotDiff.selected")}</strong> {formatVersion(anchor)}</p>}
      </div>
      <div className="snapshot-diff-settings">
        <label className="form-field">{t("history.snapshotDiff.other")}
          <select value={selectedId} disabled={busy || candidates.length === 0} onChange={(event) => { setSelectedId(event.target.value); resetResult(); }}>
            <option value="">{t("history.snapshotDiff.choose")}</option>
            {candidates.map((version) => <option key={version.id} value={version.id}>{formatVersion(version)}</option>)}
          </select>
        </label>
        <label className="form-field">{t("history.snapshotDiff.style")}
          <select value={style} disabled={busy} onChange={(event) => {
            if (isSnapshotDiffStyle(event.target.value)) { setStyle(event.target.value); resetResult(); }
          }}>
            {snapshotDiffStyles.map((option) => <option value={option} key={option}>{t(`history.snapshotDiff.styles.${option}`)}</option>)}
          </select>
        </label>
      </div>
      {loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {listError && <p className="error" role="alert">{listError}</p>}
      {!loading && !listError && !nextCursor && candidates.length === 0 && <p className="muted">{t("history.snapshotDiff.noOther")}</p>}
      {(nextCursor || listError) && <button type="button" className="snapshot-diff-more" disabled={busy || loading}
        onClick={() => void load(nextCursor ?? undefined)}>{t(listError ? "common.retry" : "history.loadOlder")}</button>}
      {busy && <div className="git-loading" role="status"><LoaderCircle className="spin" size={16} aria-hidden />{t("history.snapshotDiff.generating")}</div>}
      {error && <div className="snapshot-diff-error">
        <p className="error" role="alert">{error.message}</p>
        {error.log && <details><summary>{t("history.snapshotDiff.log")}</summary><pre className="git-diff">{error.log}</pre></details>}
      </div>}
      {pdfUrl && <>
        <a className="snapshot-diff-download" href={pdfUrl} download="snapshot-diff.pdf"><Download size={15} aria-hidden />{t("history.snapshotDiff.download")}</a>
        <div className="snapshot-diff-preview">
          <Suspense fallback={<div className="pdf-loading-state" role="status">{t("editor.loadingPdf")}</div>}>
            <PdfPreview url={pdfUrl} loadingMode="full" target={null} onViewportLocation={ignoreViewport} />
          </Suspense>
        </div>
      </>}
    </div>
  </Modal>;
}
