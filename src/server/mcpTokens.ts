import { randomBytes, randomUUID } from "node:crypto";
import { mcpExpiryDays, type McpAdminTokenInfo, type McpProjectChoice, type McpTokenInfo } from "../shared/mcp.js";
import type { DatabaseConnection, UserRow } from "./db.js";
import { httpError } from "./http.js";
import { accessibleProject, canEdit, type AccessibleProject } from "./projects.js";
import { digestToken } from "./security.js";

interface TokenRow {
  id: string;
  user_id: string;
  project_id: string | null;
  name: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface McpIdentity {
  tokenId: string;
  userId: string;
  boundProjectId: string | null;
}

export class McpToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const tokenPattern = /^Bearer (tlmcp_[\w-]{43})$/i;
const tokenColumns = "id, user_id, project_id, name, created_at, expires_at, revoked_at";
const now = () => new Date().toISOString();
const projectChoicesSql = `
  SELECT p.id, p.name, CASE WHEN p.owner_id = @userId THEN 'owner' ELSE pm.permission END AS permission
  FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = @userId
  WHERE (p.owner_id = @userId OR pm.user_id IS NOT NULL)`;

export class McpTokens {
  constructor(private readonly db: DatabaseConnection, private readonly available: () => boolean) {}

  activeProjectChoices(user: UserRow): McpProjectChoice[] {
    return this.db.prepare<{ userId: string }, McpProjectChoice>(
      projectChoicesSql + ` AND NOT EXISTS (
        SELECT 1 FROM user_project_archives archive WHERE archive.user_id = @userId AND archive.project_id = p.id
      ) ORDER BY p.name COLLATE NOCASE, p.id`
    ).all({ userId: user.id });
  }

  listProjects(identity: McpIdentity, cursor: string, limit: number): { projects: McpProjectChoice[]; nextCursor: string | null } {
    const user = this.authorize(identity);
    if (identity.boundProjectId !== null) throw new McpToolError("FORBIDDEN", "This token is bound to a single project.");
    const page = this.db.prepare<{ userId: string; cursor: string; limit: number }, McpProjectChoice>(
      projectChoicesSql + " AND p.id > @cursor ORDER BY p.id LIMIT @limit"
    ).all({ userId: user.id, cursor, limit: limit + 1 });
    const projects = page.slice(0, limit);
    return { projects, nextCursor: page.length > limit ? projects.at(-1)!.id : null };
  }

  list(user: UserRow): McpTokenInfo[] {
    this.prune();
    return this.db.prepare<[string], TokenRow>("SELECT " + tokenColumns + " FROM mcp_tokens WHERE user_id = ? ORDER BY created_at DESC, id")
      .all(user.id).map(row => this.info(row, user));
  }

