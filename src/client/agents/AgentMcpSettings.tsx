import { useEffect, useId, useRef, useState } from "react";
import { ArrowUpRight, BookOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MCP_GUIDE_URL, type McpStatus } from "../../shared/mcp";
import { api } from "../api";
import { errorMessage } from "../errors";
import { McpIcon } from "../McpIcon";

const settingsUrl = "/api/admin/settings/mcp";

export function AgentMcpSettings() {
  const { t } = useTranslation();
  const titleId = useId();
  const helpId = useId();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setSettingsError("");
    void api<McpStatus>(settingsUrl, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setStatus(value);
    }).catch(reason => {
      if (!controller.signal.aborted) setSettingsError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [settingsAttempt]);

  const toggle = async (enabled: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setSettingsError("");
    try { setStatus(await api<McpStatus>(settingsUrl, { method: "PATCH", body: JSON.stringify({ enabled }) })); }
    catch (reason) { setSettingsError(errorMessage(reason)); }
    finally { pending.current = false; setBusy(false); }
  };

  return <section className="agent-mcp-settings" aria-labelledby={titleId}>
    <div className="agent-mcp-heading">
      <div className="agent-mcp-title">
        <h2 id={titleId}><McpIcon />{t("mcp.service")}</h2>
        {status && <code className="agent-mcp-endpoint">{new URL(status.endpointPath, window.location.origin).href}</code>}
        <a className="agent-mcp-guide" href={MCP_GUIDE_URL} target="_blank" rel="noreferrer">
          <BookOpen aria-hidden size={14} />{t("mcp.guide")}<ArrowUpRight aria-hidden size={12} />
        </a>
      </div>
      <label className="agent-mcp-toggle">
        <input type="checkbox" aria-describedby={helpId} checked={status?.enabled ?? false} disabled={!status || busy}
          onChange={event => void toggle(event.target.checked)} />{t("mcp.enable")}
      </label>
    </div>
    <p id={helpId} className="agent-mcp-muted">{t("mcp.serviceDescription")}</p>
    {!status && !settingsError && <p className="agent-mcp-muted" role="status">{t("mcp.loading")}</p>}
    {settingsError && <div className="agent-mcp-error">
      <p className="error" role="alert">{settingsError}</p>
      {!status && <button type="button" onClick={() => setSettingsAttempt(value => value + 1)}>{t("common.retry")}</button>}
    </div>}
  </section>;
}
