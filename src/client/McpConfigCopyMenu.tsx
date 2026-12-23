import { useRef } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AGENT_LABELS, type AgentId } from "../shared/agentProtocol";
import { AgentIcon } from "./agents/AgentIcon";

const clients = ["claude", "codex", "opencode", "agy"] as const;

function clientConfig(client: AgentId, url: string): string {
  const json = (value: object) => JSON.stringify(value, null, 2);
  switch (client) {
    case "claude":
      return json({ mcpServers: { texlite: {
        type: "http", url, headers: { Authorization: "Bearer ${TEXLITE_MCP_TOKEN}" }
      } } });
    case "codex":
      return `[mcp_servers.texlite]\nurl = ${JSON.stringify(url)}\nbearer_token_env_var = "TEXLITE_MCP_TOKEN"\n`;
    case "opencode":
      return json({ mcp: { servers: { texlite: {
        type: "remote", url, oauth: false, protocol: "legacy",
        headers: { Authorization: "Bearer {env:TEXLITE_MCP_TOKEN}" }
      } } } });
    case "agy":
      return json({ mcpServers: { texlite: {
        serverUrl: url, headers: { Authorization: "Bearer YOUR_TEXLITE_MCP_TOKEN" }
      } } });
  }
}

export function McpConfigCopyMenu({ endpoint, open, onOpenChange, copied, onCopy }: {
  endpoint: string;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  copied: boolean;
  onCopy: (config: string) => void;
}) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  return <DropdownMenu.Root modal={false} open={open} onOpenChange={onOpenChange}>
    <DropdownMenu.Trigger asChild>
      <button ref={trigger} type="button" className="dialog-action-button" aria-label={t("mcp.copyConfig")}>
        {copied ? <Check aria-hidden size={14} /> : <Copy aria-hidden size={14} />}
        <span role="status">{t(copied ? "mcp.copied" : "mcp.copyConfig")}</span>
        <ChevronDown aria-hidden size={13} />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal container={trigger.current?.closest<HTMLElement>('[role="dialog"]')}>
      <DropdownMenu.Content className="mcp-config-options" align="start" sideOffset={4} collisionPadding={8}>
        {clients.map(client => {
          const label = client === "opencode" ? `${AGENT_LABELS[client]} 2.x` : AGENT_LABELS[client];
          return <DropdownMenu.Item key={client} textValue={label} className="mcp-config-option"
            onSelect={() => onCopy(clientConfig(client, endpoint))}>
            <AgentIcon agent={client} size={16} />{label}
          </DropdownMenu.Item>;
        })}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
