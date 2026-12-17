import { beforeEach, describe, expect, it } from "vitest";
import { defaultEditorPreferences, loadEditorPreferences, preferredSpellCheckProvider, saveEditorPreferences } from "../src/client/editorPreferences";

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  clear(): void {
    this.values.clear();
  }
}

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });

describe("editor preference scope", () => {
  beforeEach(() => storage.clear());

  it("keeps working with defaults when the browser refuses storage", () => {
    const refuse = () => { throw new DOMException("Quota exceeded", "QuotaExceededError"); };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: refuse, setItem: refuse } });
    try {
      expect(() => saveEditorPreferences("alice", "project-one", { ...defaultEditorPreferences, fontSize: 20 })).not.toThrow();
      expect(loadEditorPreferences("alice", "project-one")).toEqual(defaultEditorPreferences);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    }
  });

  it("dims PDF paper by default and respects legacy and project choices", () => {
    expect(loadEditorPreferences("alice", "paper").dimPdfPaper).toBe(true);
    storage.setItem("texlite-dim-paper", "0");
    expect(loadEditorPreferences("alice", "paper").dimPdfPaper).toBe(false);
    saveEditorPreferences("alice", "paper", { ...defaultEditorPreferences, dimPdfPaper: false });
    storage.setItem("texlite-dim-paper", "1");
    expect(loadEditorPreferences("alice", "paper").dimPdfPaper).toBe(false);
  });

  it("keeps preferences isolated by user and project", () => {
    const aliceProjectOne = { ...defaultEditorPreferences, fontSize: 20, vimMode: true, formatOnCompile: true, joinParagraphLines: false, openFilesInTabs: true, showTooltips: true, dimPdfPaper: true, showPdfOutline: false };
    const bobProjectOne = { ...defaultEditorPreferences, fontSize: 12 };
    saveEditorPreferences("alice", "project-one", aliceProjectOne);
    saveEditorPreferences("bob", "project-one", bobProjectOne);

    expect(loadEditorPreferences("alice", "project-one")).toEqual(aliceProjectOne);
    expect(loadEditorPreferences("bob", "project-one")).toEqual(bobProjectOne);
    expect(loadEditorPreferences("alice", "project-two")).toEqual(defaultEditorPreferences);
  });

  it("uses defaults for missing preferences without losing valid saved values", () => {
    storage.setItem("texlite-editor-preferences:alice:paper", JSON.stringify({ fontSize: 18 }));
    expect(loadEditorPreferences("alice", "paper")).toEqual({ ...defaultEditorPreferences, fontSize: 18, showPdfOutline: true });
  });

  it("chooses Harper automatically when available without overriding a saved spelling choice", () => {
    storage.setItem("texlite-editor-preferences:alice:paper", JSON.stringify({ spellCheck: false }));
    expect(loadEditorPreferences("alice", "paper")).toMatchObject({ spellCheck: false, spellCheckProvider: "auto" });
    const defaults = loadEditorPreferences("alice", "another-paper");
    expect(defaults).toMatchObject({ spellCheck: true, spellCheckProvider: "auto" });
    expect(preferredSpellCheckProvider(defaults.spellCheckProvider, true)).toBe("harper");
    expect(preferredSpellCheckProvider(defaults.spellCheckProvider, false)).toBe("browser");
    for (const provider of ["browser", "harper"] as const) {
      saveEditorPreferences("alice", "paper", { ...defaultEditorPreferences, spellCheckProvider: provider });
      expect(loadEditorPreferences("alice", "paper").spellCheckProvider).toBe(provider);
    }
    expect(preferredSpellCheckProvider("browser", true)).toBe("browser");
  });

  it("enables citation hover by default and preserves an explicit choice", () => {
    expect(defaultEditorPreferences.citationHover).toBe(true);
    storage.setItem("texlite-editor-preferences:alice:paper", JSON.stringify({ citationHover: false }));
    expect(loadEditorPreferences("alice", "paper").citationHover).toBe(false);
    saveEditorPreferences("alice", "paper", { ...defaultEditorPreferences, citationHover: false });
    expect(loadEditorPreferences("alice", "paper").citationHover).toBe(false);
  });

  it("does not bind an obsolete theme value to a user or project", () => {
    storage.setItem("texlite-editor-preferences:alice:paper", JSON.stringify({ theme: "dark", fontSize: 18 }));
    const preferences = loadEditorPreferences("alice", "paper");
    expect(preferences.fontSize).toBe(18);
    expect(preferences).not.toHaveProperty("theme");
  });

  it("ignores obsolete local texFmtConfig values now stored at the project level", () => {
    storage.setItem("texlite-editor-preferences:alice:paper", JSON.stringify({
      texFmtConfig: "wrap = true\nwraplen = 90",
      formatOnCompile: true
    }));
    const preferences = loadEditorPreferences("alice", "paper");
    expect(preferences.formatOnCompile).toBe(true);
    expect(preferences.joinParagraphLines).toBe(true);
    expect(preferences).not.toHaveProperty("texFmtConfig");
  });
});
