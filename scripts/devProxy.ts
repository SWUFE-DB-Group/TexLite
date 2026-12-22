import type { ProxyOptions } from "vite";
import { withBasePath } from "../src/shared/basePath.js";
import { MCP_PATH } from "../src/shared/mcp.js";

/** Keep browser APIs, collaboration, and MCP on the same development instance. */
export function developmentProxy(basePath: string, backendPort = process.env.TEXLITE_DEV_SERVER_PORT || "3009"): Record<string, ProxyOptions> {
  const target = "http://127.0.0.1:" + backendPort;
  const mcpPath = withBasePath(basePath, MCP_PATH).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  return {
    [withBasePath(basePath, "/api/")]: { target, ws: true },
    ["^" + mcpPath + "(?:/downloads/(?:pdf|submission))?(?:\\?|$)"]: { target }
  };
}
