import { useId, useLayoutEffect, useRef } from "react";
import { LoaderCircle, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "./inlineDeleteConfirmation.css";

export function InlineDeleteConfirmation({ description, error, busy, pending, onCancel, onConfirm }: {
  description: string; error: string; busy: boolean; pending: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const promptId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  // Focus the safe action and bring the prompt into view in a scrolling list.
  useLayoutEffect(() => { cancel.current?.focus(); }, []);
  return <div className="inline-delete-confirmation" role="group" aria-labelledby={promptId}>
    <p id={promptId}>{description}</p>
    <div className="inline-delete-actions">
      <button type="button" className="dialog-action-button" ref={cancel} disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
      <button type="button" className="dialog-action-button inline-delete-confirm" disabled={busy}
        aria-busy={pending} onClick={onConfirm}>
        {pending ? <LoaderCircle aria-hidden className="spin" size={14} /> : <Trash2 aria-hidden size={14} />}
        {t("common.confirmDelete")}
      </button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
