import type { ProjectIconColor } from "./projectIcons.js";

export interface McpStatus {
  enabled: boolean;
  /** Mount-aware path on the same origin as the TexLite site. */
  endpointPath: string;
}

export const MCP_PATH = "/mcp";
export const MCP_DOWNLOAD_PATH = MCP_PATH + "/downloads";
export const MCP_GUIDE_URL = "https://github.com/SWUFE-DB-Group/TexLite/blob/main/MCP.md";
export type McpProjectPermission = "owner" | "edit" | "read";

export interface McpProjectSummary {
  id: string;
  name: string;
  permission: McpProjectPermission;
}

export interface McpProjectChoice extends McpProjectSummary {
  icon: string | null;
  iconColor: ProjectIconColor;
}

export interface McpTokenInfo {
  id: string;
  name: string;
  scope: "project" | "all";
  projectName: string | null;
  permission: McpProjectPermission | null;
  createdAt: string;
  expiresAt: string | null;
  state: "active" | "revoked" | "expired" | "disabled" | "noAccess";
}

export interface McpAdminTokenInfo extends McpTokenInfo {
  username: string;
}

export interface McpTokenSettings {
  status: McpStatus;
  projects: McpProjectChoice[];
  tokens: McpTokenInfo[];
}

export const mcpExpiryDays = [30, 90, 180, null] as const;
