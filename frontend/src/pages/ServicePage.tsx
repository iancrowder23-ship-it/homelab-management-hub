import { useCallback, useEffect, useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AlertTriangle, BellRing, ExternalLink, Power, Wrench } from "lucide-react";
import { api, canEdit, servicePath, type Group, type Monitor, type Service, type WidgetT } from "../lib/api";
import { useServices } from "../lib/services";
import { useAuth } from "../auth";
import { Breadcrumbs, Dot, ServiceIcon, errMsg, type Crumb } from "../components/common";
import WidgetEditor from "../components/WidgetEditor";
import MonitorEditor from "../components/MonitorEditor";
import DocsPanel from "../components/DocsPanel";
import VaultPanel from "../components/VaultPanel";
import { MaintenanceBadge, PinButton, degradedText, serviceStatus } from "../components/ServiceCard";
import OverviewTab from "../components/site/OverviewTab";
import MonitorsTab from "../components/site/MonitorsTab";
import InfrastructureTab from "../components/site/InfrastructureTab";
import ActivityTab from "../components/site/ActivityTab";
import SettingsTab from "../components/site/SettingsTab";
import MaintenanceDialog from "../components/site/MaintenanceDialog";
import MetricsTab from "../components/site/MetricsTab";
import { useGrafana } from "../lib/grafana";

type Tab = "overview" | "docs" | "vault" | "monitors" | "metrics" | "infrastructure" | "activity" | "settings";
const TABS: Record<Tab, string> = {
  overview: "Overview", docs: "Docs", vault: "Vault", monitors: "Monitors", metrics: "Metrics", infrastructure: "Infrastructure",
  activity: "Activity", settings: "Settings",
};
/** Tabs only editors and admins see. */
const EDITOR_TABS: Tab[] = ["vault", "settings"];

