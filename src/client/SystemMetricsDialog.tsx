import { formatBytes } from "./formatBytes";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, Clock3, Cpu, FolderOpenDot, Layers3, MemoryStick, MessagesSquare, RefreshCw, Timer, Users, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "./api";
import { Modal } from "./Dialog";
import { InfoPopover } from "./InfoPopover";
import { formatDateTime } from "./dateTime";
import type { CpuUsageSample, ResourceSample } from "../shared/resourceMetrics";

interface MetricSummary {
  count: number;
  last: number;
  p50: number;
  p95: number;
  max: number;
}

interface SystemMetrics extends ResourceSample {
  uptimeSeconds: number;
  memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
  eventLoopDelay: { p50Ms: number | null; p95Ms: number | null; maxMs: number | null };
  compileQueue: { concurrency: number; running: number; pending: number };
  collaboration: { rooms: number; sessions: number };
  durationsMs: Record<string, MetricSummary>;
}

export function SystemMetricsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      setMetrics(await api<SystemMetrics>("/api/health/metrics"));
      setUpdatedAt(new Date());
      setError("");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : t("errors.generic"));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!open) return;
    void load();
    const timer = window.setInterval(() => void load(), 5_000);
    return () => window.clearInterval(timer);
  }, [open, load]);

  return <Modal open={open} onOpenChange={onOpenChange} extraWide className="system-metrics-dialog" title={t("metrics.title")} description={t("metrics.description")}
    footer={<>
      <span className="metric-refresh-status">{updatedAt ? t("metrics.updatedAt", { time: formatDateTime(updatedAt, i18n.resolvedLanguage, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) }) : t("metrics.autoRefresh")}</span>
      <button onClick={() => void load()} disabled={loading}><RefreshCw aria-hidden="true" size={14} className={loading ? "spin" : ""} />{t("metrics.refresh")}</button>
    </>}>
    {error && <p className="error">{error}</p>}
    {!metrics && !error && <p className="muted">{t("common.loading")}</p>}
    {metrics && <div className="system-metrics">
      <div className="metric-resource-panels">
        <section className="metric-section">
          <MetricHeading icon={MemoryStick} label={t(metrics.systemMemory.scope === "container" ? "metrics.containerMemory" : "metrics.hostMemory")} note={t("metrics.memoryNote")} />
          <MemoryOverview metrics={metrics} />
        </section>
        <section className="metric-section">
          <MetricHeading icon={Cpu} label={t(metrics.cpu.scope === "container" ? "metrics.containerCpu" : "metrics.hostCpu")} note={t("metrics.cpuNote")} />
          <CpuOverview cpu={metrics.cpu} />
        </section>
      </div>
      <div className="metric-runtime">
        <RuntimeMetric icon={Clock3} label={t("metrics.uptime")} value={formatDuration(metrics.uptimeSeconds)} />
        <RuntimeMetric icon={Layers3} label={t("metrics.compileQueue")} value={`${metrics.compileQueue.running} / ${metrics.compileQueue.concurrency}`} detail={t("metrics.pending", { count: metrics.compileQueue.pending })} singleLineDetail />
        <RuntimeMetric icon={Users} label={t("metrics.collaboration")} value={<CollaborationCounts {...metrics.collaboration} />} detail={t("metrics.collaborationNote")} />
      </div>
      <section className="metric-section metric-latency">
        <MetricHeading icon={Activity} label={t("metrics.eventLoop")} note={t("metrics.eventLoopNote")} />
        <dl aria-label={t("metrics.latencySummary", { p50: formatMs(metrics.eventLoopDelay.p50Ms), p95: formatMs(metrics.eventLoopDelay.p95Ms), max: formatMs(metrics.eventLoopDelay.maxMs) })}>
          <div><dt>P50</dt><dd>{formatMs(metrics.eventLoopDelay.p50Ms)}</dd></div>
          <div><dt>P95</dt><dd>{formatMs(metrics.eventLoopDelay.p95Ms)}</dd></div>
          <div><dt>{t("metrics.max")}</dt><dd>{formatMs(metrics.eventLoopDelay.maxMs)}</dd></div>
        </dl>
      </section>
      <section className="metric-section">
        <MetricHeading icon={Timer} label={t("metrics.operationDurations")} />
        {Object.keys(metrics.durationsMs).length === 0 ? <p className="metric-empty">{t("metrics.noSamples")}</p> : <div className="metric-table-wrap"><table className="metric-table">
          <thead><tr><th>{t("metrics.operation")}</th><th>{t("metrics.samples")}</th><th>{t("metrics.last")}</th><th>P50</th><th>P95</th><th>{t("metrics.max")}</th></tr></thead>
          <tbody>{Object.entries(metrics.durationsMs).sort(([left], [right]) => left.localeCompare(right)).map(([name, summary]) => <tr key={name}>
            <td>{operationLabel(name, t)}</td><td>{summary.count}</td><td>{formatMs(summary.last)}</td><td>{formatMs(summary.p50)}</td><td>{formatMs(summary.p95)}</td><td>{formatMs(summary.max)}</td>
          </tr>)}</tbody>
        </table></div>}
      </section>
    </div>}
  </Modal>;
}

