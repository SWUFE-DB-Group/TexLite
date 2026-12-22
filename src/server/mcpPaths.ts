import { safeRelativePath } from "./files.js";

export function visibleMcpName(name: string): boolean {
  return Boolean(name) && !name.startsWith(".") && !/[\p{Surrogate}\u0000-\u001f\u007f:\\]/u.test(name)
    && !/^(?:latexmkrc|id_(?:rsa|ecdsa|ed25519|dsa))$/i.test(name)
    && !/\.(?:env|pem|key|p12|pfx|jks|keystore)$/i.test(name);
}

export function visibleMcpPath(relative: string): boolean {
  try { return relative.split("/").every(visibleMcpName) && safeRelativePath(relative) === relative; }
  catch { return false; }
}
