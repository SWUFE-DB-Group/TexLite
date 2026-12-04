import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileClock } from "lucide-react";
import { api, isAbortError } from "./api";
import { formatDateTime } from "./dateTime";
import { DifferencePdfDirection, DifferencePdfDrawer, DifferencePdfFieldLabel } from "./DifferencePdfDrawer";
import { errorMessage } from "./errors";
import type { HistoryPage, HistoryVersion } from "../shared/historyProtocol";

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
  const listing = useRef<AbortController | null>(null);
  const selected = versions.find((version) => version.id === selectedId);
  const anchorIndex = versions.findIndex(({ id }) => id === anchor.id);
  const selectedIndex = versions.findIndex(({ id }) => id === selectedId);
  const anchorIsOlder = selected && (anchor.createdAt < selected.createdAt
    || (anchor.createdAt === selected.createdAt && (anchorIndex < 0 || anchorIndex > selectedIndex)));
  const older = selected ? anchorIsOlder ? anchor : selected : null;
  const newer = selected ? anchorIsOlder ? selected : anchor : null;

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
    return () => listing.current?.abort();
  }, [open, projectId]);

  const formatVersion = (version: HistoryVersion) => `${version.label} · ${formatDateTime(
    version.createdAt, i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" })}`;
  const candidates = versions.filter((version) => version.id !== anchor.id && version.label);
  const pair = older && newer ? { olderId: older.id, newerId: newer.id, olderHash: older.snapshotHash, newerHash: newer.snapshotHash } : null;
  return <DifferencePdfDrawer open={open} endpoint={`/api/projects/${projectId}/history/diff-pdf`}
    descriptionKey="history.snapshotDiff.description" infoLabel={t("history.snapshotDiff.imageInfoLabel")} info={t("history.snapshotDiff.imageInfo")}
    pair={pair} onClose={onClose} onCloseAutoFocus={onCloseAutoFocus}>
    {({ busy }) => <>
      <label className="form-field">
        <DifferencePdfFieldLabel icon={FileClock}>{t("history.snapshotDiff.other")}</DifferencePdfFieldLabel>
        <select value={selectedId} disabled={busy || candidates.length === 0} onChange={(event) => setSelectedId(event.target.value)}>
          <option value="">{t("history.snapshotDiff.choose")}</option>
          {candidates.map((version) => <option key={version.id} value={version.id}>{formatVersion(version)}</option>)}
        </select>
      </label>
      <div className="snapshot-diff-order" aria-live="polite">
        {older && newer ? <DifferencePdfDirection older={{ label: older.label ?? "", createdAt: older.createdAt }} newer={{ label: newer.label ?? "", createdAt: newer.createdAt }} />
          : <p className="snapshot-diff-anchor"><strong>{t("history.snapshotDiff.selected")}</strong> {formatVersion(anchor)}</p>}
      </div>
      {loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {listError && <p className="error" role="alert">{listError}</p>}
      {!loading && !listError && !nextCursor && candidates.length === 0 && <p className="muted">{t("history.snapshotDiff.noOther")}</p>}
      {(nextCursor || listError) && <button type="button" className="snapshot-diff-more" disabled={busy || loading}
        onClick={() => void load(nextCursor ?? undefined)}>{t(listError ? "common.retry" : "history.loadOlder")}</button>}
    </>}
  </DifferencePdfDrawer>;
}
