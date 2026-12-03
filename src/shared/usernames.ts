/** New account names use only ASCII letters, digits, periods, underscores and hyphens. */
export function isValidUsername(name: string): boolean {
  return name.length > 0 && name.length <= 64 && !name.endsWith(".") && !/[^A-Za-z0-9._-]/.test(name);
}

/** Match SQLite's NOCASE collation, including for existing non-ASCII names. */
export function foldUsername(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
