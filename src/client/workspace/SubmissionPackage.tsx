import { useEffect, useRef, useState } from "react";
import { ChevronRight, Download, LoaderCircle, Package } from "lucide-react";
import { useTranslation } from "react-i18next";
import { apiDownload, isAbortError } from "../api";
import { errorMessage } from "../errors";
import { InfoPopover } from "../InfoPopover";
import type { SubmissionPackagePreview } from "../../shared/submissionPackage";

export function SubmissionPackage({ projectId, mainFile, available }: {
  projectId: string; mainFile: string; available?: SubmissionPackagePreview | null;
}) {
  const { t } = useTranslation();
  const [includeBbl, setIncludeBbl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [prepared, setPrepared] = useState<{ url: string; filename: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const archiveUrl = useRef<string | null>(null);
  const hasBbl = Boolean(available?.bblPaths.length);
  const files = available ? [...available.sources, ...(includeBbl ? available.bblPaths : [])] : [];
  useEffect(() => () => {
    request.current?.abort();
    if (archiveUrl.current) URL.revokeObjectURL(archiveUrl.current);
  }, []);

  const changeIncludeBbl = (checked: boolean) => {
    if (request.current) return;
    if (archiveUrl.current) URL.revokeObjectURL(archiveUrl.current);
    archiveUrl.current = null;
    setPrepared(null);
    setError("");
    setIncludeBbl(checked);
  };

  const prepare = async () => {
    if (!available || request.current || archiveUrl.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setBusy(true);
    try {
      const query = new URLSearchParams({ mainFile, run: available.runId, includeBbl: includeBbl && hasBbl ? "1" : "0" });
      const { blob, filename } = await apiDownload(`/api/projects/${projectId}/compile/submission?${query}`, "application/zip", { signal: controller.signal });
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      archiveUrl.current = url;
      setPrepared({ url, filename: filename ?? "submission.zip" });
    } catch (reason) {
      if (!controller.signal.aborted && !isAbortError(reason)) setError(errorMessage(reason));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <section className="artifact-submission" aria-label={t("editor.submission.title")}>
    <div className="artifact-submission-heading"><strong>{t("editor.submission.title")}</strong>
      <InfoPopover content={t("editor.submission.help")} side="bottom" />
    </div>
    <div className="artifact-submission-actions">
      <label><input type="checkbox" checked={includeBbl} disabled={busy || !hasBbl}
        title={available && !hasBbl ? t("editor.submission.noBbl") : undefined} onChange={(event) => changeIncludeBbl(event.target.checked)} />
        {t("editor.submission.includeBbl")}</label>
      <button type="button" className="artifact-submission-button artifact-submission-prepare" onClick={() => void prepare()} disabled={!available || busy || Boolean(prepared)}>
        {busy ? <LoaderCircle className="spin" size={14} aria-hidden /> : <Package size={14} aria-hidden />}
        <span aria-live="polite">{t(busy ? "editor.submission.preparing" : "editor.submission.prepare")}</span>
      </button>
      {prepared ? <a className="artifact-submission-button artifact-submission-download" href={prepared.url} download={prepared.filename}>
        <Download size={14} aria-hidden />{t("editor.submission.download")}
      </a> : <button type="button" className="artifact-submission-button artifact-submission-download" disabled>
        <Download size={14} aria-hidden />{t("editor.submission.download")}
      </button>}
    </div>
    <span className="sr-only" role="status">{prepared ? t("editor.submission.ready") : ""}</span>
    {available && <details className="artifact-submission-files">
      <summary><ChevronRight size={14} aria-hidden />{t("editor.submission.files", { count: files.length })}</summary>
      <ul tabIndex={0} aria-label={t("editor.submission.files", { count: files.length })}>{files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>
    </details>}
    {!available && <p className="muted">{t("editor.submission.unavailable")}</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
