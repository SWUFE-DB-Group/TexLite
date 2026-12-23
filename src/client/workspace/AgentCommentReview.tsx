import { useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowUpRight, Check, ChevronDown, FileText, FolderOpen, ListTree, LoaderCircle, LockKeyhole, Sparkles, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { agentReviewFocus, agentReviewLanguages, agentReviewNoteLimit, defaultAgentReviewLanguage, isAgentReviewLanguage, type AgentReviewDraft, type AgentReviewFocus, type AgentReviewLanguage, type AgentReviewOptions, type AgentReviewScope, type AgentReviewSection } from "../../shared/agentCommentReview";
import { AGENT_LABELS, type AgentId } from "../../shared/agentProtocol";
import { appLocale } from "../../shared/locales";
import { AgentIcon } from "../agents/AgentIcon";
import { AgentSelect } from "../agents/AgentSelect";
import type { AgentCommentReviewController } from "../agents/useAgentCommentReview";
import { scopedStorageKey } from "../basePath";
import { readStorage, writeStorage } from "../browserStorage";
import { ScrollablePickerMenu } from "../ScrollablePickerMenu";
import "./agentCommentReview.css";

const reviewLanguages = Object.keys(agentReviewLanguages).filter(isAgentReviewLanguage);
type ReviewScopeKind = AgentReviewScope["kind"];
const reviewScopes = {
  file: { Icon: FileText, label: "agents.sourceReviewFile" },
  section: { Icon: ListTree, label: "agents.sourceReviewSection" },
  project: { Icon: FolderOpen, label: "agents.sourceReviewProject" }
} as const;

function ReviewScopeSelect({ file, value, onChange }: {
  file: AgentReviewOptions["file"] | undefined; value: ReviewScopeKind; onChange: (scope: ReviewScopeKind) => void;
}) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const label = t("agents.sourceReviewScope");
  const { Icon, label: selectedLabel } = reviewScopes[value];
  const selected = t(selectedLabel);
  return <div className="agent-comment-review-picker-field">
    <span>{label}</span>
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button ref={setTrigger} className="review-scope-select" type="button" aria-label={`${label}: ${selected}`}>
          <Icon size={14} aria-hidden />
          <span className="review-picker-title" title={selected}>{selected}</span>
          <ChevronDown size={13} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <ScrollablePickerMenu trigger={trigger} className="review-picker-options review-scope-options">
        <DropdownMenu.RadioGroup value={value} aria-label={label}>
          {(["file", "section", "project"] as const).map(scope => {
            const { Icon: ScopeIcon, label: scopeLabel } = reviewScopes[scope];
            const title = t(scopeLabel);
            return <DropdownMenu.RadioItem key={scope} value={scope} textValue={title} className="review-scope-option"
              disabled={scope === "file" ? !file : scope === "section" && !file?.sections.length} onSelect={() => onChange(scope)}>
              <ScopeIcon size={14} aria-hidden />
              <span className="review-picker-title" title={title}>{title}</span>
              <span className="review-picker-check">
                <DropdownMenu.ItemIndicator><Check size={13} aria-hidden /></DropdownMenu.ItemIndicator>
              </span>
            </DropdownMenu.RadioItem>;
          })}
        </DropdownMenu.RadioGroup>
      </ScrollablePickerMenu>
    </DropdownMenu.Root>
  </div>;
}

function ReviewSectionSelect({ file, value, onChange }: { file: AgentReviewOptions["file"] | undefined;
  value: number | undefined; onChange: (from: number) => void }) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const label = t("agents.sourceReviewSection");
  const title = (section: AgentReviewSection) => section.kind === "abstract" ? t("agents.sourceReviewAbstract") : section.title || file?.path || "";
  const selected = file?.sections.find(section => section.from === value);
  const currentTitle = selected ? title(selected) : t("agents.sourceReviewChooseSection");
  return <div className="agent-comment-review-picker-field">
    <span>{label}</span>
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button ref={setTrigger} className="review-section-select" type="button" disabled={!file?.sections.length}
          aria-label={`${label}: ${currentTitle}${selected ? ` · ${selected.line}` : ""}`}>
          <span className="review-picker-title" title={currentTitle}>{currentTitle}</span>
          {selected && <small>{selected.line}</small>}
          <ChevronDown size={13} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <ScrollablePickerMenu trigger={trigger} className="review-picker-options review-section-options">
        <DropdownMenu.RadioGroup value={selected ? String(selected.from) : ""} aria-label={label} onValueChange={from => onChange(Number(from))}>
          {file?.sections.map(section => <DropdownMenu.RadioItem key={section.from} value={String(section.from)} textValue={title(section)}
            className="review-section-option" style={{ paddingInlineStart: 8 + Math.max(0, section.level - 1) * 8 }}>
            <span className="review-picker-title" title={title(section)}>{title(section)}</span>
            <small>{section.line}</small>
            <span className="review-picker-check">
              <DropdownMenu.ItemIndicator><Check size={13} aria-hidden /></DropdownMenu.ItemIndicator>
            </span>
          </DropdownMenu.RadioItem>)}
        </DropdownMenu.RadioGroup>
      </ScrollablePickerMenu>
    </DropdownMenu.Root>
  </div>;
}

