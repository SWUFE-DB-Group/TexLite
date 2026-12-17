import { SlidingTabs } from "../SlidingTabs";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { AlertCircle, AlertTriangle, AlignLeft, BookMarked, BookOpen, CheckCircle2, ChevronDown, Eye, FileCheck2, FileCog, Keyboard, ListTree, LoaderCircle, Moon, MessageCircleQuestion, Palette, PanelsTopLeft, PencilLine, RefreshCw, Settings, Sigma, SpellCheck, SpellCheck2, Terminal, Type, WrapText, X } from "lucide-react";
import { api, isAbortError } from "../api";
import { texFmtToolStatus, type ClientToolRuntimeState } from "../clientToolStatus";
import { editorFonts, preferredSpellCheckProvider, type EditorPreferences } from "../editorPreferences";
import type { HarperAvailability } from "./useHarperAvailability";
import { DEFAULT_TEX_FMT_CONFIG, MAX_TEX_FMT_CONFIG_LENGTH } from "../../shared/texFmt";
import { errorMessage } from "../errors";
import { preloadTexFmt, reloadTexFmt } from "../latexFormatter";
import type { FileEntry, Project, SiteConfig } from "../types";
import { projectLatexmkrcCandidates } from "./projectLatexmkrc";
import { CompilerVersions } from "./CompilerVersions";
import { saveTerminalPreferences, useTerminalPreferences } from "../terminalPreferences";
import { TerminalAppearanceSettings } from "./TerminalAppearanceSettings";
import { useSuccessNotice } from "../SuccessNotice";
import { SaveButton } from "../SaveButton";
import type { WritingCheckOverview } from "../writingIssues";
import { WritingCheckResults } from "./WritingCheckResults";
import { LATEX_ENGINES, LATEX_ENGINE_LABELS } from "../../shared/latexEngines";

function BrowserToolStatus({ name, state, label, reloadLabel, onReload, compact = false }: {
  name: string; state: ClientToolRuntimeState; label: string; reloadLabel: string; onReload: () => void; compact?: boolean;
}) {
  const icon = state.status === "loading"
    ? <LoaderCircle className="spin" size={14} />
    : state.status === "working"
      ? <CheckCircle2 size={14} />
      : <AlertCircle size={14} />;
  const contents = <>
    {icon}<strong>{name}</strong><span>{label}</span>
    {state.status === "error" && <button type="button" className="browser-tool-reload" title={reloadLabel} aria-label={reloadLabel} onClick={onReload}>
      <RefreshCw size={12} />{reloadLabel}
    </button>}
  </>;
  if (compact) return <span className={`browser-tool-status compact ${state.status}`} role="status" aria-live="polite" aria-label={`${name}: ${label}`} title={state.error || undefined}>
    {icon}<span>{label}</span>
    {state.status === "error" && <button type="button" className="browser-tool-reload" title={reloadLabel} aria-label={reloadLabel} onClick={onReload}><RefreshCw size={12} /></button>}
  </span>;
  return <div className={`browser-tool-status ${state.status}`} title={state.error || undefined}>{contents}</div>;
}

