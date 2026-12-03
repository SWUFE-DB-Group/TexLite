import { useMemo, useRef, useState, type KeyboardEvent, type TextareaHTMLAttributes } from "react";
import { AtSign } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import { useQuery } from "@tanstack/react-query";
import { accessRejected, discussionKeys } from "./discussionCache";
import type { MentionableUser } from "../types";
import { commentMentionAtCaret, formatCommentMention } from "../../shared/commentMentionTokens";

export interface MentionTextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> {
  projectId: string;
  value: string;
  onChange: (value: string) => void;
}

/**
 * A deliberately non-invasive mention composer.  Choosing a candidate writes
 * a mention token; ignoring the menu leaves every ordinary `@`
 * character untouched.
 */
export function MentionTextarea({ projectId, value, onChange, onKeyDown, onFocus, onSelect, ...props }: MentionTextareaProps) {
  const { t } = useTranslation();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [context, setContext] = useState<ReturnType<typeof commentMentionAtCaret>>(null);
  const candidatesQuery = useQuery({ queryKey: discussionKeys.candidates(projectId), enabled: Boolean(context),
    queryFn: ({ signal }) => api<{ users: MentionableUser[] }>(`/api/projects/${projectId}/mention-candidates`, { signal }) });
  const candidates = accessRejected(candidatesQuery.error) ? undefined : candidatesQuery.data?.users;
  const [activeIndex, setActiveIndex] = useState(0);

  const visibleCandidates = useMemo(() => {
    if (!context || !candidates) return [];
    const query = context.query.toLocaleLowerCase();
    const result = !query ? candidates : candidates.filter((candidate) =>
      candidate.username.toLocaleLowerCase().includes(query)
      || candidate.displayName.toLocaleLowerCase().includes(query)
    );
    return result.slice(0, 8);
  }, [candidates, context]);
  const menuOpen = Boolean(context && visibleCandidates.length);

  const updateContext = (next: string, caret: number) => {
    const nextContext = commentMentionAtCaret(next, caret);
    setContext(nextContext);
    setActiveIndex(0);
    if (nextContext && !candidatesQuery.isFetching && (candidatesQuery.isError || candidatesQuery.isStale)) void candidatesQuery.refetch();
  };

  const choose = (candidate: MentionableUser): boolean => {
    const input = textarea.current;
    const target = input && input.selectionStart === input.selectionEnd ? commentMentionAtCaret(input.value, input.selectionStart) : null;
    if (!context || !target || target.start !== context.start || target.end !== context.end || target.query !== context.query) {
      setContext(null);
      return false;
    }
    const rest = value.slice(target.end);
    const replacement = formatCommentMention(candidate.username) + (!rest || rest.startsWith("@") ? " " : "");
    const next = `${value.slice(0, target.start)}${replacement}${rest}`;
    const nextCaret = target.start + replacement.length + (/^\.* ?/.exec(rest)?.[0].length ?? 0);
    onChange(next);
    setContext(null);
    setActiveIndex(0);
    window.requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(nextCaret, nextCaret);
    });
    return true;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!event.nativeEvent.isComposing && menuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((current) => (current + 1) % visibleCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((current) => (current - 1 + visibleCandidates.length) % visibleCandidates.length);
        return;
      }
      if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (choose(visibleCandidates[activeIndex] ?? visibleCandidates[0])) { event.preventDefault(); return; }
      }
      if (event.key === "Escape") {
        setContext(null);
        return;
      }
    }
    onKeyDown?.(event);
  };

  return <span className="mention-textarea">
    <textarea
      {...props}
      ref={textarea}
      value={value}
      onFocus={(event) => {
        onFocus?.(event);
        updateContext(value, event.currentTarget.selectionStart ?? value.length);
      }}
      onClick={(event) => updateContext(value, event.currentTarget.selectionStart ?? value.length)}
      onSelect={(event) => {
        onSelect?.(event);
        const field = event.currentTarget;
        if (field.selectionStart !== field.selectionEnd) setContext(null);
        else updateContext(field.value, field.selectionStart);
      }}
      onChange={(event) => {
        const next = event.currentTarget.value;
        onChange(next);
        updateContext(next, event.currentTarget.selectionStart ?? next.length);
      }}
      onKeyDown={handleKeyDown}
    />
    {menuOpen && <span className="mention-menu" role="listbox" aria-label={t("editor.mentionUsers")}>
      {visibleCandidates.map((candidate, index) => <button
        type="button"
        key={candidate.id}
        role="option"
        aria-selected={index === activeIndex}
        className={index === activeIndex ? "active" : ""}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(candidate)}
      ><AtSign aria-hidden size={13} /><span><strong>{candidate.displayName}</strong><small>({candidate.username})</small></span></button>)}
    </span>}
  </span>;
}
