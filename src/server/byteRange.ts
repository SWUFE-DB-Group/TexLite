/** One byte range; multiple ranges are intentionally unsupported. */
export function parseByteRange(value: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!value) return null;
  const trimmed = value.trim();
  const separator = trimmed.indexOf("=");
  if (separator <= 0) return null;
  // RFC 9110 §14.1 & §14.2: range units are case-insensitive and unknown units must be ignored.
  if (trimmed.slice(0, separator).toLowerCase() !== "bytes") return null;
  const match = /^(\d*)-(\d*)$/.exec(trimmed.slice(separator + 1));
  if (!match || (!match[1] && !match[2]) || size < 1) return "invalid";
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return "invalid";
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) return "invalid";
  return { start, end: Math.min(requestedEnd, size - 1) };
}

export interface IfRangeValidators {
  etag?: string;
  lastModified?: string;
  /** RFC 9110 §13.1.5 & §8.8.2.2: an HTTP-date matches only when it is a strong validator. */
  lastModifiedStrong?: boolean;
}

/**
 * RFC 9110 §13.1.5: evaluate an If-Range precondition.
 * Returns true when Range may be evaluated (header absent or strong validator matches),
 * and false when Range must be ignored so the full representation is returned.
 */
export function ifRangeMatches(value: string | string[] | undefined, validators?: IfRangeValidators): boolean {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || !validators) return false;
  if (trimmed.startsWith('"')) {
    return Boolean(validators.etag?.startsWith('"') && trimmed === validators.etag);
  }
  if (/^w\//i.test(trimmed)) return false;
  return Boolean(validators.lastModifiedStrong && validators.lastModified && trimmed === validators.lastModified);
}
