import http from "node:http";
import https from "node:https";
import { httpError, HttpError } from "./http.js";

const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_CACHE_MS = 7 * 24 * 60 * 60_000;

export interface DownloadedProjectTemplate {
  archive: Buffer;
  /** An absolute deadline; null means the archive must stay request-local. */
  cacheUntil: number | null;
}

export function templateUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 4096) throw httpError(400, "TEMPLATE_URL_INVALID");
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw httpError(400, "TEMPLATE_URL_INVALID"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw httpError(400, "TEMPLATE_URL_INVALID");
  url.hash = "";
  return url;
}

function sharedCacheDeadline(url: URL, headers: http.IncomingHttpHeaders, now: number): number | null {
  // Query parameters can carry credentials of any name. A path can also be
  // signed, so require the origin to opt into shared caching on every hop.
  if (url.search || headers["set-cookie"] || /(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(headers.vary ?? "")) return null;
  const policy = headers["cache-control"] ?? "";
  const parts = policy.match(/(?:[^",]|"(?:\\.|[^"\\])*")+/g) ?? [];
  if (parts.join(",") !== policy) return null;
  const directives = new Map<string, string>();
  for (const part of parts) {
    const [rawName, ...value] = part.trim().split("=");
    const name = rawName.trim().toLowerCase();
    if (directives.has(name)) return null;
    directives.set(name, value.join("=").trim().replace(/^"([^"]*)"$/, "$1"));
  }
  if (["no-store", "private", "no-cache"].some((directive) => directives.has(directive))) return null;
  if (directives.get("public") !== "" && !directives.has("s-maxage")) return null;
  const maxAge = directives.get("s-maxage") ?? directives.get("max-age");
  const date = Date.parse(headers.date ?? "");
  const responseDate = Number.isFinite(date) ? date : now;
  const age = Math.max(Number(headers.age) * 1000 || 0, now - responseDate, 0);
  let remaining = MAX_CACHE_MS;
  if (maxAge !== undefined) {
    if (!/^\d+$/.test(maxAge)) return null;
    remaining = Math.min(remaining, Number(maxAge) * 1000 - age);
  } else if (headers.expires !== undefined) {
    const lifetime = Date.parse(headers.expires) - responseDate;
    remaining = Math.min(remaining, lifetime - age);
  }
  return remaining > 0 ? now + remaining : null;
}

/** Network access follows host policy; no browser cookies or host credentials are forwarded. */
export async function downloadProjectTemplate(value: unknown, maxBytes: number, cancellation?: AbortSignal): Promise<DownloadedProjectTemplate> {
  let url = templateUrl(value);
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  const tooLarge = () => httpError(400, "TEMPLATE_DOWNLOAD_TOO_LARGE", { size: Math.floor(maxBytes / 1024 / 1024) });
  let cacheUntil: number | null = Infinity;
  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      signal.throwIfAborted();
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const request = (url.protocol === "https:" ? https : http).request(url, {
          signal,
          headers: { Accept: "application/zip, application/octet-stream;q=0.9, */*;q=0.1", "User-Agent": "TexLite" }
        }, resolve);
        request.on("error", reject);
        request.end();
      });
      if (cacheUntil !== null) {
        const deadline = sharedCacheDeadline(url, response.headers, Date.now());
        cacheUntil = deadline === null ? null : Math.min(cacheUntil, deadline);
      }
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        const location = response.headers.location;
        response.destroy();
        if (!location || redirects === MAX_REDIRECTS) throw httpError(400, "TEMPLATE_DOWNLOAD_FAILED");
        url = templateUrl(new URL(location, url).href);
        continue;
      }
      if (response.statusCode !== 200) { response.destroy(); throw httpError(400, "TEMPLATE_DOWNLOAD_FAILED"); }
      if (Number(response.headers["content-length"]) > maxBytes) { response.destroy(); throw tooLarge(); }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > maxBytes) { response.destroy(); throw tooLarge(); }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return { archive: Buffer.concat(chunks, bytes), cacheUntil };
    }
    throw httpError(400, "TEMPLATE_DOWNLOAD_FAILED");
  } catch (error) {
    cancellation?.throwIfAborted();
    if (timeout.aborted) throw httpError(408, "TEMPLATE_DOWNLOAD_TIMEOUT");
    if (error instanceof HttpError) throw error;
    throw httpError(400, "TEMPLATE_DOWNLOAD_FAILED");
  }
}
