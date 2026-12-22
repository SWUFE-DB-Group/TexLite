import type { TFunction } from "i18next";
import { useMemo } from "react";
import { Check, Import } from "lucide-react";
import { CitationEntryMenu } from "./CitationEntryMenu";
import { SaveButton } from "./SaveButton";
import { citationAuthorLabels, formatCitationAuthors } from "./citationAuthors";
import { bibtexDisplayText } from "../shared/bibtexText";
import { citationDisplayMetadata, type ParsedCitationEntry } from "./citationLibrary";
import type { CitationLibraryEntry } from "./types";
import { TagMarquee } from "./TagMarquee";

/** Entry presentation is shared; project workflows omit all management controls. */
export function CitationCard({ entry, selected, alreadyInFile, saved, saving, saveFeedback, saveDisabled, saveHint, importDisabled, importHint, deleting, manage = true, onSave, onImport, onEdit, onTags, onCollections, onNotes, notesExpanded, notesRegionId, onDelete, t }: {
  entry: ParsedCitationEntry | CitationLibraryEntry;
  selected?: boolean;
  alreadyInFile?: boolean;
  saved?: boolean;
  saving?: boolean;
  saveFeedback?: string;
  saveDisabled?: boolean;
  saveHint?: string;
  importDisabled?: boolean;
  importHint?: string;
  deleting?: boolean;
  manage?: boolean;
  onSave?: () => void;
  onImport?: () => void | Promise<void>;
  onEdit?: () => void;
  onTags?: () => void;
  onCollections?: () => void;
  onNotes?: () => void;
  notesExpanded?: boolean;
  notesRegionId?: string;
  onDelete?: () => void;
  t: TFunction;
}) {
  const libraryEntry = "id" in entry ? entry as CitationLibraryEntry : null;
  // Stored fields are TeX as written; show readable text.
  const { venue, year } = useMemo(() => {
    const metadata = citationDisplayMetadata({ venue: entry.venue, year: entry.year, bibtex: entry.bibtex });
    return { venue: metadata.venue && bibtexDisplayText(metadata.venue), year: metadata.year };
  }, [entry.venue, entry.year, entry.bibtex]);
  const title = useMemo(() => (entry.title && bibtexDisplayText(entry.title)) || t("citationLibrary.untitled"), [entry.title, t]);
  const authors = useMemo(() => entry.authors ? formatCitationAuthors(entry.authors, citationAuthorLabels(t)) : t("citationLibrary.authorUnknown"), [entry.authors, t]);
  const saveLabel = t("citationLibrary.save");
  const saveTooltip = saving ? t("citationLibrary.saving") : saveFeedback || (saveHint ? `${saveLabel} · ${saveHint}` : saveLabel);
  const importTooltip = alreadyInFile ? t("citationErrors.alreadyInFile", { key: entry.citationKey }) : importHint || t("citationLibrary.importToFile");
  return <article className={`citation-entry-card${selected ? " selected" : ""}${alreadyInFile ? " already-in-file" : ""}`}
    title={alreadyInFile ? t("citationErrors.alreadyInFile", { key: entry.citationKey }) : undefined}
    onDoubleClick={manage && libraryEntry && onNotes ? (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(".citation-entry-actions")) return;
      onNotes();
    } : undefined}>
    <div className="citation-entry-main">
      <div className="citation-entry-heading"><code>{entry.citationKey}</code><span>@{entry.entryType}</span>{venue && <span className="citation-entry-venue" title={venue}>{venue}</span>}{saved && <em><Check size={11} />{t("citationLibrary.savedLabel")}</em>}</div>
      <strong title={title}>{title}</strong>
      <p>{authors}{year && <span> · {year}</span>}</p>
      {manage && libraryEntry && libraryEntry.tags.length > 0 && <TagMarquee className="citation-entry-tags" focusable>{libraryEntry.tags.map((tag) => <span className={`citation-tag-pill tag-${tag.color}`} key={tag.id}><span className="citation-tag-dot" aria-hidden="true" />{tag.name}</span>)}</TagMarquee>}
    </div>
    <div className="citation-entry-actions">
      {onSave && <SaveButton iconSize={15} iconOnly={!manage}
        className={!manage ? "citation-icon-action" : undefined} aria-label={saveLabel} data-tooltip={saveTooltip}
        saving={saving} disabled={saveDisabled} feedback={saveFeedback} onClick={onSave}>{t(saving ? "citationLibrary.saving" : "citationLibrary.save")}</SaveButton>}
      {onImport && <button type="button" className={!manage ? "citation-icon-action" : undefined} aria-label={t("citationLibrary.import")} disabled={importDisabled || alreadyInFile} data-tooltip={importTooltip}
        onClick={() => void onImport()}>{alreadyInFile ? <Check size={15} aria-hidden /> : <Import size={15} aria-hidden />}<span className={!manage ? "sr-only" : undefined}>{t("citationLibrary.import")}</span></button>}
      {manage && <CitationEntryMenu citationKey={entry.citationKey} bibtex={entry.bibtex} deleting={deleting} onTags={libraryEntry ? onTags : undefined} onCollections={libraryEntry ? onCollections : undefined} onNotes={libraryEntry ? onNotes : undefined} notesExpanded={notesExpanded} notesRegionId={notesRegionId} onEdit={libraryEntry ? onEdit : undefined} onDelete={libraryEntry ? onDelete : undefined} />}
    </div>
  </article>;
}