function MetricHeading({ icon: Icon, label, note }: { icon: LucideIcon; label: string; note?: string }) {
  const { t } = useTranslation();
  return <h3>
    <Icon aria-hidden="true" size={16} />
    {label}
    {note && <InfoPopover label={t("metrics.aboutMetric", { metric: label })} content={note} size={13} />}
  </h3>;
}

function MemoryOverview({ metrics }: { metrics: SystemMetrics }) {
  const { t } = useTranslation();
  const { usedBytes: used, totalBytes: total, scope } = metrics.systemMemory;
  const service = metrics.memory.rssBytes;
  const tex = metrics.texMemory.rssBytes;
  const other = used !== null && tex !== null ? Math.max(0, used - service - tex) : null;
  const free = used !== null && total !== null ? Math.max(0, total - used) : null;
  const denominator = total ?? used;
  // RSS can count shared pages twice. Fit estimated process shares inside the
  // measured used region without inventing negative "other" or free memory.
  const tracked = service + (tex ?? 0);
  const scale = used !== null && tracked > used && tracked > 0 ? used / tracked : 1;
  const segments = [
    { key: "service", bytes: service, plotted: service * scale, label: t("metrics.serviceMemory") },
    { key: "tex", bytes: tex, plotted: (tex ?? 0) * scale, label: t("metrics.texMemory") },
    { key: "other", bytes: other, plotted: used === null ? 0 : Math.max(0, used - tracked * scale), label: t("metrics.otherMemory") },
    ...(total === null ? [] : [{ key: "free", bytes: free, plotted: free ?? 0, label: t("metrics.freeMemory") }])
  ].map((segment) => ({ ...segment, tooltip: `${segment.label}: ${segment.bytes === null ? t("metrics.unavailable") : formatMemoryBytes(segment.bytes)}` }));
  const barTooltip = segments.map((segment) => segment.tooltip).join(" · ");

  return <div className="metric-resource-overview">
    <div className="metric-resource-heading">
      <div><strong><MemoryValue bytes={used} unavailable={t("metrics.unavailable")} /></strong>{used !== null && <span>{t("metrics.usedMemory")}</span>}</div>
      <span>{total === null ? t("metrics.noReportedLimit") : t(scope === "container" ? "metrics.memoryLimit" : "metrics.memoryCapacity", { total: formatMemoryBytes(total) })}</span>
    </div>
    {used !== null && denominator !== null && denominator > 0 && <div className="metric-resource-bar" role="img" tabIndex={0} aria-label={barTooltip} data-tooltip={barTooltip} data-texlite-tooltip-always>
      {segments.map((segment) => <span key={segment.key} className={`resource-segment-${segment.key}`} style={{ width: `${Math.max(0, Math.min(100, segment.plotted / denominator * 100))}%` }} data-tooltip={segment.tooltip} data-texlite-tooltip-always aria-hidden="true" />)}
    </div>}
    <dl className="metric-resource-legend">
      {segments.filter((segment) => segment.key === "service" || segment.key === "tex").map((segment) => <div key={segment.key}>
        <dt><span className={`metric-resource-dot resource-segment-${segment.key}`} aria-hidden="true" />{segment.label}</dt>
        <dd>{segment.bytes === null ? t("metrics.unavailable") : formatMemoryBytes(segment.bytes)}</dd>
      </div>)}
    </dl>
  </div>;
}

