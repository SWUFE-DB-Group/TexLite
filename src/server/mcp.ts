import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { withBasePath } from "../shared/basePath.js";
import { MCP_DOWNLOAD_PATH, MCP_PATH, type McpStatus } from "../shared/mcp.js";
import { compileMainFile } from "./compileArtifacts.js";
import { compileRunIdPattern, sendMcpArtifact } from "./mcpArtifacts.js";
import { McpTokens, type McpIdentity } from "./mcpTokens.js";
import { isMcpTool, jsonObject, mapError, McpTools, relativePath, type McpToolContext } from "./mcpTools.js";
import { HttpError } from "./http.js";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxRequests = 12;
const maxDownloads = 4;
type RpcId = string | number | null;
type RpcResult = Record<string, unknown>;

function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(content: RpcResult, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(content) }], structuredContent: content,
    ...(isError ? { isError: true } : {}) };
}

export class McpService {
  readonly tokens: McpTokens;
  private readonly tools: McpTools;
  private enabled: boolean;
  private lifetime = new AbortController();
  private closing = false;

  constructor(private readonly context: McpToolContext, webApp: FastifyInstance,
    private readonly applicationVersion: string) {
    this.enabled = Boolean(context.db.prepare("SELECT 1 FROM mcp_settings WHERE id = 1 AND enabled = 1").get());
    this.tokens = new McpTokens(context.db, () => this.enabled && !this.closing);
    this.tools = new McpTools(context, this.tokens, event => webApp.log.info(event, "MCP tool call"),
      (err, directory) => webApp.log.warn({ err, directory }, "Could not remove a retired compile run"));
  }

  status(): McpStatus {
    return { enabled: this.enabled, endpointPath: withBasePath(this.context.config.basePath, MCP_PATH) };
  }

  setEnabled(enabled: boolean): McpStatus {
    if (!this.closing && this.enabled !== enabled) {
      this.context.db.prepare("INSERT INTO mcp_settings (id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled")
        .run(enabled ? 1 : 0);
      this.enabled = enabled;
      if (enabled) this.lifetime = new AbortController();
      else this.lifetime.abort();
    }
    return this.status();
  }

  close(): void {
    this.closing = true;
    this.lifetime.abort();
  }

