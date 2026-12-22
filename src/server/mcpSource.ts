import { digestToken } from "./security.js";

export const maxMcpSourceBytes = 1024 * 1024;

export function mcpSourceVersion(projectId: string, relative: string, content: string): string {
  return digestToken(projectId + "\0" + relative + "\0" + content);
}
