import i18n from "./i18n";
import { appPath } from "./basePath";
import { appLocale } from "../shared/locales";

export interface ApiRequestInit extends RequestInit {
  /**
   * Requests used to discover the initial route must not redirect an
   * unauthenticated deep link to the dashboard. The caller can retry them
   * after login instead.
   */
  suppressSessionExpired?: boolean;
}

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: string | null = null, public readonly body: unknown = null) {
    super(message);
  }
}

/** A request was cancelled through its AbortSignal; callers usually ignore it. */
export function isAbortError(error: unknown): error is Error {
  return error instanceof Error && error.name === "AbortError";
}

/** Normalize raw fetch failures for the few endpoints that stream non-JSON. */
export function normalizeNetworkError(error: unknown): Error {
  if (isAbortError(error) || error instanceof ApiError) return error;
  return new ApiError(i18n.t("network.requestFailed"), 0, "NETWORK_ERROR");
}

function isFormData(body: BodyInit | null | undefined): boolean {
  return typeof FormData !== "undefined" && body instanceof FormData;
}

export async function api<T>(url: string, options: ApiRequestInit = {}): Promise<T> {
  return apiWithDecoder(url, options, "application/json", (response) => response.json() as Promise<T>);
}

export async function apiPdf(url: string, options: ApiRequestInit = {}): Promise<{ blob: Blob; filename: string | null }> {
  return apiDownload(url, "application/pdf", options);
}

export async function apiDownload(url: string, mime: string, options: ApiRequestInit = {}): Promise<{ blob: Blob; filename: string | null }> {
  return apiWithDecoder(url, options, mime, async (response) => ({
    blob: await response.blob(), filename: downloadFilename(response.headers.get("Content-Disposition"))
  }));
}

function downloadFilename(disposition: string | null): string | null {
  if (!disposition) return null;
  const encoded = /;\s*filename\*=UTF-8''([^;\s"]+)\s*$/i.exec(disposition)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); }
    catch { /* Fall back to the plain name if the extended name is malformed. */ }
  }
  return /;\s*filename="([^"]+)"/i.exec(disposition)?.[1] ?? null;
}

async function apiWithDecoder<T>(url: string, options: ApiRequestInit, mime: string, decode: (response: Response) => Promise<T>): Promise<T> {
  const { suppressSessionExpired = false, ...requestOptions } = options;
  const headers = new Headers(requestOptions.headers);
  if (!headers.has("Accept-Language")) {
    headers.set("Accept-Language", appLocale(i18n.resolvedLanguage));
  }
  if (requestOptions.body && !isFormData(requestOptions.body) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  let response: Response;
  try {
    response = await fetch(appPath(url), {
      ...requestOptions,
      headers
    });
  } catch (error) {
    // Route changes intentionally abort outstanding requests. Preserve that
    // signal for callers; every other transport exception becomes a friendly,
    // localized API error instead of exposing raw browser text.
    throw normalizeNetworkError(error);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (response.ok) {
    if (contentType.includes(mime)) {
      try { return await decode(response); }
      catch (error) {
        if (isAbortError(error)) throw error;
      }
    }
    throw new ApiError(i18n.t("network.invalidResponse"), response.status, "INVALID_RESPONSE");
  }
  let body: unknown = null;
  if (contentType.includes("application/json")) {
    try {
      body = await response.json();
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new ApiError(i18n.t("network.invalidResponse"), response.status, "INVALID_RESPONSE");
    }
  }
  if (response.status === 401 && !suppressSessionExpired && typeof window !== "undefined") {
    window.dispatchEvent(new Event("texlite:session-expired"));
  }
  throw new ApiError(localizedResponseError(body, response.status), response.status, responseErrorCode(body), body);
}

/** Multipart upload helper with byte-level progress reporting (XHR exposes upload progress; fetch does not). */
export function apiUpload<T>(
  url: string,
  body: FormData,
  options: { onProgress?: (loaded: number, total: number | null) => void; onUploadComplete?: () => void; signal?: AbortSignal } = {}
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const signal = options.signal;
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const abort = () => xhr.abort();
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    xhr.open("POST", appPath(url), true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Accept-Language", appLocale(i18n.resolvedLanguage));
    xhr.upload.addEventListener("progress", (event) => {
      options.onProgress?.(event.loaded, event.lengthComputable ? event.total : null);
    });
    xhr.upload.addEventListener("load", () => options.onUploadComplete?.());
    xhr.addEventListener("load", () => {
      cleanup();
      const contentType = xhr.getResponseHeader("content-type") ?? "";
      let responseBody: unknown = null;
      if (contentType.includes("application/json")) {
        try { responseBody = JSON.parse(xhr.responseText) as unknown; }
        catch { reject(new ApiError(i18n.t("network.invalidResponse"), xhr.status, "INVALID_RESPONSE")); return; }
      } else if (xhr.status >= 200 && xhr.status < 300) {
        reject(new ApiError(i18n.t("network.invalidResponse"), xhr.status, "INVALID_RESPONSE"));
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("texlite:session-expired"));
        reject(new ApiError(localizedResponseError(responseBody, xhr.status), xhr.status, responseErrorCode(responseBody), responseBody));
        return;
      }
      resolve(responseBody as T);
    });
    xhr.addEventListener("error", () => { cleanup(); reject(normalizeNetworkError(new Error("Upload failed"))); });
    xhr.addEventListener("abort", () => {
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError"));
    });
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(body);
  });
}

