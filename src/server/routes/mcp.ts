import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireAdmin, requireUser } from "../auth.js";
import { browserOriginAllowed } from "../browserOrigin.js";
import type { DatabaseConnection } from "../db.js";
import { httpError } from "../http.js";
import type { McpService } from "../mcp.js";

function requireSameOrigin(request: FastifyRequest): void {
  if (request.headers["sec-fetch-site"] === "cross-site"
    || (request.headers.origin !== undefined && !browserOriginAllowed(request))) throw httpError(403, "MCP_SCOPE_FORBIDDEN");
}

export function registerMcpRoutes(app: FastifyInstance, db: DatabaseConnection, mcp: McpService): void {
  app.get("/api/me/mcp-tokens", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { status: mcp.status(), projects: mcp.tokens.activeProjectChoices(user), tokens: mcp.tokens.list(user) };
  });
  app.post("/api/me/mcp-tokens", { bodyLimit: 4096 }, (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    requireSameOrigin(request);
    const result = mcp.tokens.issue(user, request.body);
    request.log.info({ userId: user.id, tokenId: result.info.id }, "MCP token issued");
    return reply.code(201).send({ ...result, endpointPath: mcp.status().endpointPath });
  });
  app.post<{ Params: { id: string } }>("/api/me/mcp-tokens/:id/revoke", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    requireSameOrigin(request);
    if (!mcp.tokens.revoke(request.params.id, user)) throw httpError(404, "MCP_TOKEN_NOT_FOUND");
    request.log.info({ userId: user.id, tokenId: request.params.id }, "MCP token revoked");
    return { revoked: true };
  });
  app.delete<{ Params: { id: string } }>("/api/me/mcp-tokens/:id", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = requireUser(request, reply, db);
    if (!user) return;
    requireSameOrigin(request);
    if (!mcp.tokens.deleteInactive(request.params.id, user)) throw httpError(404, "MCP_TOKEN_NOT_FOUND");
    request.log.info({ userId: user.id, tokenId: request.params.id }, "MCP token deleted");
    return { deleted: true };
  });
  app.get("/api/admin/settings/mcp", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!requireAdmin(request, reply, db)) return;
    return mcp.status();
  });
  app.patch("/api/admin/settings/mcp", { bodyLimit: 4096 }, (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const admin = requireAdmin(request, reply, db);
    if (!admin) return;
    requireSameOrigin(request);
    const body = request.body as { enabled?: unknown } | null;
    if (typeof body?.enabled !== "boolean") throw httpError(400, "REQUEST_INVALID");
    const status = mcp.setEnabled(body.enabled);
    request.log.info({ userId: admin.id, enabled: status.enabled }, "MCP settings changed");
    return status;
  });
  app.get("/api/admin/mcp-tokens", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!requireAdmin(request, reply, db)) return;
    return { tokens: mcp.tokens.adminTokens() };
  });
  app.delete<{ Params: { id: string } }>("/api/admin/mcp-tokens/:id", (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const admin = requireAdmin(request, reply, db);
    if (!admin) return;
    requireSameOrigin(request);
    if (!mcp.tokens.revoke(request.params.id)) throw httpError(404, "MCP_TOKEN_NOT_FOUND");
    request.log.info({ userId: admin.id, tokenId: request.params.id }, "MCP token revoked by administrator");
    return { revoked: true };
  });
}
