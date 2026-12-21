/**
 * A bounded, machine-readable view of a latexmk transcript.
 *
 * The process result is deliberately passed to the parser.  latexmk runs
 * several tools and may print an error-looking message from an intermediate
 * pass even when the final PDF was produced successfully.  The exit/result
 * status is therefore authoritative for the error list; the transcript is
 * still retained separately for users who need all details.
 */

export type CompileDiagnosticSeverity = "warning" | "error";
export type CompileDiagnosticPhase = "pdflatex" | "xelatex" | "lualatex" | "bibtex" | "biber" | "latexmk" | "system" | "unknown";
export type CompileDiagnosticOutcome = "succeeded" | "failed" | null;

export interface CompileDiagnostic {
  severity: CompileDiagnosticSeverity;
  phase: CompileDiagnosticPhase;
  message: string;
  raw: string;
  file?: string;
  windowsPath?: boolean;
  line?: number;
  column?: number;
}

export interface CompileDiagnostics {
  warnings: CompileDiagnostic[];
  errors: CompileDiagnostic[];
}

interface MutableDiagnostic extends CompileDiagnostic {
  order: number;
  latexPass?: number;
}

const toolPattern = /^(pdflatex|xelatex|lualatex|bibtex|biber)(?=\s|$)/i;
const commandPattern = /\b(pdflatex|xelatex|lualatex|bibtex|biber)\b/i;
const rulePassPattern = /^Run number \d+ of rule ['"]([^'"]+)['"]$/i;
const engineBanner = /^This is (pdfTeX|XeTeX|Lua(?:HB)?TeX)\b/i;
const locationPattern = /^(?<file>(?:[A-Za-z]:[\\/])?[^:\r\n]+):(?<line>\d+)(?::(?<column>\d+))?:\s*(?<rest>.*)$/;
const inputLinePattern = /\bon input line (?<line>\d+)\b/i;
const latexLinePattern = /^l\.(?<line>\d+)\b/;

