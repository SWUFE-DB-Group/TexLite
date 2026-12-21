import { joinLatexParagraphs } from "./latexParagraphs";
import { restoreShieldedLatexLiteralBlocks, shieldLatexLiteralBlocks } from "./latexFormatterLiterals";
import { main } from "tex-fmt";
import type { TexFmtFailureKind, TexFmtResult } from "./latexFormatterProtocol";

export class LatexFormatterWorkerError extends Error {
  constructor(public readonly kind: TexFmtFailureKind, message: string) {
    super(message);
    this.name = "LatexFormatterWorkerError";
  }
}

export function formatTexSource(source: string, config: string, paragraphPrefix?: string): TexFmtResult {
  const shielded = shieldLatexLiteralBlocks(source);
  let result: unknown;
  try {
    result = main(shielded.text, config);
  } catch {
    throw new LatexFormatterWorkerError("format", "tex-fmt could not format this source. Check the TOML formatter options.");
  }
  if (!result || typeof result !== "object" || !("output" in result) || typeof result.output !== "string") {
    throw new LatexFormatterWorkerError("result", "tex-fmt returned an invalid formatting result.");
  }
  const logs = "logs" in result && typeof result.logs === "string" ? result.logs : "";
  const output = paragraphPrefix === undefined ? result.output : joinLatexParagraphs(result.output, paragraphPrefix);
  // Shielding prevents tex-fmt from wrapping or mis-closing non-verbatim code
  // blocks such as minted*, and restores every literal block byte-for-byte.
  return { output: restoreShieldedLatexLiteralBlocks(source, output, shielded) ?? source, logs };
}
