import { safeRelativePath } from "./files.js";
import { McpToolError } from "./mcpTokens.js";

export type McpProjectCheck = () => { latexmkrc: string | null };

// The owner may select a configuration with an ordinary text extension.
// Compare the whole source path, including on case-insensitive volumes.
export function mcpProjectConfigMatcher(latexmkrc: string | null): (relative: string) => boolean {
  if (!latexmkrc) return () => false;
  const configured = safeRelativePath(latexmkrc);
  if (process.platform !== "win32" && process.platform !== "darwin") return relative => relative === configured;
  const folded = configured.normalize().toLowerCase();
  return relative => relative.normalize().toLowerCase() === folded;
}

export function requireMcpProjectPath(relative: string, latexmkrc: string | null): void {
  if (latexmkrc && mcpProjectConfigMatcher(latexmkrc)(relative)) {
    throw new McpToolError("INVALID_PATH", "Use an allowed project-relative source path.");
  }
}

export function visibleMcpName(name: string): boolean {
  return Boolean(name) && !name.startsWith(".") && !/[\p{Surrogate}\u0000-\u001f\u007f:\\]/u.test(name)
    && !/^(?:latexmkrc|id_(?:rsa|ecdsa|ed25519|dsa))$/i.test(name)
    && !/\.(?:env|pem|key|p12|pfx|jks|keystore)$/i.test(name);
}

export function visibleMcpPath(relative: string): boolean {
  try { return relative.split("/").every(visibleMcpName) && safeRelativePath(relative) === relative; }
  catch { return false; }
}
