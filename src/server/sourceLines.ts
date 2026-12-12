/** CodeMirror counts every line separator as one UTF-16 unit. */
export function editorText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** Preserve the file's line ending convention without changing editor offsets. */
export function diskText(text: string, previous: string): string {
  const ending = previous.match(/\r\n?|\n/)?.[0];
  return ending && ending !== "\n" ? text.replaceAll("\n", ending) : text;
}
