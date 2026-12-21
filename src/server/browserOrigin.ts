import type { FastifyRequest } from "fastify";

function requestProtocol(request: FastifyRequest): "http" | "https" | null {
  const raw = request.headers["x-forwarded-proto"];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim().toLowerCase();
  if (first === "https" || first === "http") return first;
  return request.protocol === "https" || request.protocol === "http" ? request.protocol : null;
}

/** Reflect the external client scheme, including multi-hop reverse proxies. */
export function isSecureRequest(request: FastifyRequest): boolean {
  return requestProtocol(request) === "https";
}

/** Cookie-authenticated WebSockets must originate from this deployment. */
export function browserOriginAllowed(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  const host = request.headers.host;
  const protocol = requestProtocol(request);
  if (typeof origin !== "string" || !origin || typeof host !== "string" || !host || !protocol || /[\s/?#@\\]/.test(host)) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    const expected = new URL(`${protocol}://${host}`);
    return parsed.protocol === `${protocol}:` && parsed.origin === origin && parsed.origin === expected.origin;
  } catch { return false; }
}
