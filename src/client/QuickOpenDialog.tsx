import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronRight, Search, Zap } from "lucide-react";
import { Modal } from "./Dialog";
import { FileTypeIcon } from "./fileIcons";
import { formatShortcutKey } from "./shortcuts";
import type { FileEntry } from "./types";

export type QuickOpenMode = "files" | "commands";

export interface QuickOpenCommand {
  id: string;
  label: string;
  keywords?: string;
  shortcut?: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export function QuickOpenDialog({ open, files, commands = [], initialMode = "files", requestNonce = 0, onOpenChange, onOpenFile }: {
  open: boolean;
  files: FileEntry[];
  commands?: QuickOpenCommand[];
  initialMode?: QuickOpenMode;
  requestNonce?: number;
  onOpenChange: (open: boolean) => void;
  onOpenFile: (path: string) => void;
}) {
  const { t } = useTranslation();
  const listboxId = useId();
  const optionId = (mode: QuickOpenMode, key: string) => `${listboxId}-${mode}-${encodeURIComponent(key)}`;
  const [query, setQuery] = useState("");
  // undefined requests the first result (open or explicit query change);
  // null leaves selection empty after a live update removes the active path.
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>();
  const [selectedCommandId, setSelectedCommandId] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const selectedResult = useRef<HTMLButtonElement>(null);
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const hasCommands = commands.length > 0;
  const isCommandMode = hasCommands && query.trimStart().startsWith(">");
  const commandQuery = isCommandMode ? query.trimStart().slice(1).trim() : "";

  const fileChoices = useMemo(() => {
    if (isCommandMode) return [];
    return files.filter((entry) => entry.type === "file")
      .flatMap((entry) => {
        const score = fuzzyScore(entry.path, query);
        return score === null ? [] : [{ entry, score }];
      })
      .sort((left, right) => right.score - left.score || left.entry.path.localeCompare(right.entry.path))
      .slice(0, 100);
  }, [files, isCommandMode, query]);

  const commandChoices = useMemo(() => {
    if (!isCommandMode) return [];
    return matchCommands(commands, commandQuery);
  }, [commands, commandQuery, isCommandMode]);

  const selectedFileIndex = selectedFilePath === undefined ? (fileChoices.length ? 0 : -1)
    : fileChoices.findIndex(({ entry }) => entry.path === selectedFilePath);
  const activeFile = fileChoices[selectedFileIndex]?.entry;
  const selectedCommandIndex = isCommandMode && selectedCommandId !== null
    ? commandChoices.findIndex((item) => item.command.id === selectedCommandId)
    : -1;
  const activeCommand = selectedCommandIndex >= 0 ? commandChoices[selectedCommandIndex].command : null;

  useEffect(() => {
    if (!open) return;
    const startInCommands = initialMode === "commands" && commandsRef.current.length > 0;
    const nextQuery = startInCommands ? "> " : "";
    setQuery(nextQuery);
    setSelectedFilePath(undefined);
    setSelectedCommandId(startInCommands
      ? matchCommands(commandsRef.current, "")[0]?.command.id ?? null
      : null);
    window.setTimeout(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(nextQuery.length, nextQuery.length);
    }, 0);
  }, [open, initialMode, requestNonce]);

  useLayoutEffect(() => {
    if (!open || isCommandMode) return;
    if (selectedFilePath === undefined && activeFile) setSelectedFilePath(activeFile.path);
    else if (typeof selectedFilePath === "string" && !activeFile) setSelectedFilePath(null);
  }, [open, isCommandMode, selectedFilePath, activeFile]);

  useEffect(() => {
    // If a live state change removes the highlighted command (for example,
    // a collaborator starts compiling), clear the selection instead of
    // silently shifting highlight onto the next command.
    if (isCommandMode && selectedCommandId !== null && selectedCommandIndex < 0) {
      setSelectedCommandId(null);
    }
  }, [isCommandMode, selectedCommandId, selectedCommandIndex]);

