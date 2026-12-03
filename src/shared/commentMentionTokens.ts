import { foldUsername } from "./usernames.js";

const namePrefix = /^[\p{L}\p{N}_.-]*/u;
const nameCharacter = /[\p{L}\p{N}_.-]/u;

interface MentionToken {
  start: number;
  end: number;
  username: string;
}

function scanMention(value: string, start: number) {
  // Read the whole preceding Unicode code point, so an @ after a letter
  // outside the BMP still cannot be mistaken for the start of a token.
  const previous = value.charCodeAt(start - 1);
  const previousWidth = previous >= 0xdc00 && previous <= 0xdfff ? 2 : 1;
  if (start > 0 && nameCharacter.test(value.slice(Math.max(0, start - previousWidth), start))) return null;
  const delimited = value[start + 1] === "{";
  const nameStart = start + (delimited ? 2 : 1);
  const rawName = namePrefix.exec(value.slice(nameStart))![0];
  const username = delimited ? rawName : rawName.replace(/\.+$/, "");
  const nameEnd = nameStart + username.length;
  const closed = delimited && value[nameEnd] === "}";
  return { start, end: nameEnd + Number(closed), username, nameStart, nameEnd, complete: !delimited || closed };
}

/** Plain `@name.` ends in punctuation. `@{name.}` explicitly names an older account ending in a dot. */
export function* commentMentionTokens(value: string): IterableIterator<MentionToken> {
  for (let start = value.indexOf("@"); start >= 0; start = value.indexOf("@", start + 1)) {
    const token = scanMention(value, start);
    if (token?.complete && token.username) yield { start, end: token.end, username: token.username };
  }
}

export function commentMentionNames(value: string): Set<string> {
  return new Set(Array.from(commentMentionTokens(value), (token) => foldUsername(token.username)));
}

/** Completion filters by text to the left of the caret but replaces the whole token. */
export function commentMentionAtCaret(value: string, caret: number): { start: number; end: number; query: string } | null {
  if (caret <= 0) return null;
  const start = value.lastIndexOf("@", caret - 1);
  if (start === -1) return null;
  const token = scanMention(value, start);
  if (!token || caret < token.nameStart || caret > token.nameEnd) return null;
  return { start, end: token.end, query: value.slice(token.nameStart, caret) };
}

export function formatCommentMention(username: string): string {
  return username.endsWith(".") ? `@{${username}}` : `@${username}`;
}
