import { lazy, useState, useSyncExternalStore } from "react";
import { Activity, ArrowLeft, BookMarked, TerminalSquare, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentAccess } from "../agents/useAgentAccess";
import { api } from "../api";
import { appPath } from "../basePath";
import { LazyModal } from "../LazyLoadBoundary";
import type { DashboardSection } from "../routes";
import type { SiteConfig, User } from "../types";
import { UserMenu } from "../UserMenu";
import { SiteLogo } from "./SiteChrome";

const SystemMetricsDialog = lazy(() => import("../SystemMetricsDialog").then(module => ({ default: module.SystemMetricsDialog })));

// Match the breakpoint hiding top-action-label and project-action-label in CSS.
const compactActionsQuery = "(max-width: 1250px)";
const compactActionsSnapshot = () => window.matchMedia?.(compactActionsQuery).matches ?? false;
const subscribeCompactActions = (notify: () => void) => {
  const query = window.matchMedia?.(compactActionsQuery);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
};
export function useDashboardActionTooltips(): { "data-texlite-tooltips": "off" | undefined } {
  const compact = useSyncExternalStore(subscribeCompactActions, compactActionsSnapshot, () => false);
  return { "data-texlite-tooltips": compact ? undefined : "off" };
}

export function DashboardTopbar({ site, user, section, onSection, onHome, onOpenIntegrations, onUser, onProjectCountsChange, tooltipProps }: {
  site: SiteConfig;
  user: User;
  section?: DashboardSection;
  onSection: (section: DashboardSection) => void;
  onHome?: () => void;
  onOpenIntegrations?: () => void;
  onUser: (user: User | null) => void;
  onProjectCountsChange: (show: boolean) => void;
  tooltipProps: ReturnType<typeof useDashboardActionTooltips>;
}) {
  const { t } = useTranslation();
  const agentAccess = useAgentAccess(user.id);
  const [metricsOpen, setMetricsOpen] = useState(false);
  const isAdmin = user.role === "admin";
  const logout = async () => {
    await api("/api/auth/logout", { method: "POST" });
    onUser(null);
  };
  return <>
    <header className="topbar">
      <a className="brand-link" href={appPath("/")} aria-label={site.siteName} onClick={event => {
        if (!onHome || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); onHome();
      }}><SiteLogo siteName={site.siteName} /><span className="site-title">{site.siteName}</span></a>
      <div className="top-actions">
        {isAdmin && <button {...tooltipProps} type="button" className="ghost" aria-label={t("metrics.title")} data-tooltip={t("metrics.title")}
          onClick={() => setMetricsOpen(true)}><Activity aria-hidden size={14} /><span className="top-action-label">{t("metrics.title")}</span></button>}
        {([
          { key: "users", visible: isAdmin, icon: Users, label: "users.manage", back: "users.back" },
          { key: "citations", visible: true, icon: BookMarked, label: "citationLibrary.title", back: "users.back" },
          { key: "agents", visible: isAdmin || agentAccess.visible, icon: TerminalSquare, label: isAdmin ? "agents.title" : "agents.tasks", back: "agents.back" }
        ] as const).filter(item => item.visible).map(({ key, icon, label, back }) => {
          const active = key === section;
          const title = t(active ? back : label);
          const Icon = active ? ArrowLeft : icon;
          return <button {...tooltipProps} key={key} type="button" className={`ghost${active ? " top-return-action" : ""}`}
            aria-label={title} data-tooltip={title} onClick={() => onSection(key)}>
            <Icon aria-hidden size={14} /><span className="top-action-label">{title}</span>
            {key === "agents" && !active && agentAccess.activeCount > 0 && <sup className="agent-active-count"
              aria-label={t("agents.activeCount", { count: agentAccess.activeCount })}>{agentAccess.activeCount}</sup>}
          </button>;
        })}
        <UserMenu user={user} onOpenIntegrations={onOpenIntegrations} onSignOut={logout} onUserChange={onUser} onProjectCountsChange={onProjectCountsChange} />
      </div>
    </header>
    {isAdmin && metricsOpen && <LazyModal title={t("metrics.title")} onClose={() => setMetricsOpen(false)}>
      <SystemMetricsDialog open onOpenChange={setMetricsOpen} />
    </LazyModal>}
  </>;
}
