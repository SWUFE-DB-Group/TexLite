import { forEachLatexLiteralSpan } from "../shared/latexLiterals";

function literalBlocks(text: string) {
  const blocks: { from: number; to: number; name: string }[] = [];
  forEachLatexLiteralSpan(text, (from, to, name) => {
    if (!name) return;
    let start = from;
    while (text[start - 1] === " " || text[start - 1] === "\t") start--;
    blocks.push({ from: start === 0 || text[start - 1] === "\n" ? start : from, to, name });
  });
  return blocks;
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
    if (block.name !== target.name) return null;
    parts.push(prose(formatted.slice(cursor, target.from), cursor), source.slice(block.from, block.to));
    cursor = target.to;
  }
  parts.push(prose(formatted.slice(cursor), cursor));
  return parts.join("");
}
