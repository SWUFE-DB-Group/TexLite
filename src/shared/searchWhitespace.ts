/** Treat runs of whitespace as a single space, not as optional separators. */
export function foldSearchQuery(query: string): string | null {
  // Whitespace-only queries still match exact whitespace, e.g. indentation.
  return /\s/.test(query) && /\S/.test(query) ? query.replace(/\s+/g, " ") : null;
}

export function foldSearchWhitespace(source: string) {
  // Track offsets just after collapsed runs so a match covers the entire
  // original run and stays in the source's UTF-16 coordinates.
  const ends: number[] = [], removed: number[] = [];
  let totalRemoved = 0;
  const text = source.replace(/\s+/g, (run: string, from: number) => {
    if (run.length > 1) {
      ends.push(from - totalRemoved + 1);
      totalRemoved += run.length - 1;
      removed.push(totalRemoved);
    }
    return " ";
  });
  return {
    text,
    sourceOffset(position: number) {
      let lo = 0, hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ends[mid] <= position) lo = mid + 1;
        else hi = mid;
      }
      return position + (lo > 0 ? removed[lo - 1] : 0);
    }
  };
}
