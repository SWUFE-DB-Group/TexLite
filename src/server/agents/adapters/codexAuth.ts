import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";

const MAX_AUTH_BYTES = 256 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

interface CodexLogin {
  contents: string;
  lastRefresh: number;
  issuer: string;
  subject: string;
  workspace: string;
}

async function readChatGptLogin(file: string): Promise<CodexLogin | undefined> {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > MAX_AUTH_BYTES) return;
    const contents = await fs.readFile(file, "utf8");
    const auth = object(JSON.parse(contents));
    if (auth?.auth_mode !== "chatgpt" || typeof auth.last_refresh !== "string") return;
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(auth.last_refresh)) return;
    const lastRefresh = Date.parse(auth.last_refresh);
    const tokens = object(auth.tokens);
    if (!Number.isFinite(lastRefresh) || !nonempty(tokens?.access_token) || !nonempty(tokens?.refresh_token)) return;
    const jwt = nonempty(tokens?.id_token)?.split(".");
    if (jwt?.length !== 3 || !jwt[1]) return;
    // Compare identity metadata from local Codex-owned files, not email or
    // workspace alone. Codex still validates and uses the actual credentials.
    const claims = object(JSON.parse(Buffer.from(jwt[1], "base64url").toString("utf8")));
    const issuer = nonempty(claims?.iss);
    const subject = nonempty(claims?.sub);
    const workspace = nonempty(tokens?.account_id);
    if (issuer && subject && workspace) return { contents, lastRefresh, issuer, subject, workspace };
  } catch {
    // Missing, unreadable and malformed files do not justify replacement.
    // In particular, JSON errors may include credential text; don't log them.
  }
}

/** Adopt a newer saved login before resuming, without touching the host store. */
export async function refreshCodexAuth(hostFile: string, taskFile: string): Promise<void> {
  const [host, task] = await Promise.all([readChatGptLogin(hostFile), readChatGptLogin(taskFile)]);
  if (!host || !task || host.lastRefresh <= task.lastRefresh
    || host.issuer !== task.issuer || host.subject !== task.subject || host.workspace !== task.workspace) return;

  // Stage in the task home with private permissions, then replace atomically.
  const temporary = `${taskFile}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(host.contents); }
    finally { await handle.close(); }
    await fs.rename(temporary, taskFile);
  } finally { await fs.rm(temporary, { force: true }); }
}