export function parseCompileDiagnostics(log: string, outcome: CompileDiagnosticOutcome = null, mainFile?: string): CompileDiagnostics {
  const resolvedOutcome: CompileDiagnosticOutcome = outcome ?? (hasSuccessfulLatexmkResult(log) ? "succeeded" : null);
  // Keep separate budgets so a noisy pass cannot hide a later error or
  // exhaust the warning budget of the final LaTeX pass.
  const failures = new DiagnosticIndex();
  const general = new DiagnosticIndex();
  const pass = new DiagnosticIndex();
  let order = 0;
  // A TeX "! ..." often gets its location several lines later. Index it
  // only once that location is known, or at the next diagnostic/pass.
  let pendingBang: MutableDiagnostic | undefined;
  const flushBang = () => {
    if (pendingBang) failures.add(pendingBang);
    pendingBang = undefined;
  };
  const addDiagnostic = (input: CompileDiagnostic & { latexPass?: number }) => {
    flushBang();
    const index = input.severity === "error" ? failures : input.latexPass === undefined ? general : pass;
    index.add({ ...input, order: order++ });
  };
  let activePhase: CompileDiagnosticPhase = "unknown";
  let currentFile = mainFile;
  let latexPass = 0;
  let hasRulePass = false;
  let hasEngineBanner = false;
  const beginPass = (phase: CompileDiagnosticPhase) => {
    activePhase = phase;
    if (isLatexPhase(phase)) { ++latexPass; pass.clear(); }
    hasEngineBanner = false;
    currentFile = mainFile;
    flushBang();
  };

  for (const [raw] of log.matchAll(/[^\r\n]+/g)) {
    const line = raw.slice(0, 4096).trim();
    if (!line) continue;
    const rule = line.match(rulePassPattern)?.[1];
    if (rule) {
      const tool = rule.match(toolPattern)?.[1];
      beginPass(tool ? tool.toLowerCase() as CompileDiagnosticPhase : "unknown");
      hasRulePass = true;
      continue;
    }
    const command = line.match(commandPattern);
    if (/^Running\s+['"]/i.test(line) && (command || hasRulePass)) {
      if (!hasRulePass && command) beginPass(command[1].toLowerCase() as CompileDiagnosticPhase);
      hasRulePass = false;
      const texArgument = [...line.matchAll(/(?:['"]|\s)([^\s'"]+\.tex)(?:['"]|\s|$)/gi)].at(-1)?.[1];
      if (texArgument) currentFile = texArgument.replaceAll("\\", "/");
      flushBang();
      continue;
    }
    const banner = line.match(engineBanner)?.[1]?.toLowerCase();
    if (banner) {
      if (hasEngineBanner || !isLatexPhase(activePhase)) {
        beginPass(banner === "pdftex" ? "pdflatex" : banner === "xetex" ? "xelatex" : "lualatex");
      }
      hasEngineBanner = true;
      hasRulePass = false;
    }
    // stdout and stderr can interleave; latexmk's own messages do not end a TeX pass.
    const phase = /^Latexmk:/i.test(line) ? "latexmk" : activePhase;

    const located = parseLocatedLine(line);
    if (located) {
      currentFile = located.file;
      // With -file-line-error, TeX errors such as "Undefined control sequence."
      // have a location but no Error: prefix. Infer severity only on a failed pass.
      const severity = located.severity ?? (
        resolvedOutcome === "failed" && isLatexPhase(phase) && /\.[a-z0-9]+$/i.test(located.file) && located.message
          ? "error" : undefined
      );
      if (severity) {
        addDiagnostic({
          severity,
          phase,
          message: located.message,
          raw: line,
          file: located.file,
          line: located.line,
          column: located.column,
          latexPass: isLatexPhase(phase) ? latexPass : undefined
        });
        continue;
      }
    }

    const packageDiagnostic = parsePackageLine(line);
    if (packageDiagnostic) {
      addDiagnostic({
        ...packageDiagnostic,
        phase,
        raw: line,
        file: currentFile,
        line: lineFromMessage(packageDiagnostic.message),
        latexPass: isLatexPhase(phase) ? latexPass : undefined
      });
      continue;
    }

    const latexDiagnostic = parseLatexLine(line);
    if (latexDiagnostic) {
      addDiagnostic({
        ...latexDiagnostic,
        phase: phase === "unknown" ? "pdflatex" : phase,
        raw: line,
        file: currentFile,
        line: lineFromMessage(latexDiagnostic.message),
        latexPass: isLatexPhase(phase) ? latexPass : undefined
      });
      continue;
    }

    if (/^!\s+/.test(line)) {
      flushBang();
      pendingBang = {
        order: order++,
        severity: "error",
        phase: phase === "unknown" ? "pdflatex" : phase,
        message: line.slice(2).trim(),
        raw: line,
        file: currentFile,
        latexPass: isLatexPhase(phase) ? latexPass : undefined
      };
      continue;
    }

    const texLocation = line.match(latexLinePattern);
    if (texLocation && pendingBang) {
      pendingBang.line = Number(texLocation.groups?.line);
      flushBang();
      continue;
    }

    const warning = parseGenericWarning(line);
    if (warning) {
      addDiagnostic({
        ...warning,
        phase,
        raw: line,
        file: currentFile,
        line: lineFromMessage(warning.message),
        latexPass: isLatexPhase(phase) ? latexPass : undefined
      });
      continue;
    }

    if (isLatexmkFailure(line)) {
      addDiagnostic({
        severity: "error",
        phase: "latexmk",
        message: line.replace(/^Latexmk:\s*/i, "").trim(),
        raw: line
      });
    }
  }

  flushBang();
  // A successful process/PDF is the source of truth.  Do not report a stale
  // BibTeX error from an earlier pass as a compile error after latexmk has
  // completed successfully.
  const errors = resolvedOutcome === "succeeded" ? [] : failures.items;
  const warnings = [...general.items, ...pass.items].sort((a, b) => a.order - b.order).slice(0, MAX_DIAGNOSTICS);
  const hasUndefinedDetail = warnings.some((item) => /^(?:Citation|Reference)\b.*\bundefined\b/i.test(item.message));
  if (resolvedOutcome === "failed" && errors.length === 0) {
    const fallback: MutableDiagnostic = {
      severity: "error",
      phase: "system",
      message: "Compilation failed without a parsed diagnostic; inspect the raw log.",
      raw: "",
      order: order++
    };
    errors.push(fallback);
  }
  return {
    warnings: publicDiagnostics(hasUndefinedDetail ? warnings.filter((item) => !/^There were undefined (?:references|citations)\.?$/i.test(item.message)) : warnings),
    errors: publicDiagnostics(errors)
  };
}

function hasSuccessfulLatexmkResult(log: string): boolean {
  let upToDate = false;
  let pdf = false;
  for (const [line] of log.matchAll(/[^\r\n]+/g)) {
    const lower = line.toLowerCase();
    const targets = lower.indexOf("latexmk: all targets ");
    const output = lower.indexOf("output written on ");
    if (targets >= 0 && lower.includes(" are up-to-date", targets)) upToDate = true;
    if (output >= 0 && lower.includes(".pdf", output)) pdf = true;
    if (upToDate && pdf) return true;
  }
  return false;
}

function parseLocatedLine(line: string): {
  file: string;
  line: number;
  column?: number;
  severity?: CompileDiagnosticSeverity;
  message: string;
} | null {
  const match = line.match(locationPattern);
  if (!match?.groups) return null;
  const rest = match.groups.rest;
  // Start at the first tool name, avoiding an unanchored rescan of the
  // entire suffix for every occurrence of "LaTeX" in a malformed line.
  const tool = rest.search(/\b(?:LaTeX|Package|Class|pdfTeX|XeTeX|LuaTeX)\s/i);
  const marker = rest.match(/^(?<severity>Error|Warning):\s*(?<message>.*)$/i)?.groups
    ?? (tool < 0 ? undefined : rest.slice(tool).match(/^[^:]*\s(?<severity>Error|Warning):\s*(?<message>.*)$/i)?.groups);
  const diagnostic = marker
    ? { severity: marker.severity.toLowerCase() as CompileDiagnosticSeverity, message: marker.message.trim() }
    : parseGenericWarning(rest) ?? { message: rest };
  return {
    file: match.groups.file.replaceAll("\\", "/"),
    line: Number(match.groups.line),
    column: match.groups.column ? Number(match.groups.column) : undefined,
    ...diagnostic
  };
}

function parsePackageLine(line: string): { severity: CompileDiagnosticSeverity; message: string } | null {
  const match = line.match(/^(?:Package|Class)\s+[^\s:][^:]*\s(?<severity>Error|Warning):\s*(?<message>.*)$/i);
  if (!match?.groups) return null;
  return { severity: match.groups.severity.toLowerCase() as CompileDiagnosticSeverity, message: match.groups.message.trim() };
}

function parseLatexLine(line: string): { severity: CompileDiagnosticSeverity; message: string } | null {
  const match = line.match(/^(?:LaTeX(?:\s[^:]*)?\s|(?:pdfTeX|XeTeX|LuaTeX)\s+)(?<severity>Error|Warning):\s*(?<message>.*)$/i);
  if (!match?.groups) return null;
  return { severity: match.groups.severity.toLowerCase() as CompileDiagnosticSeverity, message: match.groups.message.trim() };
}

function parseGenericWarning(line: string): { severity: "warning"; message: string } | null {
  if (/^(?:Overfull|Underfull)\b/i.test(line) || /^(?:pdfTeX|XeTeX|LuaTeX)\s+warning\b/i.test(line)) {
    return { severity: "warning", message: line };
  }
  return null;
}

function lineFromMessage(message: string): number | undefined {
  const match = message.match(inputLinePattern);
  return match?.groups?.line ? Number(match.groups.line) : undefined;
}

function isLatexmkFailure(line: string): boolean {
  return /^Latexmk:.*(?:\bErrors?,|did not complete making targets|failure)/i.test(line)
    || /^Collected error summary/i.test(line)
    || /^error, and then rerun latexmk/i.test(line)
    || /\b(?:fatal error|emergency stop|no output pdf|no pages of output)\b/i.test(line)
    || /\b(?:bibtex|biber) errors?:/i.test(line);
}

const MAX_DIAGNOSTICS = 1000;

class DiagnosticIndex {
  readonly items: MutableDiagnostic[] = [];
  private files = new Map<string | undefined, number>();
  private first = new Map<string, MutableDiagnostic>();
  private locations = new Set<string>();

  clear(): void {
    this.items.length = 0;
    this.files.clear();
    this.first.clear();
    this.locations.clear();
  }

  add(item: MutableDiagnostic): void {
    if (this.items.length >= MAX_DIAGNOSTICS) return;
    // The same long file name may apply to thousands of very short lines.
    if (!this.files.has(item.file)) this.files.set(item.file, this.files.size);
    const key = JSON.stringify([item.phase, this.files.get(item.file), item.message]);
    const first = this.first.get(key);
    if (first && item.line === undefined) return;
    if (item.line !== undefined) {
      const location = key + ":" + item.line + ":" + item.column;
      if (this.locations.has(location)) return;
      this.locations.add(location);
      if (first && first.line === undefined) {
        first.line = item.line;
        first.column = item.column;
        return;
      }
    }
    if (!first) this.first.set(key, item);
    this.items.push(item);
  }
}

function publicDiagnostics(items: MutableDiagnostic[]): CompileDiagnostic[] {
  return items.map(({ order: _order, latexPass: _latexPass, ...item }) =>
    process.platform === "win32" && item.file ? { ...item, windowsPath: true } : item);
}

function isLatexPhase(phase: CompileDiagnosticPhase): boolean {
  return phase === "pdflatex" || phase === "xelatex" || phase === "lualatex";
}