  registerTransport(app: FastifyInstance): void {
    const authorized = new WeakMap<FastifyRequest, { identity: McpIdentity; signal: AbortSignal; connection: AbortSignal }>();
    let pending = 0;
    app.route({
      method: ["POST", "GET", "DELETE", "OPTIONS"],
      url: MCP_PATH,
      exposeHeadRoute: false,
      logLevel: "silent",
      bodyLimit: 7 * 1024 * 1024,
      errorHandler: (error, _request, reply) => {
        const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
        return reply.code(status).send(rpcError(null, status === 400 ? -32700 : -32600,
          status === 400 ? "Invalid JSON" : status === 413 ? "Request too large" : "Request rejected"));
      },
      onRequest: async (request, reply) => {
        reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
        if (!this.enabled || this.closing) return reply.code(404).send();
        // Native and server-side MCP clients may connect over any network.
        // No browser origins are authorized: deriving an allowlist from an
        // untrusted Host or proxy header would not protect against rebinding.
        if (request.headers.origin !== undefined) return reply.code(403).send();
        if (request.method === "OPTIONS") return reply.header("Allow", "POST").code(405).send();
        const identity = this.tokens.authenticate(request.headers.authorization);
        if (!identity) return reply.header("WWW-Authenticate", 'Bearer realm="TexLite MCP"').code(401).send();
        if (request.method !== "POST") return reply.header("Allow", "POST").code(405).send();
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) return reply.code(415).send();
        if (pending >= maxRequests) return reply.header("Retry-After", "1").code(429).send();
        pending++;
        // Once Node has consumed a complete request body, IncomingMessage
        // can close while the response is still in flight. Track the
        // response, so ordinary JSON POSTs don't cancel queued operations.
        const disconnected = new AbortController();
        reply.raw.once("close", () => { pending--; disconnected.abort(); });
        const connection = AbortSignal.any([disconnected.signal, this.lifetime.signal]);
        authorized.set(request, { identity, connection, signal: AbortSignal.any([connection, AbortSignal.timeout(30_000)]) });
      },
      handler: (request, reply) => {
        const auth = authorized.get(request);
        if (!auth) return reply.code(401).send();
        return this.handle(request, reply, auth.identity, auth.signal, auth.connection);
      }
    });
    this.registerDownloads(app);
  }

  private registerDownloads(app: FastifyInstance): void {
    let activeDownloads = 0;
    for (const kind of ["pdf", "submission"] as const) {
      app.get(MCP_DOWNLOAD_PATH + "/" + kind, { exposeHeadRoute: false, logLevel: "silent" }, async (request, reply) => {
        reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
        if (!this.enabled || this.closing) return reply.code(404).send();
        if (request.headers.origin !== undefined) return reply.code(403).send();
        const identity = this.tokens.authenticate(request.headers.authorization);
        if (!identity) return reply.header("WWW-Authenticate", 'Bearer realm="TexLite MCP"').code(401).send();
        const { projectId, mainFile: rawMain, runId, includeBbl } = request.query as Record<string, unknown>;
        if (typeof projectId !== "string" || !projectId || projectId.length > 128
          || typeof runId !== "string" || !compileRunIdPattern.test(runId)
          || (includeBbl !== undefined && (kind !== "submission" || includeBbl !== "1"))) {
          return reply.code(400).send({ code: "INVALID_ARGUMENT" });
        }
        const authorize = () => this.tokens.authorizeProject(identity, projectId);
        if (activeDownloads >= maxDownloads) return reply.header("Retry-After", "1").code(429).send({ code: "DOWNLOAD_BUSY" });
        const disconnected = new AbortController();
        const signal = AbortSignal.any([disconnected.signal, this.lifetime.signal]);
        activeDownloads++;
        reply.raw.once("close", () => { activeDownloads--; disconnected.abort(); });
        try {
          const project = authorize();
          const relative = relativePath(rawMain, "mainFile");
          const mainFile = compileMainFile(this.context.config, projectId, project.main_file, relative);
          if (!mainFile) return reply.code(400).send({ code: "MAIN_DOCUMENT_INVALID" });
          return await sendMcpArtifact(this.context.config, this.context.db, reply, kind, projectId, mainFile, runId,
            includeBbl === "1", signal, authorize);
        } catch (error) {
          if (reply.raw.destroyed) return reply;
          const mapped = mapError(error);
          const status = signal.aborted ? 404 : error instanceof HttpError ? error.statusCode
            : mapped.code === "FORBIDDEN" ? 403 : mapped.code === "INVALID_ARGUMENT" || mapped.code === "INVALID_PATH" ? 400 : 500;
          return reply.code(status).send({ code: mapped.code });
        }
      });
    }
  }

  private async handle(request: FastifyRequest, reply: FastifyReply, identity: McpIdentity, signal: AbortSignal,
    connection: AbortSignal): Promise<unknown> {
    if (signal.aborted) return reply.code(404).send();
    const body = request.body;
    if (!jsonObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method.length
      || (body.id !== undefined && typeof body.id !== "string" && !Number.isSafeInteger(body.id))) {
      return reply.code(400).send(rpcError(null, -32600, "Invalid Request"));
    }
    const version = request.headers["mcp-protocol-version"];
    const id = (body.id ?? null) as RpcId;
    if (version !== undefined && (typeof version !== "string" || !versions.includes(version))) {
      return reply.code(400).send(rpcError(id, -32600, "Unsupported MCP-Protocol-Version"));
    }
    if (body.id === undefined) {
      // Do not execute tools as side effects of an unacknowledged notification.
      return reply.code(202).send();
    }
    const success = (result: unknown) => reply.send({ jsonrpc: "2.0", id, result });
    const invalid = () => reply.send(rpcError(id, -32602, "Invalid params"));
    if (body.params !== undefined && !jsonObject(body.params)) return invalid();
    const params = body.params ?? {};
    if (body.method === "initialize" || body.method === "ping") {
      try { this.tokens.discoveryAccess(identity); }
      catch { return reply.code(403).send(rpcError(id, -32600, "Project access is not available")); }
      if (body.method === "ping") return success({});
      if (typeof params.protocolVersion !== "string" || !jsonObject(params.capabilities) || !jsonObject(params.clientInfo)
        || typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") return invalid();
      return success({ protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: "texlite", version: this.applicationVersion } });
    }
    if (body.method === "tools/list") {
      try { return success({ tools: this.tools.list(identity) }); }
      catch { return reply.code(403).send(rpcError(id, -32600, "Project access is not available")); }
    }
    if (body.method === "tools/call") {
      if (!isMcpTool(params.name) || (params.arguments !== undefined && !jsonObject(params.arguments))) return invalid();
      // Once admitted the shared compile is not cancelled by a lost client.
      // Connected clients may wait for the configured compiler/queue timeout.
      const toolSignal = params.name === "compile_project" ? connection : signal;
      try { return success(toolResult(await this.tools.call(identity, params.name, params.arguments ?? {}, toolSignal))); }
      catch (error) {
        const { code, message } = mapError(error);
        return success(toolResult({ code, message }, true));
      }
    }
    return reply.send(rpcError(id, -32601, "Method not found"));
  }
}