export function localizedResponseError(body: unknown, status: number, fallbackKey = "errors.request"): string {
  const serverMessage = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
    ? body.error : "";
  const code = responseErrorCode(body);
  if (code) {
    const key = ({
      AUTH_REQUIRED: "auth.sessionExpired",
      ADMIN_REQUIRED: "users.adminRequired",
      HISTORY_VERSION_NOT_FOUND: "apiErrors.historyVersionNotFound",
      HISTORY_FILE_NOT_FOUND: "apiErrors.historyFileNotFound",
      HISTORY_OBJECT_MISSING: "apiErrors.historyObjectMissing",
      HISTORY_TARGET_CONFLICT: "apiErrors.historyTargetConflict",
      HISTORY_RESTORE_SETTINGS_CONFLICT: "history.restoreSettingsConflict",
      HISTORY_FILE_PREVIEW_UNSUPPORTED: "apiErrors.historyPreviewUnsupported",
      GIT_UNAVAILABLE: "apiErrors.gitUnavailable",
      FORMAT_FAILED: "apiErrors.formatFailed",
      PROJECT_TRANSFER_FORBIDDEN: "projects.transferForbidden",
      PROJECT_TRANSFER_TARGET_INVALID: "projects.transferTargetInvalid",
      PROJECT_TRANSFER_SELF: "projects.transferSelf",
      MAIN_DOCUMENT_INVALID: "apiErrors.mainDocumentInvalid",
      COMMENT_CONTENT_CHANGED: "editor.commentContentChanged",
      COMPILE_SNAPSHOT_BUSY: "apiErrors.compileSnapshotBusy",
      SUBMISSION_PACKAGE_UNAVAILABLE: "editor.submission.runChanged",
      COMPILE_CLEAN_BUSY: "editor.cleanBusy",
      CITATION_INVALID: "citationErrors.invalid",
      CITATION_TOO_LARGE: "citationErrors.tooLarge",
      CITATION_NOT_FOUND: "citationErrors.notFound",
      CITATION_KEY_EXISTS: "citationErrors.keyExists",
      CITATION_TAG_NOT_FOUND: "citationErrors.tagNotFound",
      CITATION_CONFLICT: "citationErrors.conflict",
      WORD_COUNT_FAILED: "editor.wordCountFailed",
      WORD_COUNT_SOURCE_INVALID: "editor.wordCountSourceInvalid",
      WORD_COUNT_SOURCE_TOO_LARGE: "editor.wordCountSourceTooLarge",
      WORD_COUNT_UNAVAILABLE: "editor.wordCountUnavailable",
      CHK_TEX_UNAVAILABLE: "chktex.unavailable",
    } as Record<string, string>)[code] ?? `errors.codes.${code}`;
    if (i18n.exists(key)) return i18n.t(key, { status, ...(typeof body === "object" && body !== null ? body : {}) });
  }
  if (serverMessage) return serverMessage;
  return i18n.t(fallbackKey, { status });
}

export function responseErrorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("code" in body) || typeof body.code !== "string") return null;
  return body.code;
}
