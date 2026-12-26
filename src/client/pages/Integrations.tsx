import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ArrowLeft, BellRing, Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { appPath } from "../basePath";
import { GitHubIcon } from "../GitHubIcon";
import { GitHubSettings } from "../GitHubSettings";
import { McpIcon } from "../McpIcon";
import { McpTokenSettingsPanel } from "../McpTokenSettings";
import { NotificationSettings } from "../NotificationSettings";
import { integrationPath, integrationTabs, type DashboardSection, type IntegrationTab } from "../routes";
import type { SiteConfig, User } from "../types";
import { DashboardTopbar, useDashboardActionTooltips } from "./DashboardTopbar";
import { SiteFooter } from "./SiteChrome";
import "./integrations.css";

const sections = {
  github: { icon: GitHubIcon, label: "integrations.github", description: "account.githubDescription" },
  notifications: { icon: BellRing, label: "integrations.notifications", description: "notification.description" },
  mcp: { icon: McpIcon, label: "mcp.title", description: "mcp.description" }
} as const;

export function Integrations({ site, user, tab, onTabChange, onDashboardSection, onUser, onProjectCountsChange, onBack }: {
  site: SiteConfig;
  user: User;
  tab: IntegrationTab;
  onTabChange: (tab: IntegrationTab) => void;
  onDashboardSection: (section: DashboardSection) => void;
  onUser: (user: User | null) => void;
  onProjectCountsChange: (show: boolean) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const tooltipProps = useDashboardActionTooltips();
  const heading = useRef<HTMLHeadingElement>(null);
  const [visited, setVisited] = useState<readonly IntegrationTab[]>([tab]);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  // Preserve drafts and one-time MCP copy feedback while navigating within this page.
  useEffect(() => { setVisited(previous => previous.includes(tab) ? previous : [...previous, tab]); }, [tab]);

  const follow = (event: MouseEvent<HTMLAnchorElement>, navigate: () => void) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate();
  };
  return <div className="page">
    <DashboardTopbar site={site} user={user} onSection={onDashboardSection} onHome={onBack}
      onOpenIntegrations={() => heading.current?.focus({ preventScroll: true })}
      onUser={onUser} onProjectCountsChange={onProjectCountsChange} tooltipProps={tooltipProps} />
    <main className="dashboard">
      <section className="integrations-page management-page">
        <header className="section-title">
          <div><h1 ref={heading} tabIndex={-1}><Plug aria-hidden size={25} />{t("integrations.title")}</h1>
            <p>{t("integrations.description")}</p></div>
          <a className="dashboard-back-button" href={appPath("/")} onClick={event => follow(event, onBack)}>
            <ArrowLeft aria-hidden size={14} />{t("navigation.backToProjects")}
          </a>
        </header>
        <div className="integrations-layout">
          <nav className="integration-tabs" aria-label={t("integrations.title")}>
            {integrationTabs.map(value => {
              const { icon: Icon, label } = sections[value];
              return <a key={value} href={integrationPath(value)} aria-current={tab === value ? "page" : undefined}
                onClick={event => follow(event, () => onTabChange(value))}>
                <Icon size={16} aria-hidden /><span>{t(label)}</span>
              </a>;
            })}
          </nav>
          <div className="integrations-content">
            {integrationTabs.map(value => (value === tab || visited.includes(value)) && <section className="integration-panel"
              key={value} hidden={tab !== value} aria-labelledby={`integration-${value}-heading`}>
              <div className="integration-panel-heading">
                <h2 id={`integration-${value}-heading`}>{t(sections[value].label)}</h2>
                <p>{t(sections[value].description)}</p>
              </div>
              {value === "github" ? <GitHubSettings />
                : value === "notifications" ? <NotificationSettings /> : <McpTokenSettingsPanel active={tab === "mcp"} />}
            </section>)}
          </div>
        </div>
      </section>
    </main>
    <SiteFooter />
  </div>;
}
