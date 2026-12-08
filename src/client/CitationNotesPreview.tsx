import { useRef } from "react";
import { NotebookPen } from "lucide-react";
import { useTranslation } from "react-i18next";
import MarkdownContent from "./MarkdownContent";
import { MarkdownOutline } from "./workspace/MarkdownOutline";

/** Shared by the unsaved preview and saved notes. Never interpret raw HTML. */
export default function CitationNotesPreview({ notes, readerFontSize }: { notes: string; readerFontSize?: number }) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const reader = readerFontSize !== undefined;
  const preview = notes.trim() ? <MarkdownContent className="citation-notes-markdown" source={notes} sourceLines={reader} />
    : <div className="citation-notes-empty"><NotebookPen size={26} aria-hidden /><p>{t("citationNotes.empty")}</p></div>;
  if (!reader) return preview;
  return <div className="markdown-preview-frame">
    <div ref={scroller} className="markdown-preview citation-notes-reader-scroll" style={{ fontSize: readerFontSize }} role="region" aria-label={t("citationNotes.tab")} tabIndex={0}>{preview}</div>
    <MarkdownOutline scroller={scroller} source={notes} />
  </div>;
}
