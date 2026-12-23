import type { AgentId } from "../../shared/agentProtocol";
import antigravityIcon from "./icons/antigravity.svg";
import codexIcon from "./icons/codex.svg";
import "./agentIcon.css";

// Attribution and trademark notice: THIRD_PARTY_NOTICES.md.
const solidIcons = {
  opencode: { path: "M16 6H8v12h8V6zm4 16H4V2h16v20z" },
  claude: { path: "M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" }
};

export function AgentIcon({ agent, size = 18 }: { agent: AgentId; size?: number }) {
  // Self-contained SVGs keep gradient/mask IDs local even with many icons
  // on the page and a configured document base path.
  if (agent === "agy" || agent === "codex") return <img src={agent === "agy" ? antigravityIcon : codexIcon}
    width={size} height={size} className="agent-identity-icon" data-agent={agent} alt="" aria-hidden="true" draggable={false} />;
  return <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width={size} height={size}
    className="agent-identity-icon" data-agent={agent} fill={agent === "claude" ? "#D97757" : "currentColor"} aria-hidden="true" focusable="false">
    <path d={solidIcons[agent].path} fillRule="evenodd" clipRule="evenodd" />
  </svg>;
}