  useEffect(() => {
    if (!open) return;
    selectedResult.current?.scrollIntoView({ block: "nearest" });
  }, [open, selectedFileIndex, activeFile?.path, selectedCommandId, selectedCommandIndex, isCommandMode]);

  const chooseFile = (path: string) => { onOpenFile(path); onOpenChange(false); };
  const chooseCommand = (command: QuickOpenCommand) => { onOpenChange(false); command.onSelect(); };
  const switchMode = (mode: QuickOpenMode) => {
    const trimmed = query.trimStart();
    const nextQuery = mode === "files"
      ? (trimmed.startsWith(">") ? trimmed.slice(1).trimStart() : query)
      : (trimmed.startsWith(">") ? query : `> ${trimmed}`);
    setQuery(nextQuery);
    if (mode === "commands" && hasCommands) {
      const nextCommandQuery = nextQuery.trimStart().slice(1).trim();
      setSelectedCommandId(matchCommands(commands, nextCommandQuery)[0]?.command.id ?? null);
    } else {
      setSelectedFilePath(undefined);
      setSelectedCommandId(null);
    }
    window.setTimeout(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      element.setSelectionRange(element.value.length, element.value.length);
    }, 0);
  };

  const fileShortcut = formatShortcutKey("P");
  const commandShortcut = formatShortcutKey("K");
  const modalTitle = isCommandMode ? t("navigation.commandPalette") : t("navigation.quickOpen");
  const modalDescription = !hasCommands
    ? t("navigation.quickOpenDescription")
    : isCommandMode
      ? t("navigation.quickOpenCommandsHint", { shortcut: commandShortcut, fileShortcut })
      : t("navigation.quickOpenFilesHint", { shortcut: fileShortcut, commandShortcut });
  const hasResults = isCommandMode ? commandChoices.length > 0 : fileChoices.length > 0;
  const activeOptionId = isCommandMode
    ? activeCommand && optionId("commands", activeCommand.id)
    : activeFile && optionId("files", activeFile.path);

  return <Modal open={open} wide title={modalTitle} description={modalDescription} onOpenChange={onOpenChange}>
    <div className="quick-open-dialog">
      <div className="quick-open-input-bar">
        <label>
          {isCommandMode ? <Search size={16} aria-hidden="true" /> : <Zap size={16} aria-hidden="true" />}
          <input ref={input} value={query} role="combobox" aria-label={modalTitle} aria-autocomplete="list"
            aria-controls={listboxId} aria-expanded={open && hasResults}
            aria-activedescendant={open ? activeOptionId ?? undefined : undefined}
            placeholder={t(isCommandMode ? "navigation.commandPlaceholder" : "navigation.filePlaceholder")} onChange={(event) => {
            const nextValue = event.target.value;
            setQuery(nextValue);
            if (hasCommands && nextValue.trimStart().startsWith(">")) {
              const nextCommandQuery = nextValue.trimStart().slice(1).trim();
              setSelectedCommandId(matchCommands(commands, nextCommandQuery)[0]?.command.id ?? null);
            } else {
              setSelectedFilePath(undefined);
              setSelectedCommandId(null);
            }
          }} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const forward = event.key === "ArrowDown";
              if (isCommandMode) {
                const next = commandChoices[moveSelection(selectedCommandIndex, commandChoices.length, forward)];
                if (next) setSelectedCommandId(next.command.id);
              } else {
                const next = fileChoices[moveSelection(selectedFileIndex, fileChoices.length, forward)];
                if (next) setSelectedFilePath(next.entry.path);
              }
            }
            if (event.key === "Enter") {
              if (isCommandMode) {
                if (activeCommand) { event.preventDefault(); chooseCommand(activeCommand); }
              } else if (activeFile) {
                event.preventDefault();
                chooseFile(activeFile.path);
              }
            }
          }} />
        </label>
        {hasCommands && (
          <div className="quick-open-mode-switch" role="group" aria-label={t("navigation.quickOpen")}>
            <button type="button" className={!isCommandMode ? "active" : ""} aria-pressed={!isCommandMode} title={t("common.files")} data-shortcut={fileShortcut} onMouseDown={(event) => event.preventDefault()} onClick={() => switchMode("files")}>
              <span>{t("common.files")}</span>
              <kbd className="ui-kbd quick-open-mode-kbd">{fileShortcut}</kbd>
            </button>
            <button type="button" className={isCommandMode ? "active" : ""} aria-pressed={isCommandMode} title={t("navigation.commandPalette")} data-shortcut={commandShortcut} onMouseDown={(event) => event.preventDefault()} onClick={() => switchMode("commands")}>
              <span>{t("navigation.commands")}</span>
              <kbd className="ui-kbd quick-open-mode-kbd">{commandShortcut}</kbd>
            </button>
          </div>
        )}
      </div>
      <div className="quick-open-results">
        <div id={listboxId} role="listbox" aria-label={modalTitle} hidden={!hasResults}>
          {isCommandMode ? (
            commandChoices.map(({ command }) => {
              const isSelected = activeCommand?.id === command.id;
              return (
                <button type="button" role="option" id={optionId("commands", command.id)} aria-selected={isSelected} tabIndex={-1}
                  ref={isSelected ? selectedResult : undefined} className={`quick-open-command${isSelected ? " active" : ""}`} key={command.id}
                  onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setSelectedCommandId(command.id)} onClick={() => chooseCommand(command)}>
                  <span className="quick-open-item-icon" aria-hidden="true">{command.icon ?? <ChevronRight size={14} />}</span>
                  <span className="quick-open-command-label">{command.label}</span>
                  {command.shortcut && <kbd className="ui-kbd">{command.shortcut}</kbd>}
                  <span className="quick-open-item-check" aria-hidden="true">{isSelected && <Check size={13} />}</span>
                </button>
              );
            })
          ) : (
            fileChoices.map(({ entry }, index) => (
              <button type="button" role="option" id={optionId("files", entry.path)} aria-selected={index === selectedFileIndex} tabIndex={-1}
                ref={index === selectedFileIndex ? selectedResult : undefined} className={index === selectedFileIndex ? "active" : ""} key={entry.path}
                onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setSelectedFilePath(entry.path)} onClick={() => chooseFile(entry.path)}>
                <FileTypeIcon path={entry.path} size={14} />
                <span>{entry.path}</span>
                {index === selectedFileIndex && <Check size={13} aria-hidden="true" />}
              </button>
            ))
          )}
        </div>
        {!hasResults && <p className="muted padded" role="status">{t(isCommandMode ? "navigation.noCommands" : "navigation.noFiles")}</p>}
      </div>
    </div>
  </Modal>;
}

function moveSelection(index: number, length: number, forward: boolean) {
  if (index < 0) return forward ? 0 : length - 1;
  return Math.max(0, Math.min(length - 1, index + (forward ? 1 : -1)));
}

function matchCommands(commands: QuickOpenCommand[], query: string) {
  return commands
    .flatMap((command, index) => {
      const labelScore = fuzzyScore(command.label, query);
      const keywordScore = command.keywords ? fuzzyScore(command.keywords, query) : null;
      if (labelScore === null && keywordScore === null) return [];
      const score = Math.max(labelScore ?? -Infinity, keywordScore === null ? -Infinity : keywordScore - Math.abs(keywordScore) * 0.1);
      return [{ command, score, index }];
    })
    .sort((left, right) => right.score - left.score || left.index - right.index);
}

function fuzzyScore(value: string, query: string): number | null {
  const target = value.toLocaleLowerCase();
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return 1;
  const direct = target.indexOf(needle);
  if (direct >= 0) return 10_000 - direct - target.length;
  let cursor = 0;
  let score = 0;
  for (const character of needle) {
    const index = target.indexOf(character, cursor);
    if (index < 0) return null;
    score += index === cursor ? 5 : 1;
    cursor = index + 1;
  }
  return score - target.length / 100;
}