export default function ServicePage() {
  const { slug = "", tab: tabParam } = useParams();
  const [params] = useSearchParams();
  const { data: shared, reload: reloadShared } = useServices();
  const nav = useNavigate();
  const { user } = useAuth();
  const editor = canEdit(user);
  const { embed } = useGrafana();
  const [service, setService] = useState<Service | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [widgetModal, setWidgetModal] = useState<{ widget?: WidgetT } | null>(null);
  const [monitorModal, setMonitorModal] = useState<{ monitor?: Monitor } | null>(null);
  const [maint, setMaint] = useState(false);
  const [wakeMsg, setWakeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const tab: Tab = tabParam && tabParam in TABS ? (tabParam as Tab) : "overview";

  const load = useCallback(async () => {
    try {
      const s = await api.get<Service>(`/services/${slug}`);
      setService(s);
      setError(null);
      setMonitors(await api.get<Monitor[]>(`/monitors?service_id=${s.id}`));
    } catch (e) {
      setError(errMsg(e));
    }
  }, [slug]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (editor) api.get<{ groups: Group[] }>("/dashboard").then((d) => setGroups(d.groups)); }, [editor]);

  const reloadAll = () => { load(); reloadShared(); };

  if (tabParam && (!(tabParam in TABS) || (!editor && EDITOR_TABS.includes(tabParam as Tab)))) {
    return <Navigate to={servicePath(slug)} replace />;
  }
  if (error) return <div className="glass panel error-text">{error}</div>;
  if (!service) return <div className="subtle">Loading…</div>;

  const st = serviceStatus(service);
  const group = shared?.groups.find((g) => g.id === service.group_id);
  const crumbs: Crumb[] = [
    { label: "Services", to: "/services" },
    ...(group ? [{ label: group.name, to: `/services?group=${group.id}` }] : []),
    { label: service.name, to: servicePath(service.slug) },
    ...(tab !== "overview" ? [{ label: TABS[tab] }] : []),
  ];
  const visibleTabs = (Object.keys(TABS) as Tab[])
    .filter((t) => editor || !EDITOR_TABS.includes(t))
    .filter((t) => t !== "metrics" || embed.connected);
  const wake = async () => {
    setWakeMsg(null);
    try {
      const r = await api.post<{ sent_to: string[] }>(`/services/${service.id}/wake`);
      setWakeMsg({ ok: true, text: `Wake packet sent to ${r.sent_to.join(" and ")}` });
    } catch (e) { setWakeMsg({ ok: false, text: errMsg(e) }); }
  };
  const alerts = service.grafana_alerts ?? [];
  const m = service.maintenance;

  return (
    <div>
      <Breadcrumbs items={crumbs} />
      <div className="page-head">
        <ServiceIcon icon={service.icon} name={service.name} size="lg" />
        <div>
          <h1 className="row">{service.name} {st && <Dot status={st.status} title={st.title} />} <MaintenanceBadge service={service} /></h1>
          <div className="subtle">{service.description}</div>
          {service.tags.length > 0 && (
            <div className="row" style={{ marginTop: 6 }}>{service.tags.map((t) => <span key={t} className="pill">{t}</span>)}</div>
          )}
        </div>
        <div className="grow" />
        {wakeMsg && <span className={`subtle ${wakeMsg.ok ? "" : "error-text"}`} style={{ fontSize: 12.5 }}>{wakeMsg.text}</span>}
        {service.mac && editor && (
          <button title={`Send a Wake-on-LAN packet to ${service.mac}`} onClick={wake}><Power /> Wake</button>
        )}
        <PinButton service={service} className="icon" />
        {service.url && <a className="btn primary" href={service.url} target="_blank" rel="noopener noreferrer"><ExternalLink /> Open</a>}
      </div>

      {m && (
        <div className="banner warn" role="status">
          <Wrench />
          <div className="grow">
            <strong>In maintenance</strong>{m.reason ? `: ${m.reason}` : ""}. Alerts are paused
            {m.until ? ` until ${new Date(m.until).toLocaleString()}` : " until someone ends it"}.
          </div>
          {editor && <button className="ghost" onClick={() => setMaint(true)}>Change</button>}
        </div>
      )}
      {!m && service.degraded_by.length > 0 && tab !== "overview" && (
        <div className="banner warn" role="status"><AlertTriangle /> {degradedText(service)}</div>
      )}

      {alerts.length > 0 && (
        <div className="banner bad" role="status">
          <BellRing />
          <div className="grow">
            <strong>Grafana: {alerts.length === 1 ? alerts[0].name : `${alerts.length} alerts`} firing</strong>
            {alerts.length === 1 && alerts[0].summary ? `: ${alerts[0].summary}` : ""}
            {alerts.length > 1 && ` (${alerts.map((a) => a.name).join(", ")})`}
          </div>
          {alerts.length === 1 && alerts[0].url && <a className="btn ghost" href={alerts[0].url} target="_blank" rel="noopener noreferrer">Open</a>}
        </div>
      )}

      <div className="tabs" role="tablist">
        <div className="segmented">
          {visibleTabs.map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "on" : ""} onClick={() => nav(servicePath(service.slug, t))}>
              {TABS[t]}
            </button>
          ))}
        </div>
      </div>

      {tab === "overview" && (
        <OverviewTab service={service} editor={editor} onReload={reloadAll}
          onAddWidget={() => setWidgetModal({})} onEditWidget={(w) => setWidgetModal({ widget: w })} />
      )}
      {tab === "docs" && <DocsPanel serviceId={service.id} initialDocId={Number(params.get("doc")) || undefined} editable={editor} />}
      {tab === "vault" && editor && <VaultPanel serviceId={service.id} />}
      {tab === "monitors" && (
        <MonitorsTab service={service} monitors={monitors} editor={editor} onReload={reloadAll}
          onAdd={() => setMonitorModal({})} onEdit={(mon) => setMonitorModal({ monitor: mon })} />
      )}
      {tab === "metrics" && <MetricsTab service={service} editor={editor} onSaved={setService} />}
      {tab === "infrastructure" && <InfrastructureTab service={service} editor={editor} />}
      {tab === "activity" && <ActivityTab service={service} editor={editor} />}
      {tab === "settings" && editor && (
        <SettingsTab service={service} groups={groups}
          onSaved={(s) => { reloadShared(); if (s.slug !== slug) nav(servicePath(s.slug, "settings"), { replace: true }); else setService(s); }}
          onDeleted={() => { reloadShared(); nav("/services"); }} />
      )}

      {widgetModal && (
        <WidgetEditor serviceId={service.id} widget={widgetModal.widget} onClose={() => setWidgetModal(null)} onSaved={() => { setWidgetModal(null); load(); }} />
      )}
      {monitorModal && (
        <MonitorEditor monitor={monitorModal.monitor} service={service} onClose={() => setMonitorModal(null)} onSaved={() => { setMonitorModal(null); reloadAll(); }} />
      )}
      {maint && <MaintenanceDialog service={service} onClose={() => setMaint(false)} onSaved={() => { setMaint(false); reloadAll(); }} />}
    </div>
  );
}
