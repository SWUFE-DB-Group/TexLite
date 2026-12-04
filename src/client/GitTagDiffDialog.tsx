import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Tag } from "lucide-react";
import { formatDateTime } from "./dateTime";
import { DifferencePdfDirection, DifferencePdfDrawer, DifferencePdfFieldLabel } from "./DifferencePdfDrawer";
import { hasComparableGitTags, type GitTagVersion } from "../shared/gitProtocol";

export function GitTagDiffDialog({ open, projectId, tags, listError, onRetry, onClose, onCloseAutoFocus }: {
  open: boolean;
  projectId: string;
  tags: readonly GitTagVersion[] | null;
  listError: string;
  onRetry: () => void;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t, i18n } = useTranslation();
  const [selectionA, setSelectionA] = useState<GitTagVersion>();
  const [selectionB, setSelectionB] = useState<GitTagVersion>();
  const versions = tags ?? [];
  const a = versions.findIndex(({ name, sha }) => name === selectionA?.name && sha === selectionA.sha);
  const b = versions.findIndex(({ name, sha }) => name === selectionB?.name && sha === selectionB.sha);
  const tagA = versions[a];
  const tagB = versions[b];
  // The server lists tags from newest to oldest, including timestamp ties.
  const [newer, older] = a < b ? [tagA, tagB] : [tagB, tagA];
  const canCompare = hasComparableGitTags(versions);

  const option = (tag: GitTagVersion) => `${tag.name} · ${formatDateTime(
    tag.committedAt, i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" })}`;
  const pair = tagA && tagB && tagA.sha !== tagB.sha
    ? { tagA: { name: tagA.name, sha: tagA.sha }, tagB: { name: tagB.name, sha: tagB.sha } } : null;
  return <DifferencePdfDrawer open={open} endpoint={`/api/projects/${projectId}/git/diff-pdf`}
    descriptionKey="git.diffPdf.description" infoLabel={t("git.diffPdf.infoLabel")} info={t("git.diffPdf.info")}
    pair={pair} onClose={onClose} onCloseAutoFocus={onCloseAutoFocus}>
    {({ busy }) => <>
      <div className="snapshot-diff-settings">
        <label className="form-field">
          <DifferencePdfFieldLabel icon={Tag}>{t("git.diffPdf.tagA")}</DifferencePdfFieldLabel>
          <select value={tagA?.name ?? ""} disabled={busy || !canCompare} onChange={(event) => setSelectionA(versions.find(({ name }) => name === event.target.value))}>
            <option value="">{t("git.diffPdf.chooseTag")}</option>
            {versions.filter(({ sha }) => sha !== tagB?.sha).map((tag) => <option key={tag.name} value={tag.name}>{option(tag)}</option>)}
          </select>
        </label>
        <label className="form-field">
          <DifferencePdfFieldLabel icon={Tag}>{t("git.diffPdf.tagB")}</DifferencePdfFieldLabel>
          <select value={tagB?.name ?? ""} disabled={busy || !canCompare} onChange={(event) => setSelectionB(versions.find(({ name }) => name === event.target.value))}>
            <option value="">{t("git.diffPdf.chooseTag")}</option>
            {versions.filter(({ sha }) => sha !== tagA?.sha).map((tag) => <option key={tag.name} value={tag.name}>{option(tag)}</option>)}
          </select>
        </label>
      </div>
      <div className="snapshot-diff-order" aria-live="polite">
        {pair && older && newer && <DifferencePdfDirection older={{ label: older.name, createdAt: older.committedAt }} newer={{ label: newer.name, createdAt: newer.committedAt }} />}
      </div>
      {!tags && !listError && <p className="muted" role="status">{t("common.loading")}</p>}
      {listError && <><p className="error" role="alert">{listError}</p><button className="snapshot-diff-more" type="button" onClick={onRetry}>{t("common.retry")}</button></>}
      {tags && !canCompare && <p className="muted">{t("git.diffPdf.notEnoughTags")}</p>}
    </>}
  </DifferencePdfDrawer>;
}
