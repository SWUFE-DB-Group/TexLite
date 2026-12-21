import { forEachLatexLiteralSpan } from "../shared/latexLiterals";

interface LiteralBlock {
  from: number;
  to: number;
  name: string;
  closed: boolean;
}

export interface ShieldedLatexLiteralBlocks {
  text: string;
  blocks: readonly LiteralBlock[];
  marker: string;
  tokens: readonly string[];
}

function literalBlocks(text: string): LiteralBlock[] {
  const blocks: LiteralBlock[] = [];
  forEachLatexLiteralSpan(text, (from, to, name, closed) => {
    if (!name) return;
    let start = from;
    while (text[start - 1] === " " || text[start - 1] === "\t") start--;
    blocks.push({ from: start === 0 || text[start - 1] === "\n" ? start : from, to, name, closed });
  });
  return blocks;
}

/** Replace literal environments with collision-free verbatim placeholders before
 * calling tex-fmt so it never wraps, indents, or splits non-verbatim code bodies. */
export function shieldLatexLiteralBlocks(source: string): ShieldedLatexLiteralBlocks {
  const blocks = literalBlocks(source);
  if (!blocks.length) return { text: source, blocks, marker: "", tokens: [] };
  const prefix = "TEXLITE_LITERAL_BLOCK_";
  const used = new Set<number>();
  for (const match of source.matchAll(/TEXLITE_LITERAL_BLOCK_([0-9]+)_/g)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value)) used.add(value);
  }
  let nonce = 0;
  while (used.has(nonce)) nonce += 1;
  const marker = `${prefix}${nonce}_`;
  const parts: string[] = [];
  const tokens: string[] = [];
  let cursor = 0;
  for (const [index, block] of blocks.entries()) {
    const token = `${marker}${index}__`;
    tokens.push(token);
    const original = source.slice(block.from, block.to);
    const placeholder = !block.closed
      ? `\\begin{verbatim}\n${token}`
      : original.includes("\n")
        ? `\\begin{verbatim}\n${token}\n\\end{verbatim}`
        : `\\begin{verbatim}${token}\\end{verbatim}`;
    parts.push(source.slice(cursor, block.from), placeholder);
    cursor = block.to;
  }
  parts.push(source.slice(cursor));
  return { text: parts.join(""), blocks, marker, tokens };
}

function placeholderBody(slice: string, closed: boolean): string | null {
  const open = /^[\t ]*\\begin\{verbatim\}/.exec(slice);
  if (!open) return null;
  let inner = slice.slice(open[0].length);
  if (closed) {
    const close = /\\end\{verbatim\}$/.exec(inner);
    if (!close) return null;
    inner = inner.slice(0, close.index);
  }
  return inner.trim();
}

/** Splice original literal environments back over their verified placeholders. */
export function restoreShieldedLatexLiteralBlocks(
  source: string,
  formatted: string,
  shielded: ShieldedLatexLiteralBlocks
): string | null {
  if (!shielded.blocks.length) return formatted;
  const targets = literalBlocks(formatted);
  if (targets.length !== shielded.blocks.length) return null;
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, target] of targets.entries()) {
    const block = shielded.blocks[index];
    if (target.name !== "verbatim" || target.closed !== block.closed) return null;
    const prose = formatted.slice(cursor, target.from);
    if (prose.includes(shielded.marker)) return null;
    const body = placeholderBody(formatted.slice(target.from, target.to), target.closed);
    if (body !== shielded.tokens[index]) return null;
    parts.push(prose, source.slice(block.from, block.to));
    cursor = target.to;
  }
  const tail = formatted.slice(cursor);
  if (tail.includes(shielded.marker)) return null;
  parts.push(tail);
  return parts.join("");
}

/** Format prose around literal environments, never copy from a modified literal body. */
export function restoreLatexLiteralBlocks(
  source: string, formatted: string, prose = (text: string, _from: number) => text
): string | null {
  const blocks = literalBlocks(source);
  const targets = literalBlocks(formatted);
  if (blocks.length !== targets.length) return null;
  if (!blocks.length) return prose(formatted, 0);
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, target] of targets.entries()) {
    const block = blocks[index];
    if (block.name !== target.name || block.closed !== target.closed) return null;
    parts.push(prose(formatted.slice(cursor, target.from), cursor), source.slice(block.from, block.to));
    cursor = target.to;
  }
  parts.push(prose(formatted.slice(cursor), cursor));
  return parts.join("");
}
