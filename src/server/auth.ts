import type { FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseConnection, UserRow } from "./db.js";
import { apiError } from "./http.js";
import { digestToken } from "./security.js";

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  avatarStyle: string | null;
  role: "admin" | "user";
  disabled: boolean;
  mustChangePassword: boolean;
  canCreateProjects: boolean;
  createdAt: string;
}

export function publicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    avatarStyle: user.avatar_style ?? null,
    role: user.role,
    disabled: Boolean(user.disabled),
    mustChangePassword: Boolean(user.must_change_password),
    canCreateProjects: Boolean(user.can_create_projects) || user.role === "admin",
    createdAt: user.created_at
  };
}

/** Account preferences belong to the signed-in user, not the user directory. */
export function accountUser(user: UserRow, db: DatabaseConnection): PublicUser & { showProjectCounts: boolean; githubTokenConfigured: boolean } {
  const githubTokenConfigured = Boolean(db.prepare(
    "SELECT 1 FROM user_github_settings WHERE user_id = ? AND token_ciphertext IS NOT NULL"
  ).get(user.id));
  return { ...publicUser(user), showProjectCounts: user.show_project_counts !== 0, githubTokenConfigured };
}

const requestUserCache = new WeakMap<FastifyRequest, UserRow | null>();

/** Refresh after a long operation when authorization may have changed meanwhile. */
export function currentUser(request: FastifyRequest, db: DatabaseConnection, refresh = false): UserRow | null {
  if (!refresh && requestUserCache.has(request)) {
    return requestUserCache.get(request) ?? null;
  }
  const token = request.cookies.texlite_session;
  if (!token) {
    requestUserCache.set(request, null);
    return null;
  }
  const row = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_style, u.password_hash,
      u.role, u.disabled, u.must_change_password, u.can_create_projects, u.show_project_counts, u.created_at FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ? AND u.disabled = 0
  `).get(digestToken(token), new Date().toISOString()) as UserRow | undefined;
  const user = row ?? null;
  requestUserCache.set(request, user);
  return user;
}

export function requireUser(
  request: FastifyRequest,
  reply: FastifyReply,
  db: DatabaseConnection
): UserRow | null {
  const user = currentUser(request, db);
  if (!user) {
    void apiError(reply, 401, "AUTH_REQUIRED");
    return null;
  }
  return user;
}

export function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  db: DatabaseConnection
): UserRow | null {
  const user = requireUser(request, reply, db);
  if (!user) return null;
  if (user.role !== "admin") {
    void apiError(reply, 403, "ADMIN_REQUIRED");
    return null;
  }
  return user;
}
