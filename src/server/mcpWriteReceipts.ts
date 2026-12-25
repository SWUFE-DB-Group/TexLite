import type { DatabaseConnection } from "./db.js";
import { McpToolError } from "./mcpTokens.js";

export function uncertainMcpWrite(): McpToolError {
  return new McpToolError("WRITE_OUTCOME_UNCERTAIN", "The write could not be confirmed. Read the current state before deciding what to do; do not blindly retry.");
}

export function replayMcpWrite(db: DatabaseConnection, tokenId: string, key: string, digest: string): Record<string, unknown> | null {
  const receipt = db.prepare<[string, string], { request_digest: string; result_json: string | null }>(
    "SELECT request_digest, result_json FROM mcp_write_receipts WHERE token_id = ? AND key = ?"
  ).get(tokenId, key);
  if (!receipt) return null;
  if (receipt.request_digest !== digest) throw new McpToolError("IDEMPOTENCY_CONFLICT", "This key was already used for a different write.");
  if (!receipt.result_json) throw uncertainMcpWrite();
  return { ...JSON.parse(receipt.result_json) as Record<string, unknown>, replayed: true };
}

export function reserveMcpWrite(db: DatabaseConnection, tokenId: string, key: string, digest: string): void {
  const count = db.prepare<[string], { count: number }>("SELECT count(*) AS count FROM mcp_write_receipts WHERE token_id = ?")
    .get(tokenId)!.count;
  if (count >= 2_000) throw new McpToolError("WRITE_LIMIT", "This token has reached its write limit. Rotate it before continuing.");
  // Account tokens span independent project queues. Another project can win
  // this key while the caller awaits room initialization after the replay check.
  const inserted = db.prepare("INSERT INTO mcp_write_receipts (token_id, key, request_digest) VALUES (?, ?, ?) ON CONFLICT(token_id, key) DO NOTHING")
    .run(tokenId, key, digest);
  if (!inserted.changes) throw new McpToolError("IDEMPOTENCY_CONFLICT", "This key was already used for a different write.");
}

export function finishMcpWrite(db: DatabaseConnection, tokenId: string, key: string, result: Record<string, unknown>): void {
  db.prepare("UPDATE mcp_write_receipts SET result_json = ? WHERE token_id = ? AND key = ?").run(JSON.stringify(result), tokenId, key);
}