export function ProjectSettings({ onClose, project, projectId, site, files, dictionaryWords, onDictionaryChange, editorPreferences, onEditorPreferences, writingChecks, harper, onProject }: {
  onClose: () => void;
  project: Project; projectId: string; site: SiteConfig; files: FileEntry[]; dictionaryWords: string[];
  onDictionaryChange: (words: string[]) => void;
  editorPreferences: EditorPreferences; onEditorPreferences: (preferences: EditorPreferences) => void;
  writingChecks?: WritingCheckOverview;
  harper: HarperAvailability;
  onProject: (project: Project) => void;
}) {
  const { t } = useTranslation();
  const checkerId = useId();
  const initialTexFmtConfig = project.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG;
  const [engine, setEngine] = useState(project.engine);
  const [rcEnabled, setRcEnabled] = useState(Boolean(project.latexmkrc));
  const [mainFile, setMainFile] = useState(project.mainFile);
  const [chktexEnabled, setChktexEnabled] = useState(project.chktexEnabled);
  const [texFmtConfig, setTexFmtConfig] = useState(initialTexFmtConfig);
  const [savingCompiler, setSavingCompiler] = useState(false);
  const compilerSaveRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const savedCompilerSettings = useRef({
    mainFile: project.mainFile, engine: project.engine,
    latexmkrc: project.latexmkrc, chktexEnabled: project.chktexEnabled,
    texFmtConfig: initialTexFmtConfig
  });
  const [mainFileOptions, setMainFileOptions] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const savedNotice = useSuccessNotice();
  const [dictionaryValue, setDictionaryValue] = useState("");
  const [dictionaryError, setDictionaryError] = useState("");
  const harperCliStatus = harper.status;
  const [settingsTab, setSettingsTab] = useState<"appearance" | "terminal" | "compiler">("appearance");
  const [savedTab, setSavedTab] = useState<typeof settingsTab | null>(null);
  const saveFeedback = savedTab === settingsTab ? savedNotice.message : "";
  const confirmSave = (tab: typeof settingsTab, message = t("editor.saved")) => {
    setSavedTab(tab);
    savedNotice.show(message);
  };
  const [appearancePreferences, setAppearancePreferences] = useState(editorPreferences);
  const spellingProvider = preferredSpellCheckProvider(appearancePreferences.spellCheckProvider, harperCliStatus === "available");
  const terminalPreferences = useTerminalPreferences();
  const [terminalDraft, setTerminalDraft] = useState(terminalPreferences);
  const texFmtStatus = useSyncExternalStore(texFmtToolStatus.subscribe, texFmtToolStatus.getSnapshot, texFmtToolStatus.getSnapshot);
  const canManage = project.permission === "owner";
  const canEdit = project.permission !== "read";
  const canManageDictionary = project.permission !== "read";
  useEffect(() => setAppearancePreferences(editorPreferences), [editorPreferences]);
  useEffect(() => setTerminalDraft(terminalPreferences), [terminalPreferences]);
  useEffect(() => {
    const previous = savedCompilerSettings.current.engine;
    if (previous === project.engine) return;
    setEngine((draft) => draft === previous ? project.engine : draft);
    savedCompilerSettings.current = { ...savedCompilerSettings.current, engine: project.engine };
  }, [project.engine]);
  useEffect(() => {
    const nextTexFmtConfig = project.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG;
    if (savedCompilerSettings.current.texFmtConfig === nextTexFmtConfig) return;
    setTexFmtConfig((current) => current === savedCompilerSettings.current.texFmtConfig ? nextTexFmtConfig : current);
    savedCompilerSettings.current = { ...savedCompilerSettings.current, texFmtConfig: nextTexFmtConfig };
  }, [project.texFmtConfig]);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    // Opening settings eagerly initializes the browser formatter Worker.
    void preloadTexFmt().catch(texFmtToolStatus.failed);
  }, [projectId]);
  const reloadTexFmtRuntime = () => {
    void reloadTexFmt().catch(texFmtToolStatus.failed);
  };
  const rcFiles = projectLatexmkrcCandidates(files, project.latexmkrc);
  const selectedRcPath = project.latexmkrc && rcFiles.includes(project.latexmkrc) ? project.latexmkrc : rcFiles[0] ?? "";
  const selectedRcMissing = files.length > 0 && project.latexmkrc !== null && !rcFiles.includes(project.latexmkrc);
  useEffect(() => {
    if (selectedRcMissing) setRcEnabled(false);
  }, [selectedRcMissing]);
  useEffect(() => {
    if (settingsTab !== "compiler") return;
    const controller = new AbortController();
    setMainFileOptions(null);
    void api<{ mainFiles: string[] }>(`/api/projects/${projectId}/main-files`, { signal: controller.signal })
      .then((result) => setMainFileOptions(result.mainFiles))
      .catch((requestError) => {
        if (isAbortError(requestError)) return;
        setError(errorMessage(requestError));
      });
    return () => controller.abort();
  }, [projectId, files, settingsTab]);
  const displayedMainFileOptions = mainFileOptions ?? [project.mainFile];
  const invalidCurrentMainFile = mainFileOptions !== null && !mainFileOptions.includes(mainFile);
  const engineOptions = site.allowedEngines ?? LATEX_ENGINES;
  const engineAvailable = engineOptions.includes(engine);
  const saveCompilerSettings = async () => {
    if (compilerSaveRef.current) return;
    savedNotice.clear();
    setError("");
    const latexmkrc = files.length === 0 && project.latexmkrc && site.allowProjectLatexmkrc !== false
      ? project.latexmkrc
      : rcEnabled && site.allowProjectLatexmkrc !== false ? selectedRcPath || null : null;
    const previous = savedCompilerSettings.current;
    const changes: Record<string, string | boolean | null> = {};
    if (mainFile !== previous.mainFile) changes.mainFile = mainFile;
    if (engine !== previous.engine) changes.engine = engine;
    if (latexmkrc !== previous.latexmkrc) changes.latexmkrc = latexmkrc;
    if (chktexEnabled !== previous.chktexEnabled) changes.chktexEnabled = chktexEnabled;
    if (texFmtConfig !== previous.texFmtConfig) changes.texFmtConfig = texFmtConfig;
    if (Object.keys(changes).length === 0) {
      confirmSave("compiler", t("common.noChangesToSave"));
      return;
    }
    const expectedSettings = Object.fromEntries(
      Object.keys(changes).map((field) => [field, previous[field as keyof typeof previous]])
    );
    const controller = new AbortController();
    compilerSaveRef.current = controller;
    setSavingCompiler(true);
    try {
      setError("");
      const result = await api<{ project: Project }>(`/api/projects/${projectId}`, {
        method: "PATCH", signal: controller.signal, body: JSON.stringify({ ...changes, expectedSettings })
      });
      if (!mountedRef.current) {
        // Closing settings does not cancel a save already accepted by the
        // server. Keep the workspace metadata current when it completes.
        onProject(result.project);
        return;
      }
      const savedTexFmtConfig = result.project.texFmtConfig ?? DEFAULT_TEX_FMT_CONFIG;
      savedCompilerSettings.current = {
        mainFile: result.project.mainFile, engine: result.project.engine,
        latexmkrc: result.project.latexmkrc, chktexEnabled: result.project.chktexEnabled,
        texFmtConfig: savedTexFmtConfig
      };
      setMainFile(result.project.mainFile);
      setEngine(result.project.engine);
      setChktexEnabled(result.project.chktexEnabled);
      setTexFmtConfig(savedTexFmtConfig);
      setRcEnabled(Boolean(result.project.latexmkrc));
      onProject(result.project);
      confirmSave("compiler");
    } catch (requestError) {
      if (mountedRef.current) setError(errorMessage(requestError));
    } finally {
      if (compilerSaveRef.current === controller) {
        compilerSaveRef.current = null;
        if (mountedRef.current) setSavingCompiler(false);
      }
    }
  };
  const applyAppearancePreferences = (next: EditorPreferences) => {
    setAppearancePreferences(next);
    savedNotice.clear();
    setError("");
    try {
      onEditorPreferences(next);
      confirmSave("appearance");
    } catch {
      setError(t("projectSettings.appearanceSaveFailed"));
    }
  };
  const applyTerminalPreferences = (next: typeof terminalDraft) => {
    setTerminalDraft(next);
    savedNotice.clear();
    setError("");
    if (saveTerminalPreferences(next)) confirmSave("terminal");
    else setError(t("projectSettings.appearanceSaveFailed"));
  };
  const addDictionaryWord = async () => {
    const word = dictionaryValue.trim();
    if (!word) return;
    try {
      const result = await api<{ words: string[] }>(`/api/projects/${projectId}/dictionary`, {
        method: "POST", body: JSON.stringify({ word })
      });
      onDictionaryChange(result.words);
      setDictionaryValue("");
      setDictionaryError("");
    } catch (requestError) { setDictionaryError(errorMessage(requestError)); }
  };
  const removeDictionaryWord = async (word: string) => {
    try {
      const result = await api<{ words: string[] }>(`/api/projects/${projectId}/dictionary/${encodeURIComponent(word)}`, { method: "DELETE" });
      onDictionaryChange(result.words);
      setDictionaryError("");
    } catch (requestError) { setDictionaryError(errorMessage(requestError)); }
  };
  return <><div className="drawer-title settings-drawer-title">
    <strong>{t("editor.projectSettings")}</strong>
    <div className="drawer-title-actions">
      {settingsTab !== "compiler" && saveFeedback && <span className="settings-autosave-status" role="status" aria-live="polite"><CheckCircle2 size={13} aria-hidden="true" /><span>{saveFeedback}</span></span>}
      <button type="button" aria-label={t("common.close")} onClick={onClose}><X size={17} /></button>
    </div>
  </div>
    <div className="settings project-settings padded">
    {error && <p className="error">{error}</p>}
    <SlidingTabs className="settings-tabs" role="tablist" aria-label={t("common.settings")}>
      <button id="settings-tab-appearance" type="button" role="tab" aria-label={t("projectSettings.editorTab")} title={t("projectSettings.editorTab")} aria-selected={settingsTab === "appearance"} aria-controls="settings-panel-appearance" className={`settings-tab${settingsTab === "appearance" ? " active" : ""}`} onClick={() => setSettingsTab("appearance")}>
        <Type size={15} aria-hidden /><span className="settings-tab-label">{t("projectSettings.editorTab")}</span>
      </button>
      <button id="settings-tab-terminal" type="button" role="tab" aria-label={t("projectSettings.terminalTab")} title={t("projectSettings.terminalTab")} aria-selected={settingsTab === "terminal"} aria-controls="settings-panel-terminal" className={`settings-tab${settingsTab === "terminal" ? " active" : ""}`} onClick={() => setSettingsTab("terminal")}>
        <Terminal size={15} aria-hidden /><span className="settings-tab-label">{t("projectSettings.terminalTab")}</span>
      </button>
      <button id="settings-tab-compiler" type="button" role="tab" aria-label={t("projectSettings.compilerTab")} title={t("projectSettings.compilerTab")} aria-selected={settingsTab === "compiler"} aria-controls="settings-panel-compiler" className={`settings-tab${settingsTab === "compiler" ? " active" : ""}`} onClick={() => setSettingsTab("compiler")}>
        <Settings size={15} aria-hidden /><span className="settings-tab-label">{t("projectSettings.compilerTab")}</span>
      </button>
    </SlidingTabs>
    {settingsTab === "appearance" ? <section id="settings-panel-appearance" role="tabpanel" aria-labelledby="settings-tab-appearance">
      <div className="settings-section-title"><Type size={15} /><strong>{t("projectSettings.editorTab")}</strong></div>
      <p className="settings-description appearance-description">{t("projectSettings.editorAppearanceDescription")}</p>
      <SettingsGroup id="settings-group-appearance" icon={<Palette size={15} aria-hidden />} title={t("projectSettings.groupAppearance")}>
        <label>{t("projectSettings.fontFamily")}<select value={appearancePreferences.font} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, font: event.target.value as EditorPreferences["font"] })}>{editorFonts.map((font) => <option value={font.id} key={font.id}>{t(font.labelKey)}</option>)}</select></label>
        <label>{t("projectSettings.fontSize")}<select value={appearancePreferences.fontSize} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, fontSize: Number(event.target.value) })}>{[12, 13, 14, 15, 16, 18, 20].map((size) => <option value={size} key={size}>{size} px</option>)}</select></label>
        <label>{t("projectSettings.lineHeight")}<select value={appearancePreferences.lineHeight} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, lineHeight: Number(event.target.value) })}><option value={1.45}>{t("projectSettings.lineHeightCompact")}</option><option value={1.65}>{t("projectSettings.lineHeightNormal")}</option><option value={1.85}>{t("projectSettings.lineHeightRelaxed")}</option></select></label>
        <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.lineWrapping} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, lineWrapping: event.target.checked })} /><WrapText size={15} /><span>{t("projectSettings.lineWrapping")}</span></label>
      </SettingsGroup>
      <SettingsGroup id="settings-group-editing" icon={<PencilLine size={15} aria-hidden />} title={t("projectSettings.groupEditing")}>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.openFilesInTabs} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, openFilesInTabs: event.target.checked })} /><PanelsTopLeft size={15} /><span>{t("projectSettings.openFilesInTabs")}</span></label>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.showTooltips} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, showTooltips: event.target.checked })} /><MessageCircleQuestion size={15} /><span>{t("projectSettings.showTooltips")}</span></label>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.vimMode} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, vimMode: event.target.checked })} /><Keyboard size={15} /><span>{t("projectSettings.vimMode")}</span></label>
          <p className="field-hint">{t("projectSettings.vimModeDescription")} <a href="https://replit-codemirror-vim.mintlify.app/" target="_blank" rel="noreferrer">{t("projectSettings.vimHelp")}</a></p>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" disabled={!canEdit} checked={appearancePreferences.formatOnCompile} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, formatOnCompile: event.target.checked })} /><AlignLeft size={15} /><span>{t("projectSettings.formatOnCompile")}</span></label>
          {!canEdit && <p className="field-hint">{t("projectSettings.formatRequiresWrite")}</p>}
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" disabled={!canEdit} checked={appearancePreferences.joinParagraphLines}
            onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, joinParagraphLines: event.target.checked })} />
            <WrapText size={15} aria-hidden /><span>{t("projectSettings.joinParagraphLines")}</span>
          </label>
          <p className="field-hint"><Trans i18nKey="projectSettings.joinParagraphLinesHint" components={{
            pkg: <a href="https://www.npmjs.com/package/tex-fmt" target="_blank" rel="noreferrer" />,
            upstream: <a href="https://github.com/WGUNDERWOOD/tex-fmt" target="_blank" rel="noreferrer" />
          }} /></p>
        </div>
      </SettingsGroup>
      <SettingsGroup id="settings-group-previews" icon={<Eye size={15} aria-hidden />} title={t("projectSettings.groupPreviews")}>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.mathPreviewOnHover} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, mathPreviewOnHover: event.target.checked })} /><Sigma size={15} /><span>{t("projectSettings.mathPreviewOnHover")}</span></label>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.citationHover} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, citationHover: event.target.checked })} /><BookMarked size={15} /><span>{t("projectSettings.citationHover")}</span></label>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" aria-describedby="settings-pdf-outline-hint" checked={appearancePreferences.showPdfOutline} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, showPdfOutline: event.target.checked })} /><ListTree size={15} aria-hidden="true" /><span>{t("projectSettings.showPdfOutline")}</span></label>
          <p className="field-hint" id="settings-pdf-outline-hint"><Trans i18nKey="projectSettings.showPdfOutlineHint"
            values={{ latex: String.raw`\usepackage[hidelinks]{hyperref}` }} components={{ code: <code /> }} /></p>
        </div>
        <div className="editor-preference">
          <label className="editor-checkbox">
            <input type="checkbox" checked={appearancePreferences.dimPdfPaper}
              onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, dimPdfPaper: event.target.checked })} />
            <Moon size={15} aria-hidden="true" /><span>{t("projectSettings.dimPdfPaper")}</span>
          </label>
        </div>
      </SettingsGroup>
      <SettingsGroup id="settings-group-writing" icon={<SpellCheck2 size={15} aria-hidden />} title={t("projectSettings.groupWriting")}>
        <div className="editor-preference">
          <label className="editor-checkbox"><input type="checkbox" checked={appearancePreferences.spellCheck} onChange={(event) => applyAppearancePreferences({ ...appearancePreferences, spellCheck: event.target.checked })} /><SpellCheck size={15} /><span>{t("projectSettings.spellCheck")}</span></label>
          <fieldset className="spelling-provider">
            <legend>{t("projectSettings.spellCheckProvider")}</legend>
            <label>
              <input type="radio" name={checkerId} value="browser" checked={spellingProvider === "browser"}
                disabled={!appearancePreferences.spellCheck} onChange={() => applyAppearancePreferences({ ...appearancePreferences, spellCheckProvider: "browser" })} />
              <span>{t("projectSettings.browserSpellCheck")}</span>
            </label>
            <div className="spelling-provider-harper">
              <label>
                <input type="radio" name={checkerId} value="harper" checked={spellingProvider === "harper"}
                  disabled={!appearancePreferences.spellCheck || harperCliStatus !== "available"} aria-describedby={`${checkerId}-harper-hint ${checkerId}-harper-status`}
                  onChange={() => applyAppearancePreferences({ ...appearancePreferences, spellCheckProvider: "harper" })} />
                <span>{t("projectSettings.harperSpellCheck")}</span>
              </label>
              <span className={`harper-cli-status ${harperCliStatus}`}>
                {harperCliStatus === "checking" ? <LoaderCircle className="spin" size={12} aria-hidden /> : harperCliStatus === "available" ? <CheckCircle2 size={12} aria-hidden /> : <AlertCircle size={12} aria-hidden />}
                <span id={`${checkerId}-harper-status`} role="status">{t(`projectSettings.harperCliStatus.${harperCliStatus}`)}</span>
                {(harperCliStatus === "error" || harperCliStatus === "unavailable") && <button type="button" title={t("projectSettings.harperCliRetry")} aria-label={t("projectSettings.harperCliRetry")} onClick={harper.recheck}><RefreshCw size={12} aria-hidden /></button>}
              </span>
            </div>
            <p id={`${checkerId}-harper-hint`} className="settings-description">{t("projectSettings.writingCheckDescription")}</p>
            {appearancePreferences.spellCheck && appearancePreferences.spellCheckProvider === "harper" && harperCliStatus !== "available" &&
              <p className="settings-description" role="status">{t("projectSettings.harperUsingBrowser")}</p>}
          </fieldset>
          {writingChecks && <WritingCheckResults checks={writingChecks} />}
        </div>
        <div className="settings-subsection-title"><BookOpen size={14} aria-hidden /><strong>{t("projectSettings.dictionary")}</strong></div>
        <p className="settings-description">{t("projectSettings.dictionaryDescription")}</p>
        {dictionaryError && <p className="error dictionary-error">{dictionaryError}</p>}
        {canManageDictionary && <div className="dictionary-add"><input value={dictionaryValue} placeholder={t("projectSettings.dictionaryPlaceholder")} onChange={(event) => setDictionaryValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void addDictionaryWord(); } }} /><button type="button" disabled={!dictionaryValue.trim()} onClick={() => void addDictionaryWord()}>{t("projectSettings.addWord")}</button></div>}
        <div className="dictionary-words">{dictionaryWords.map((word) => <span className="dictionary-word" key={word}><code>{word}</code>{canManageDictionary && <button type="button" title={t("common.delete")} aria-label={`${t("common.delete")} ${word}`} onClick={() => void removeDictionaryWord(word)}><X size={13} /></button>}</span>)}{dictionaryWords.length === 0 && <span className="dictionary-empty">{t("projectSettings.dictionaryEmpty")}</span>}</div>
      </SettingsGroup>
    </section> : settingsTab === "terminal"
      ? <TerminalAppearanceSettings preferences={terminalDraft} onChange={applyTerminalPreferences} />
      : <section id="settings-panel-compiler" role="tabpanel" aria-labelledby="settings-tab-compiler">
      <div className="settings-section-title"><Settings size={15} /><strong>{t("projectSettings.compilerTab")}</strong></div>
      <p className="settings-description compiler-description">{t("projectSettings.compilerDescription")}</p>
      <dl className="settings-project-name"><dt>{t("projects.name")}</dt><dd>{project.name}</dd></dl>
      <label className="compiler-picker">{t("projectSettings.mainFile")}
        <span aria-hidden="true"><span>{invalidCurrentMainFile ? t("projectSettings.invalidMainFileOption", { path: mainFile }) : mainFile}</span><ChevronDown size={14} /></span>
        <select disabled={!canManage || savingCompiler || mainFileOptions === null || mainFileOptions.length === 0} value={mainFile} onChange={(event) => setMainFile(event.target.value)}>
          {invalidCurrentMainFile && <option value={mainFile} disabled>{t("projectSettings.invalidMainFileOption", { path: mainFile })}</option>}
          {displayedMainFileOptions.map((filePath) => <option value={filePath} key={filePath}>{filePath}</option>)}
        </select>
      </label>
      <label className="compiler-picker">{t(rcEnabled && rcFiles.length > 0 && site.allowProjectLatexmkrc !== false ? "projectSettings.defaultEngine" : "projectSettings.engine")}
        <span aria-hidden="true"><span>{engineAvailable ? LATEX_ENGINE_LABELS[engine] : LATEX_ENGINE_LABELS[engine] + " · " + t("projectSettings.toolStatus.unavailable")}</span><ChevronDown size={14} /></span>
        <select disabled={!canManage || savingCompiler} value={engineAvailable ? engine : ""} onChange={(event) => setEngine(event.target.value as Project["engine"])}>
          {!engineAvailable && <option value="" disabled>{LATEX_ENGINE_LABELS[engine]} · {t("projectSettings.toolStatus.unavailable")}</option>}
          {engineOptions.map((item) => <option key={item} value={item}>{LATEX_ENGINE_LABELS[item]}</option>)}
        </select>
      </label>
      <div className="editor-preference compiler-check-option"><label className="editor-checkbox"><input type="checkbox" disabled={!canManage || savingCompiler} checked={chktexEnabled} onChange={(event) => setChktexEnabled(event.target.checked)} /><FileCheck2 size={15} /><span>{t("chktex.enabled")}</span></label><p className="field-hint">{t("chktex.description")} <a href="https://www.nongnu.org/chktex/" target="_blank" rel="noreferrer">ChkTeX</a></p></div>
      {rcFiles.length > 0 && <div className="editor-preference latexmkrc-setting">
        <label className="editor-checkbox"><input type="checkbox" disabled={!canManage || savingCompiler || site.allowProjectLatexmkrc === false} checked={rcEnabled && site.allowProjectLatexmkrc !== false} onChange={(event) => setRcEnabled(event.target.checked)} /><FileCog size={15} /><span>{t("projectSettings.enableLatexmkrc")}</span></label>
        <p className="field-hint">{t("projectSettings.latexmkrcSource", { path: selectedRcPath })}</p>
        {site.allowProjectLatexmkrc === false ? <p className="field-hint">{t("projectSettings.latexmkrcUnavailable")}</p> : <p className="field-hint latexmkrc-warning"><AlertTriangle size={14} aria-hidden="true" /><span>{t("projectSettings.latexmkrcWarning")}</span></p>}
      </div>}
      <div className="editor-preference">
        <label className="tex-fmt-options-field"><span className="tex-fmt-options-heading"><span>{t("projectSettings.texFmtOptions")}</span><BrowserToolStatus compact name="tex-fmt" state={texFmtStatus} label={t(`projectSettings.toolStatus.${texFmtStatus.status}`)} reloadLabel={t("projectSettings.reloadTool")} onReload={reloadTexFmtRuntime} /></span><textarea className="tex-fmt-options-editor" rows={6} maxLength={MAX_TEX_FMT_CONFIG_LENGTH} spellCheck={false} disabled={!canManage || savingCompiler} value={texFmtConfig} placeholder={t("projectSettings.texFmtOptionsPlaceholder")} onChange={(event) => setTexFmtConfig(event.target.value)} /></label>
        <p className="field-hint">{t("projectSettings.formatterDescription")} <a href="https://www.npmjs.com/package/tex-fmt" target="_blank" rel="noreferrer">{t("projectSettings.formatterInstall")}</a> · <a href="https://github.com/FlamingTempura/bibtex-tidy" target="_blank" rel="noreferrer">{t("projectSettings.bibtexTidyInstall")}</a></p>
      </div>
      <div className="settings-actions">{canManage && <SaveButton className="settings-save" feedback={saveFeedback} saving={savingCompiler} onClick={() => void saveCompilerSettings()}>{t("projectSettings.saveCompiler")}</SaveButton>}</div>
      <CompilerVersions />
    </section>}
  </div></>;
}

/** A titled group of related settings within one settings tab. */
function SettingsGroup({ id, icon, title, children }: { id: string; icon: ReactNode; title: string; children: ReactNode }) {
  return <div className="settings-group" role="group" aria-labelledby={id}>
    <div className="settings-group-title" id={id}>{icon}<strong>{title}</strong></div>
    {children}
  </div>;
}