function ReviewLanguageSelect({ value, onChange }: { value: AgentReviewLanguage; onChange: (language: AgentReviewLanguage) => void }) {
  const { t } = useTranslation();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const label = t("agents.sourceReviewLanguage");
  const [selectedName] = agentReviewLanguages[value];
  return <div className="agent-comment-review-picker-field">
    <span>{label}</span>
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button ref={setTrigger} className="review-language-select" type="button" aria-label={`${label}: ${selectedName}`}>
          <bdi className="review-picker-title" lang={value}>{selectedName}</bdi>
          <ChevronDown size={13} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <ScrollablePickerMenu trigger={trigger} className="review-picker-options">
        <DropdownMenu.RadioGroup value={value} aria-label={label}>
          {reviewLanguages.map(language => {
            const [name] = agentReviewLanguages[language];
            return <DropdownMenu.RadioItem key={language} value={language} textValue={name} className="review-language-option"
              onSelect={() => onChange(language)}>
              <bdi className="review-picker-title" lang={language}>{name}</bdi>
              <span className="review-picker-check">
                <DropdownMenu.ItemIndicator><Check size={13} aria-hidden /></DropdownMenu.ItemIndicator>
              </span>
            </DropdownMenu.RadioItem>;
          })}
        </DropdownMenu.RadioGroup>
      </ScrollablePickerMenu>
    </DropdownMenu.Root>
  </div>;
}

