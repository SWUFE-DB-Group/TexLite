import { maskLatexLiteralContent } from "../shared/latexLiterals";

// Unknown environments may use line-oriented syntax (tables, poems, code, etc.).
const proseEnvironments = new Set([
  "document", "abstract", "quote", "quotation", "itemize", "enumerate", "description",
  "theorem", "lemma", "proof", "definition", "remark", "example", "corollary", "proposition"
]);
const inlineStart = /^\\(?:emph|text(?:bf|it|tt|normal|sc|sf|rm)|(?:auto|text|par|foot)?cite[tp]?|(?:auto|eq|page|c|C)?ref|url|href|footnote|LaTeX|TeX)\b/;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？；：、（）《》「」『』【】“”]/u;

/** Join soft breaks only. The prefix provides lexical context for selections,
 * but no part of it is returned to the editor. */
export function joinLatexParagraphs(output: string, prefix = ""): string {
  if (!output.includes("\n")) return output;
  const source = prefix + output;
  const masked = maskLatexLiteralContent(source);
  const environments: string[] = [];
  let math = "";
  let braces = 0;
  let ignored = false;
  let nonProseDepth = 0;
  let previousWasProse = false;
  let start = 0;
  const parts: string[] = [];
  for (const line of source.split("\n")) {
    const end = start + line.length;
    const visible = masked.slice(start, end);
    const text = line.trim();
    let prose = !!text && visible === line && nonProseDepth === 0 && !math && !braces && !ignored
      && (!text.startsWith("\\") || inlineStart.test(text)) && !/^[{}\[\]&#]|\\$/.test(text);
    for (const match of visible.matchAll(/\\(begin|end)\s*\{\s*([^{}%\s]+)\s*\}|\\[a-zA-Z@]+|\\.|\$\$?|[{}%&]/g)) {
      const token = match[0];
      if (token === "$$" || token === "\\[" || token === "\\]") prose = false;
      if (token === "%") {
        prose = false;
        const comment = visible.slice(match.index);
        if (/^%\s*(?:tex-fmt|fmt):\s*(?:off|skip-begin)\b/i.test(comment)) ignored = true;
        if (/^%\s*(?:tex-fmt|fmt):\s*(?:on|skip-end)\b/i.test(comment)) ignored = false;
        break;
      }
      if (ignored) continue;
      if (match[1]) {
        prose = false;
        if (match[1] === "begin") {
          environments.push(match[2]);
          if (!proseEnvironments.has(match[2])) nonProseDepth++;
        } else if (environments.at(-1) === match[2]) {
          environments.pop();
          if (!proseEnvironments.has(match[2])) nonProseDepth--;
        }
      } else if (token === "\\begin" || token === "\\end") {
        // An environment delimiter split across lines cannot be classified safely.
        return output;
      } else if (token === "{") braces++;
      else if (token === "}") braces = Math.max(0, braces - 1);
      else if (token === math) math = "";
      else if (!math && (token === "$" || token === "$$")) math = token;
      else if (token === "\\(" || token === "\\[") math = token === "\\(" ? "\\)" : "\\]";
      if (/^(?:&|\\(?:\\|item|par|newline|linebreak|break|section|subsection|chapter|label|input|include|endinput))$/.test(token)) prose = false;
      if (token === "\\obeylines" || token === "\\endinput" || token === "\\catcode") return output;
    }
    if (end >= prefix.length) {
      const selected = line.slice(Math.max(0, prefix.length - start));
      const eligible = prose && !math && !braces && nonProseDepth === 0;
      if (eligible && previousWasProse) {
        const last = parts.pop()!;
        let cut = last.length;
        while (cut && /[ \t\r]/.test(last[cut - 1])) cut--;
        const left = last.slice(0, cut);
        const next = selected.replace(/^[ \t]+/, "");
        // Keep the TeX word separator except between adjacent CJK characters.
        const adjacentCjk = cjk.test(left.match(/.$/u)?.[0] ?? "") && cjk.test(next.match(/^./u)?.[0] ?? "");
        parts.push(left, adjacentCjk ? "" : " ");
        parts.push(next);
      } else {
        if (parts.length) parts.push("\n");
        parts.push(selected);
      }
      previousWasProse = eligible && !!selected.trim();
    }
    start = end + 1;
  }
  return parts.join("");
}
