import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, LoaderCircle, Play, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LATEX_ENGINE_LABELS, isLatexEngine, type LatexEngine } from "../../shared/latexEngines";
import { formatShortcutKey } from "../shortcuts";

export function WorkspaceCompileControl({ engine, engines, changingEngine, onEngineChange, succeeded, busy, compiling, cancelling,
  disabled, showShortcut, onCompile, onCancelCompile }: {
  workspacePrimary?: boolean;
  engine: LatexEngine;
  engines: readonly LatexEngine[];
  changingEngine: boolean;
  onEngineChange?: (engine: LatexEngine) => void;
  busy: boolean;
  succeeded?: boolean;
  compiling: boolean;
  cancelling: boolean;
  disabled: boolean;
  showShortcut: boolean;
  onCompile: () => void;
  onCancelCompile: () => void;
}) {
  const { t } = useTranslation();
  const compileLabel = t("compileControls.withEngine", { engine: LATEX_ENGINE_LABELS[engine] });
  const cancelLabel = t(cancelling ? "compileControls.cancelling" : "compileControls.cancel");
  const optionsLabel = t("compileControls.settings");
  const engineAvailable = engines.includes(engine);
  const switchDisabled = !onEngineChange || disabled || busy || compiling || changingEngine;
  return <div className="compile-split" role="group" aria-label={t("editor.compileShort")}>
    <button type="button" className={`compile compile-primary${compiling ? " cancel-compile" : ""}`}
      title={compiling ? cancelLabel : compileLabel} aria-label={compiling ? cancelLabel : compileLabel}
      data-shortcut={!compiling && showShortcut ? formatShortcutKey("S") : undefined}
      disabled={disabled || (compiling ? cancelling : busy || changingEngine || !engineAvailable)}
      onClick={compiling ? onCancelCompile : onCompile}>
      {cancelling || (!compiling && (busy || changingEngine)) ? <LoaderCircle className="spin" size={15} aria-hidden />
        : compiling ? <X size={15} aria-hidden /> : succeeded ? <Check className="compile-success" size={15} aria-hidden /> : <Play size={15} aria-hidden />}
      <span className="workspace-action-label workspace-action-label-persistent">{compiling ? cancelLabel : t("editor.compileShort")}</span>
    </button>
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className="compile-options-trigger" title={optionsLabel} aria-label={optionsLabel}>
          <ChevronDown size={14} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="file-actions-menu compile-options-menu" align="end" sideOffset={7} collisionPadding={8} aria-label={optionsLabel}>
          <DropdownMenu.Label className="compile-options-label">{t("projectSettings.engine")}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={engine} onValueChange={(next) => {
            if (!switchDisabled && isLatexEngine(next) && engines.includes(next) && next !== engine) onEngineChange?.(next);
          }}>
            {engines.map((item) => <DropdownMenu.RadioItem key={item} value={item} disabled={switchDisabled}>
              {LATEX_ENGINE_LABELS[item]}<DropdownMenu.ItemIndicator className="compile-engine-check"><Check size={14} aria-hidden /></DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
          {!engineAvailable && <p className="compile-options-note">{LATEX_ENGINE_LABELS[engine]} · {t("projectSettings.toolStatus.unavailable")}</p>}
          {!onEngineChange && <p className="compile-options-note">{t("compileControls.ownerOnly")}</p>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  </div>;
}