export function AgentCommentReview({ id, userId, controller, onJump }: { id: string; userId: string; controller: AgentCommentReviewController;
  onJump?: (draft: AgentReviewDraft) => void }) {
  const { t, i18n } = useTranslation();
  const [agentId, setAgent] = useState<AgentId | "">("");
  const [kind, setKind] = useState<ReviewScopeKind | null>(null);
  const [section, setSection] = useState<{ path: string; version: string; from: number } | null>(null);
  const [focus, setFocus] = useState<AgentReviewFocus[]>([]);
  const [note, setNote] = useState("");
  const languageKey = scopedStorageKey(`texlite-agent-comment-language:${encodeURIComponent(userId)}`);
  const [preferredLanguage, setPreferredLanguage] = useState(() => readStorage(languageKey));
  const language = isAgentReviewLanguage(preferredLanguage) ? preferredLanguage : defaultAgentReviewLanguage(appLocale(i18n.resolvedLanguage));
  const { options, result, running, error } = controller;
  const file = options?.value?.file;
  const choices = options?.value?.agents ?? [];
  const selectedAgent = agentId && choices.includes(agentId) ? agentId : choices[0];
  const selectedKind = kind ?? (file ? "file" : "project");
  const sectionMatches = section?.path === file?.path && section?.version === file?.version && file?.sections.some(item => item.from === section?.from);
  const scope: AgentReviewScope | null = selectedKind === "project" ? { kind: "project" }
    : selectedKind === "file" && file ? { kind: "file", path: file.path }
      : selectedKind === "section" && section && sectionMatches ? { kind: "section", ...section } : null;
  return <section className="agent-comment-review" id={id} aria-label={t("agents.sourceReview")}>
    <p className="agent-comment-review-private"><LockKeyhole size={13} aria-hidden />
      {result ? t("agents.opinionPrivate") : t("agents.sourceReviewHint")}
    </p>
    {result ? <>
      <header className="agent-comment-review-summary">
        <strong role="status"><AgentIcon agent={result.agentId} size={15} />{t("agents.sourceReviewResult", { agent: AGENT_LABELS[result.agentId], count: result.filesReviewed })}</strong>
        <button type="button" disabled={controller.inFlight} onClick={controller.restart}>{t("agents.sourceReviewAgain")}</button>
      </header>
      {result.partial && <p className="agent-comment-review-note">{t("agents.sourceReviewPartial")}</p>}
      {result.omittedDrafts > 0 && <p className="agent-comment-review-note">{t("agents.sourceReviewOmitted")}</p>}
      {result.drafts.length ? <ul className="agent-comment-review-drafts">
        {result.drafts.map(draft => {
          const state = controller.draftStates[draft.id];
          const location = t("agents.sourceReviewLocation", { path: draft.path, line: draft.line });
          return <li key={draft.id} className="agent-comment-review-draft">
            {onJump ? <button type="button" className="agent-comment-review-location" aria-label={t("agents.sourceReviewJump", { location })}
              onClick={() => onJump(draft)}>
              <span>{location}</span><ArrowUpRight size={12} aria-hidden />
            </button> : <span className="agent-comment-review-location">{location}</span>}
            <blockquote>{draft.quote}</blockquote>
            <p className="agent-comment-review-content" dir="auto">{draft.content}</p>
            {state?.error && <p className="agent-comment-review-error" role="alert">{state.error}</p>}
            {state?.status ? <p className={`agent-comment-review-decision is-${state.status}`} role="status">
              {state.status === "published" ? <Check size={14} aria-hidden /> : <X size={14} aria-hidden />}
              {t(state.status === "published" ? "agents.sourceReviewPublished" : "agents.sourceReviewRejected")}
            </p> : <div className="agent-comment-review-actions">
              <button className="agent-comment-review-primary" type="button" disabled={state?.pending || state?.cannotPublish}
                onClick={() => void controller.decide(draft.id, "publish")}><Check size={14} aria-hidden />{t("agents.sourceReviewPublish")}</button>
              <button type="button" disabled={state?.pending}
                onClick={() => void controller.decide(draft.id, "reject")}>{t("agents.sourceReviewReject")}</button>
              {state?.pending && <LoaderCircle size={14} className="spin" aria-hidden />}
            </div>}
          </li>;
        })}
      </ul> : <p role="status" className="agent-comment-review-note">{t("agents.sourceReviewNone")}</p>}
    </> : running ? <div className="agent-comment-review-summary">
      <strong role="status"><LoaderCircle size={15} className="spin" aria-hidden />{t("agents.sourceReviewRunning", { agent: AGENT_LABELS[running] })}</strong>
      <button type="button" onClick={controller.cancel}>{t("common.cancel")}</button>
    </div> : <>
      {error && <p className="agent-comment-review-error" role="alert">{error}</p>}
      {!options ? <p className="agent-comment-review-note" role="status">{t("agents.opinionLoading")}</p>
        : options.error ? <div className="agent-comment-review-summary">
          <p className="agent-comment-review-error" role="alert">{options.error}</p>
          <button type="button" onClick={controller.retryOptions}>{t("common.retry")}</button>
        </div> : !choices.length ? <p className="agent-comment-review-note" role="status">{t("agents.opinionUnavailable")}</p>
          : <form onSubmit={event => { event.preventDefault(); if (selectedAgent && scope) void controller.start(selectedAgent, scope, focus, note, language); }}>
            <div className="agent-comment-review-fields">
              <div className="agent-comment-review-picker-field">
                <span>{t("agents.agent")}</span>
                <AgentSelect agents={choices.map(id => ({ id, label: AGENT_LABELS[id], installed: true, enabled: true }))}
                  value={selectedAgent ?? ""} onChange={setAgent} side="bottom" />
              </div>
              <ReviewScopeSelect file={file} value={selectedKind} onChange={setKind} />
            </div>
            {selectedKind === "file" && file && <p className="agent-comment-review-note">{file.path}</p>}
            {selectedKind === "project" && <p className="agent-comment-review-note">{t("agents.sourceReviewProjectHint")}</p>}
            {selectedKind === "section" && <ReviewSectionSelect file={file} value={sectionMatches ? section?.from : undefined}
              onChange={from => { if (file) setSection({ path: file.path, version: file.version, from }); }} />}
            <ReviewLanguageSelect value={language} onChange={next => {
              setPreferredLanguage(next);
              writeStorage(languageKey, next);
            }} />
            <fieldset><legend>{t("agents.sourceReviewFocus")}</legend>
              <div className="agent-comment-review-focus">
                {agentReviewFocus.map(item => {
                  const selected = focus.includes(item);
                  return <button type="button" key={item} aria-pressed={selected}
                    onClick={() => setFocus(value => value.includes(item) ? value.filter(active => active !== item) : [...value, item])}>
                    {selected && <Check className="review-focus-check" size={13} aria-hidden />}
                    {t(`agents.sourceReviewFocus_${item}`)}
                  </button>;
                })}
              </div>
            </fieldset>
            <label>{t("agents.sourceReviewNote")}<textarea value={note} rows={3} maxLength={agentReviewNoteLimit}
              placeholder={t("agents.sourceReviewPlaceholder")} onChange={event => setNote(event.target.value)} /></label>
            <div className="agent-comment-review-actions agent-comment-review-submit">
              <button className="agent-comment-review-generate" type="submit" disabled={!scope}><Sparkles size={14} aria-hidden />{t("agents.sourceReviewStart")}</button>
            </div>
          </form>}
    </>}
  </section>;
}
