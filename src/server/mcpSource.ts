import fs from "node:fs";
import { isMissingPathError } from "./files.js";
import { isTextContent } from "../shared/fileTypes.js";
import { McpToolError } from "./mcpTokens.js";
import { editorText } from "./sourceLines.js";
import { digestToken } from "./security.js";

export const maxMcpSourceBytes = 1024 * 1024;

export function mcpSourceVersion(projectId: string, relative: string, content: string): string {
  return digestToken(projectId + "\0" + relative + "\0" + content);
}

export function safeText(text: string, limit: number): string {
  if (Buffer.byteLength(text) > limit) throw new McpToolError("FILE_TOO_LARGE", "The text exceeds the MCP size limit.");
  if (/\p{Surrogate}/u.test(text) || !isTextContent(Buffer.from(text))) {
    throw new McpToolError("UNSUPPORTED_FILE", "Only UTF-8 text is supported.");
  }
  return editorText(text);
}

export function fileStat(absolute: string): fs.Stats {
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new McpToolError("INVALID_PATH", "Symbolic links are not available through MCP.");
    return stat;
  } catch (error) {
    if (isMissingPathError(error)) throw new McpToolError("NOT_FOUND", "The source path does not exist.");
    throw error;
  }
}