function CpuOverview({ cpu }: { cpu: CpuUsageSample }) {
  const { t } = useTranslation();
  const segments = [
    { key: "service", value: cpu.texlitePercent, label: t("metrics.texliteCpu") },
    { key: "other", value: cpu.otherPercent, label: t("metrics.otherMemory") },
    { key: "free", value: cpu.idlePercent, label: t("metrics.cpuIdle") }
  ].map((segment) => ({ ...segment, tooltip: `${segment.label}: ${segment.value === null ? "—" : `${segment.value}%`}` }));
  const barTooltip = cpu.status === "ready" ? segments.map((segment) => segment.tooltip).join(" · ")
    : t(cpu.status === "warming" ? "metrics.cpuSampling" : "metrics.unavailable");
  return <div className="metric-resource-overview">
    <div className="metric-resource-heading">
      <div>{cpu.status === "ready" && cpu.idlePercent !== null
        ? <><strong>{Math.round((100 - cpu.idlePercent) * 10) / 10}<span className="metric-value-unit">%</span></strong><span>{t("metrics.usedMemory")}</span></>
        : <span className="metric-unavailable">{t(cpu.status === "warming" ? "metrics.cpuSampling" : "metrics.unavailable")}</span>}</div>
      <span>{t("metrics.cpuCapacity")}</span>
    </div>
    <div className="metric-resource-bar" role="img" tabIndex={0} aria-label={barTooltip} data-tooltip={barTooltip} data-texlite-tooltip-always>
      {cpu.status === "ready" && segments.map((segment) => <span key={segment.key} className={`resource-segment-${segment.key}`} style={{ width: `${segment.value ?? 0}%` }} data-tooltip={segment.tooltip} data-texlite-tooltip-always aria-hidden="true" />)}
    </div>
    <dl className="metric-resource-legend">
      {segments.filter((segment) => segment.key !== "free").map((segment) => <div key={segment.key}>
        <dt><span className={`metric-resource-dot resource-segment-${segment.key}`} aria-hidden="true" />{segment.label}</dt>
        <dd>{segment.value === null ? "—" : `${segment.value}%`}</dd>
      </div>)}
    </dl>
  </div>;
}

function MemoryValue({ bytes, unavailable }: { bytes: number | null; unavailable?: string }) {
  if (bytes === null) return <span className="metric-unavailable">{unavailable}</span>;
  const [number, unit] = formatMemoryBytes(bytes).split(" ");
  return <>{number}<span className="metric-value-unit">{unit}</span></>;
}

function CollaborationCounts({ sessions, rooms }: SystemMetrics["collaboration"]) {
  const { t } = useTranslation();
  return <>
    <span className="sr-only">{t("metrics.collaborationCounts", { sessions, rooms })}</span>
    <span className="metric-collaboration-counts" aria-hidden="true">
      <span className="metric-collaboration-count">{sessions}<sup><MessagesSquare /></sup></span>
      {" "}
      <span className="metric-collaboration-count">/ {rooms}<sup><FolderOpenDot /></sup></span>
    </span>
  </>;
}

function RuntimeMetric({ icon: Icon, label, value, detail, singleLineDetail }: { icon: LucideIcon; label: string; value: ReactNode; detail?: string; singleLineDetail?: boolean }) {
  return <div className="metric-runtime-item">
    <span className="metric-runtime-label"><Icon aria-hidden="true" size={14} />{label}{detail && <InfoPopover className="metric-runtime-detail" content={detail} label={`${label}: ${detail}`} size={13} singleLine={singleLineDetail} />}</span>
    <strong>{value}</strong>
  </div>;
}

function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3_600);
  const minutes = Math.floor(seconds % 3_600 / 60);
  return days ? `${days} d ${hours} h` : hours ? `${hours} h ${minutes} m` : `${minutes} m`;
}

function formatMs(value: number | null): string {
  if (value === null) return "—";
  return value >= 1_000 ? `${Math.round(value / 100) / 10} s` : `${Math.round(value * 10) / 10} ms`;
}

function operationLabel(name: string, t: (key: string, options?: Record<string, unknown>) => string): string {
  return t(`metrics.operations.${name}`, { defaultValue: name });
}

function formatMemoryBytes(bytes: number): string {
  return formatBytes(bytes, { minimumUnit: "MB", trimTrailingZero: true });
}