  issue(user: UserRow, body: unknown): { token: string; info: McpTokenInfo } {
    if (!this.available()) throw httpError(409, "MCP_UNAVAILABLE");
    const input = body as { name?: unknown; projectId?: unknown; expiresInDays?: unknown } | null;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    const expiresInDays = input?.expiresInDays === undefined ? 30 : input.expiresInDays;
    if (!name || name.length > 80 || /[\p{Surrogate}\u0000-\u001f\u007f]/u.test(name)
      || !input || Object.keys(input).some(key => !["name", "projectId", "expiresInDays"].includes(key))
      || (input.projectId !== null && (typeof input.projectId !== "string" || !input.projectId || input.projectId.length > 128))
      || !mcpExpiryDays.some(day => day === expiresInDays)) {
      throw httpError(400, "REQUEST_INVALID");
    }
    if (input.projectId !== null) {
      if (!accessibleProject(this.db, input.projectId, user)) throw httpError(404, "PROJECT_NOT_FOUND");
      // Archiving is personal and only affects selection for a new token.
      if (this.db.prepare("SELECT 1 FROM user_project_archives WHERE user_id = ? AND project_id = ?").get(user.id, input.projectId)) {
        throw httpError(409, "MCP_PROJECT_ARCHIVED");
      }
    }
    this.prune();
    const count = this.db.prepare<[string, string], { count: number }>(
      "SELECT count(*) AS count FROM mcp_tokens WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)"
    ).get(user.id, now())!.count;
    if (count >= 25) throw httpError(409, "MCP_TOKEN_LIMIT");
    const token = "tlmcp_" + randomBytes(32).toString("base64url");
    const row: TokenRow = {
      id: randomUUID(), user_id: user.id, project_id: input.projectId, name, created_at: now(),
      expires_at: expiresInDays === null ? null : new Date(Date.now() + Number(expiresInDays) * 86_400_000).toISOString(),
      revoked_at: null
    };
    this.db.prepare(`
      INSERT INTO mcp_tokens (id, digest, user_id, project_id, name, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, digestToken(token), row.user_id, row.project_id, name, row.created_at, row.expires_at);
    return { token, info: this.info(row, user) };
  }

  revoke(id: string, owner?: UserRow): boolean {
    return this.db.transaction(() => {
      const row = owner
        ? this.db.prepare("SELECT id FROM mcp_tokens WHERE id = ? AND user_id = ?").get(id, owner.id)
        : this.db.prepare("SELECT id FROM mcp_tokens WHERE id = ?").get(id);
      if (!row) return false;
      this.db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id);
      this.db.prepare("DELETE FROM mcp_write_receipts WHERE token_id = ?").run(id);
      return true;
    })();
  }

  deleteInactive(id: string, user: UserRow): boolean {
    return this.db.transaction(() => {
      const deleted = this.db.prepare(`
        DELETE FROM mcp_tokens WHERE id = ? AND user_id = ? AND (revoked_at IS NOT NULL OR expires_at <= ?)
      `).run(id, user.id, now());
      if (deleted.changes) return true;
      if (this.db.prepare("SELECT 1 FROM mcp_tokens WHERE id = ? AND user_id = ?").get(id, user.id)) {
        throw httpError(409, "MCP_TOKEN_REVOKE_REQUIRED");
      }
      return false;
    })();
  }

  adminTokens(): McpAdminTokenInfo[] {
    this.prune();
    return this.db.prepare<[], TokenRow>("SELECT " + tokenColumns + " FROM mcp_tokens ORDER BY created_at DESC, id")
      .all().flatMap(row => {
        const user = this.user(row.user_id);
        return user ? [{ ...this.info(row, user), username: user.username }] : [];
      });
  }

  authenticate(authorization: string | undefined): McpIdentity | null {
    const token = authorization?.match(tokenPattern)?.[1];
    if (!this.available() || !token) return null;
    const row = this.db.prepare<[string, string], TokenRow>(
      "SELECT " + tokenColumns + " FROM mcp_tokens WHERE digest = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)"
    ).get(digestToken(token), now());
    if (!row) return null;
    const user = this.user(row.user_id);
    if (!user || user.disabled || user.must_change_password) return null;
    return { tokenId: row.id, userId: row.user_id, boundProjectId: row.project_id };
  }

  authorize(identity: McpIdentity): UserRow {
    if (!this.available()) throw new McpToolError("MCP_UNAVAILABLE", "MCP is not available.");
    const row = this.db.prepare<[string, string, string | null, string], TokenRow>(
      "SELECT " + tokenColumns + " FROM mcp_tokens WHERE id = ? AND user_id = ? AND project_id IS ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)"
    ).get(identity.tokenId, identity.userId, identity.boundProjectId, now());
    const user = row && this.user(row.user_id);
    if (!user || user.disabled || user.must_change_password) throw new McpToolError("FORBIDDEN", "This token is no longer authorized.");
    return user;
  }

  authorizeProject(identity: McpIdentity, projectId: string, write = false): AccessibleProject {
    const user = this.authorize(identity);
    const project = identity.boundProjectId === null || identity.boundProjectId === projectId
      ? accessibleProject(this.db, projectId, user) : null;
    if (!project || (write && !canEdit(project))) throw new McpToolError("FORBIDDEN", "This token does not have the required project access.");
    return project;
  }

  discoveryAccess(identity: McpIdentity): void {
    if (identity.boundProjectId === null) this.authorize(identity);
    else this.authorizeProject(identity, identity.boundProjectId);
  }

  private user(id: string): UserRow | undefined {
    return this.db.prepare<[string], UserRow>("SELECT * FROM users WHERE id = ?").get(id);
  }

  private info(row: TokenRow, user: UserRow): McpTokenInfo {
    const project = row.project_id === null ? null : accessibleProject(this.db, row.project_id, user);
    const state = row.revoked_at ? "revoked" : row.expires_at && row.expires_at <= now() ? "expired"
      : (row.project_id !== null && !project) || user.disabled || user.must_change_password
        ? "noAccess" : this.available() ? "active" : "disabled";
    return { id: row.id, name: row.name, scope: row.project_id === null ? "all" : "project",
      projectName: project?.name ?? null, permission: project?.permission ?? null,
      createdAt: row.created_at, expiresAt: row.expires_at, state };
  }

  private prune(): void {
    // Expired/revoked metadata remains visible for 90 days; receipts are only
    // needed while their credentials can still authorize a write.
    const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();
    this.db.prepare("DELETE FROM mcp_tokens WHERE expires_at <= ? OR revoked_at <= ?").run(cutoff, cutoff);
    this.db.prepare("DELETE FROM mcp_write_receipts WHERE token_id IN (SELECT id FROM mcp_tokens WHERE expires_at <= ?)").run(now());
  }
}
