import { LATEX_ENGINES, LATEX_ENGINE_LABELS } from "./latexEngines.js";

export const COMPILER_VERSION_TOOLS = [
  { id: "texlive", name: "TeX Live" },
  ...LATEX_ENGINES.map((id) => ({ id, name: LATEX_ENGINE_LABELS[id] })),
  { id: "latexmk", name: "latexmk" },
  { id: "latexdiff", name: "latexdiff" },
  { id: "bibtex", name: "BibTeX" },
  { id: "biber", name: "Biber" },
  { id: "texcount", name: "TeXcount" },
  { id: "chktex", name: "ChkTeX" }
] as const;

export interface CompilerToolVersion {
  id: typeof COMPILER_VERSION_TOOLS[number]["id"];
  version: string | null;
}

export interface CompilerVersionsResponse {
  tools: CompilerToolVersion[];
}
