import type { AgentId } from "./agentProtocol.js";
import type { AppLocale } from "./locales.js";

export const agentReviewFocus = ["writing", "spelling", "logic", "experiments", "methods"] as const;
export type AgentReviewFocus = typeof agentReviewFocus[number];
export const agentReviewNoteLimit = 1500;
export const agentReviewCommentLimit = 1500;

// Output languages are independent of the TexLite interface locales. Use
// autonyms in the picker and explicit language names in the agent prompt.
export const agentReviewLanguages = {
  ar: ["العربية", "Arabic"],
  bn: ["বাংলা", "Bengali"],
  "zh-Hans": ["简体中文", "Simplified Chinese"],
  "zh-Hant": ["繁體中文", "Traditional Chinese"],
  cs: ["Čeština", "Czech"],
  da: ["Dansk", "Danish"],
  nl: ["Nederlands", "Dutch"],
  en: ["English", "English"],
  fil: ["Filipino", "Filipino"],
  fi: ["Suomi", "Finnish"],
  fr: ["Français", "French"],
  de: ["Deutsch", "German"],
  el: ["Ελληνικά", "Greek"],
  he: ["עברית", "Hebrew"],
  hi: ["हिन्दी", "Hindi"],
  hu: ["Magyar", "Hungarian"],
  id: ["Bahasa Indonesia", "Indonesian"],
  it: ["Italiano", "Italian"],
  ja: ["日本語", "Japanese"],
  ko: ["한국어", "Korean"],
  ms: ["Bahasa Melayu", "Malay"],
  nb: ["Norsk bokmål", "Norwegian Bokmål"],
  fa: ["فارسی", "Persian"],
  pl: ["Polski", "Polish"],
  pt: ["Português", "Portuguese"],
  ro: ["Română", "Romanian"],
  ru: ["Русский", "Russian"],
  es: ["Español", "Spanish"],
  sv: ["Svenska", "Swedish"],
  ta: ["தமிழ்", "Tamil"],
  th: ["ไทย", "Thai"],
  tr: ["Türkçe", "Turkish"],
  uk: ["Українська", "Ukrainian"],
  ur: ["اردو", "Urdu"],
  vi: ["Tiếng Việt", "Vietnamese"]
} as const;

export type AgentReviewLanguage = keyof typeof agentReviewLanguages;
export const isAgentReviewLanguage = (value: unknown): value is AgentReviewLanguage =>
  typeof value === "string" && Object.hasOwn(agentReviewLanguages, value);
export const defaultAgentReviewLanguage = (locale: AppLocale): AgentReviewLanguage => locale === "zh" ? "zh-Hans" : locale;

export type AgentReviewScope =
  | { kind: "project" }
  | { kind: "file"; path: string }
  | { kind: "section"; path: string; from: number; version: string };

export interface AgentReviewSection {
  from: number;
  line: number;
  title: string;
  level: number;
  kind?: "abstract";
}

export interface AgentReviewOptions {
  agents: AgentId[];
  file: { path: string; version: string; sections: AgentReviewSection[] } | null;
}

export interface AgentReviewDraft {
  id: string;
  path: string;
  line: number;
  column: number;
  quote: string;
  content: string;
}

export interface AgentReviewResult {
  id: string;
  agentId: AgentId;
  drafts: AgentReviewDraft[];
  filesReviewed: number;
  partial: boolean;
  omittedDrafts: number;
}

export type AgentReviewDecision = "publish" | "reject";
