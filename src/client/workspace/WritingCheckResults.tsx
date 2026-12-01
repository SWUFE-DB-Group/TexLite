import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, SpellCheck2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { WritingCheckOverview } from "../writingIssues";

export function WritingCheckResults({ checks }: { checks: WritingCheckOverview }) {
  const { t } = useTranslation();
  const { summary, statuses, index, currentIssue, jumpToIssue } = checks;
  const incomplete = ([["Harper", statuses.harper], ["ChkTeX", statuses.chktex]] as const)
    .filter(([, status]) => status === "checking" || status === "failed");
  const total = summary?.total ?? 0;
  if (!summary && !incomplete.length) return null;
  const position = index < 0 ? `—/${total}` : t("projectSettings.spellCheckPosition", { current: index + 1, total });
  const locateLabel = t("projectSettings.spellCheckLocateCurrent");

  const navigation = [
    { label: "spellCheckFirst", icon: ChevronsLeft, target: 0, disabled: index === 0 },
    { label: "spellCheckPrevious", icon: ChevronLeft, target: index - 1, disabled: index <= 0 },
    { label: "spellCheckNext", icon: ChevronRight, target: index + 1, disabled: index >= total - 1 },
    { label: "spellCheckLast", icon: ChevronsRight, target: total - 1, disabled: index >= total - 1 }
  ];
  const button = ({ label, icon: Icon, target, disabled }: typeof navigation[number]) => {
    const name = t(`projectSettings.${label}`);
    return <button key={label} type="button" title={name} aria-label={name} disabled={disabled}
      onClick={() => jumpToIssue(target)}><Icon size={14} aria-hidden /></button>;
  };
  return <div className="writing-check-overview" role="status" aria-live="polite">
    {summary && <div className={`spell-check-result${total ? " has-issues" : ""}`}>
      <SpellCheck2 size={14} aria-hidden />
      <span>{total ? t("projectSettings.writingIssues", { count: total, uniqueCount: summary.unique })
        : incomplete.length ? t("projectSettings.noIssuesFromCompletedChecks") : t("chktex.noIssues")}</span>
      {total > 0 && <span className="spell-check-controls">
        {navigation.slice(0, 2).map(button)}
        {index < 0 ? <span className="spell-check-position">{position}</span>
          : <button type="button" className="spell-check-position" title={locateLabel} aria-label={`${locateLabel} · ${position}`}
            onClick={() => jumpToIssue(index)}>{position}</button>}
        {navigation.slice(2).map(button)}
      </span>}
    </div>}
    {currentIssue && <div className="writing-check-detail">{currentIssue.message}</div>}
    {incomplete.map(([tool, status]) => <div key={tool} className={`writing-check-detail${status === "failed" ? " failed" : ""}`}>
      {t(status === "failed" ? "projectSettings.writingCheckFailed" : "projectSettings.writingCheckPending", { tool })}
    </div>)}
  </div>;
}
