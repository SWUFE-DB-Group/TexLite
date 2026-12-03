import { useEffect, useId, useMemo, useState } from "react";
import { Check, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Modal } from "../Dialog";
import { SaveButton } from "../SaveButton";
import { errorMessage } from "../errors";
import { ProjectIconGlyph, projectIconEntries, projectIconHex, projectIconTone, projectInitial } from "../projectIcons";
import { defaultProjectIconColor, isProjectIconName, normalizeLucideIconName, projectIconColors, type ProjectIconColor, type ProjectIconUpdate } from "../../shared/projectIcons.js";
import type { Project } from "../types";
import { ProjectIconColorPicker } from "./ProjectIconColorPicker";

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase();
}

/** Select from a concise, searchable icon collection without an external icon service. */
export function ProjectIconPickerDialog({
  project,
  open,
  onOpenChange,
  onSave
}: {
  project: Project | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (projectId: string, changes: ProjectIconUpdate) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const colorGroup = useId();
  const [query, setQuery] = useState("");
  const [selectedIcon, setSelectedIcon] = useState<string | null>(null);
  const [selectedColor, setSelectedColor] = useState<ProjectIconColor>(defaultProjectIconColor);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [advancedIconName, setAdvancedIconName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setColorPickerOpen(false);
    if (!open) return;
    setQuery("");
    setSelectedIcon(project?.icon ?? null);
    setSelectedColor(project?.iconColor ?? defaultProjectIconColor);
    setAdvancedIconName(project?.icon && !isProjectIconName(project.icon) ? project.icon : "");
    setSaving(false);
    setError("");
  }, [open, project?.id, project?.icon, project?.iconColor]);

  const matches = useMemo(() => {
    const needle = normalized(query);
    if (!needle) return projectIconEntries;
    return projectIconEntries.filter(({ name }) => [
      name,
      t(`projectIcons.icons.${name}.name`),
      t(`projectIcons.icons.${name}.keywords`)
    ].some((value) => normalized(value).includes(needle)));
  }, [i18n.resolvedLanguage, query, t]);

  const iconChanged = selectedIcon !== (project?.icon ?? null);
  const colorChanged = selectedColor !== (project?.iconColor ?? defaultProjectIconColor);
  const changed = iconChanged || colorChanged;
  const tone = projectIconTone(selectedColor);
  const save = async () => {
    if (!project || saving || !changed) return;
    setColorPickerOpen(false);
    setSaving(true);
    setError("");
    try {
      await onSave(project.id, {
        ...(iconChanged && { icon: selectedIcon }),
        ...(colorChanged && { iconColor: selectedColor })
      });
      onOpenChange(false);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setSaving(false);
    }
  };

  const chooseCuratedIcon = (icon: string | null) => {
    setSelectedIcon(icon);
    setAdvancedIconName("");
  };
  const updateAdvancedIcon = (value: string) => {
    setAdvancedIconName(value);
    const raw = value.trim();
    setSelectedIcon(raw ? normalizeLucideIconName(raw) ?? raw : null);
  };
  return <Modal
    open={open}
    wide
    className="project-icon-picker-modal"
    title={t("projectIcons.title")}
    description={project ? t("projectIcons.description", { project: project.name }) : undefined}
    onOpenChange={(next) => { if (!saving) onOpenChange(next); }}
    onEscapeKeyDown={(event) => {
      // The color popup gets first refusal even if Radix does not share dismissable layers with the modal.
      if (!colorPickerOpen) return;
      event.preventDefault();
      setColorPickerOpen(false);
    }}
    footer={<>
      <button type="button" disabled={saving} onClick={() => onOpenChange(false)}>{t("common.cancel")}</button>
      <SaveButton saving={saving} disabled={!changed} onClick={() => void save()}>{t("projectIcons.save")}</SaveButton>
    </>}
  >
    <div className="project-icon-picker">
      {error && <p className="error dialog-error" role="alert">{error}</p>}
      <div className="project-icon-catalog">
        <fieldset className="project-icon-colors" disabled={saving}>
          <legend>{t("projectIcons.color")}</legend>
          <div className="project-icon-color-options">
            {projectIconColors.map((color) => <label className="project-icon-swatch-label" key={color} title={t(`projectIcons.colors.${color}`)}>
              <input type="radio" className="sr-only" name={colorGroup} checked={selectedColor === color}
                aria-label={t(`projectIcons.colors.${color}`)} onChange={() => setSelectedColor(color)} />
              <span className="project-icon-color-swatch" style={projectIconTone(color)} aria-hidden="true">
                {selectedColor === color && <Check size={15} />}
              </span>
            </label>)}
            <ProjectIconColorPicker value={projectIconHex(selectedColor)} open={colorPickerOpen}
              onOpenChange={setColorPickerOpen} disabled={saving} onChange={setSelectedColor} />
          </div>
        </fieldset>
        <label className="project-icon-search">
          <Search aria-hidden="true" size={16} />
          <span className="sr-only">{t("projectIcons.search")}</span>
          <input autoFocus value={query} placeholder={t("projectIcons.search")} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="project-icon-options" style={tone} aria-label={t("projectIcons.title")}>
          <button
            type="button"
            aria-pressed={selectedIcon === null}
            className={`project-icon-option project-icon-reset${selectedIcon === null ? " selected" : ""}`}
            title={t("projectIcons.useInitial")}
            onClick={() => chooseCuratedIcon(null)}
          >
            <span className="project-icon-option-glyph"><ProjectIconGlyph fallback={projectInitial(project?.name ?? "")} /></span>
            <span>{t("projectIcons.useInitial")}</span>
          </button>
          {matches.map(({ name }) => <button
            key={name}
            type="button"
            aria-pressed={selectedIcon === name}
            className={`project-icon-option${selectedIcon === name ? " selected" : ""}`}
            title={t(`projectIcons.icons.${name}.name`)}
            onClick={() => chooseCuratedIcon(name)}
          >
            <span className="project-icon-option-glyph"><ProjectIconGlyph icon={name} fallback="?" /></span>
            <span>{t(`projectIcons.icons.${name}.name`)}</span>
          </button>)}
        </div>
        {matches.length === 0 && <p className="project-icon-picker-empty">{t("projectIcons.noMatches", { query })}</p>}
      </div>
      <div className="project-icon-advanced">
        <label htmlFor="project-icon-advanced-name">{t("projectIcons.advancedName")}</label>
        <div className="project-icon-advanced-input">
          <input
            id="project-icon-advanced-name"
            value={advancedIconName}
            placeholder={t("projectIcons.advancedNamePlaceholder")}
            onChange={(event) => updateAdvancedIcon(event.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          {advancedIconName.trim() && <span className="project-icon-advanced-preview" style={tone} aria-label={t("projectIcons.advancedPreview")}>
            <ProjectIconGlyph icon={selectedIcon} fallback="?" />
          </span>}
        </div>
        <p>{t("projectIcons.advancedNameDescription")} <a href="https://lucide.dev/icons/" target="_blank" rel="noreferrer">{t("projectIcons.browse")}</a></p>
      </div>
    </div>
  </Modal>;
}
