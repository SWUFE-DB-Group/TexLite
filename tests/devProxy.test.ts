import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { expect, it, vi } from "vitest";
import { developmentProxy } from "../scripts/devProxy";

it("defaults every development route to port 3009 instead of the production port", () => {
  vi.stubEnv("TEXLITE_DEV_SERVER_PORT", undefined);
  try {
    const proxy = developmentProxy("/");
    expect(proxy["/api/"]).toEqual({ target: "http://127.0.0.1:3009", ws: true });
    expect(proxy["^/mcp(?:/downloads/(?:pdf|submission))?(?:\\?|$)"]).toEqual({ target: "http://127.0.0.1:3009" });
  } finally { vi.unstubAllEnvs(); }
});

it("proxies the prefixed API and MCP to the same backend without rewriting the path", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-vite-proxy-"));
  const backend = createHttpServer((request, reply) => {
    reply.setHeader("Content-Type", "application/json");
    reply.end(JSON.stringify({ path: request.url, method: request.method, authorization: request.headers.authorization }));
  });
  let vite: ViteDevServer | undefined;
  try {
    await new Promise<void>((resolve, reject) => { backend.once("error", reject); backend.listen(0, "127.0.0.1", resolve); });
    const { port } = backend.address() as AddressInfo;
    vite = await createViteServer({
      configFile: false, root, base: "/tools/tex.lite/", logLevel: "silent",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { host: "127.0.0.1", hmr: false, watch: null, proxy: developmentProxy("/tools/tex.lite", String(port)) }
    });
    await vite.listen(0);
    const origin = "http://127.0.0.1:" + (vite.httpServer!.address() as AddressInfo).port;
    const api = await fetch(origin + "/tools/tex.lite/api/config");
    expect(await api.json()).toEqual({ path: "/tools/tex.lite/api/config", method: "GET" });
    const mcp = await fetch(origin + "/tools/tex.lite/mcp?probe=1", {
      method: "POST", headers: { authorization: "Bearer fixture-token" }, body: "{}"
    });
    expect(await mcp.json()).toEqual({ path: "/tools/tex.lite/mcp?probe=1", method: "POST", authorization: "Bearer fixture-token" });
    const download = await fetch(origin + "/tools/tex.lite/mcp/downloads/pdf?runId=fixture", {
      headers: { authorization: "Bearer fixture-token" }
    });
    expect(await download.json()).toEqual({ path: "/tools/tex.lite/mcp/downloads/pdf?runId=fixture", method: "GET", authorization: "Bearer fixture-token" });
    for (const unrelated of ["/tools/tex.lite/mcp-guide", "/tools/texXlite/mcp", "/mcp"]) {
      expect((await fetch(origin + unrelated, { method: "POST" })).status).toBe(404);
    }
  } finally {
    await vite?.close();
    if (backend.listening) await new Promise<void>(resolve => backend.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
