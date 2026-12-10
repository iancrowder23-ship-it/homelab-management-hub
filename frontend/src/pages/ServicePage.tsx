import { useCallback, useEffect, useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ExternalLink, Pencil, Play, Plus } from "lucide-react";
import { api, canEdit, servicePath, type Group, type Monitor, type Service, type WidgetT } from "../lib/api";
import { useServices } from "../lib/services";
import { timeAgo } from "../lib/format";
import { useAuth } from "../auth";
import { Breadcrumbs, Dot, Markdown, ServiceIcon, errMsg, type Crumb } from "../components/common";
import ServiceEditor from "../components/ServiceEditor";
import WidgetEditor from "../components/WidgetEditor";
import WidgetView from "../components/WidgetView";
import MonitorEditor from "../components/MonitorEditor";
import GuestPanel from "../components/GuestPanel";
import { GuestBackups } from "../components/ProxmoxViews";
import DocsPanel from "../components/DocsPanel";
import VaultPanel from "../components/VaultPanel";
import { PinButton, serviceStatus } from "../components/ServiceCard";

type Tab = "overview" | "docs" | "vault";
const TABS: Record<Tab, string> = { overview: "Overview", docs: "Docs", vault: "Vault" };

export default function ServicePage() {
  const { slug = "", tab: tabParam } = useParams();
  const [params] = useSearchParams();
  const { data: shared, reload: reloadShared } = useServices();
  const nav = useNavigate();
  const { user } = useAuth();
  const editor = canEdit(user);
  const [service, setService] = useState<Service | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [widgetModal, setWidgetModal] = useState<{ widget?: WidgetT } | null>(null);
  const [monitorModal, setMonitorModal] = useState<{ monitor?: Monitor } | null>(null);
  const tab: Tab = tabParam && tabParam in TABS ? (tabParam as Tab) : "overview";

  const load = useCallback(async () => {
    try {
      const s = await api.get<Service>(`/services/${slug}`);
      setService(s);
      setMonitors(await api.get<Monitor[]>(`/monitors?service_id=${s.id}`));
    } catch (e) {
      setError(errMsg(e));
    }
  }, [slug]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (editor) api.get<{ groups: Group[] }>("/dashboard").then((d) => setGroups(d.groups)); }, [editor]);

  if (tabParam && !(tabParam in TABS)) return <Navigate to={servicePath(slug)} replace />;
  if (error) return <div className="glass panel error-text">{error}</div>;
  if (!service) return <div className="subtle">Loading…</div>;

  const st = serviceStatus(service);
  const setTab = (t: Tab) => nav(servicePath(service.slug, t));
  const group = shared?.groups.find((g) => g.id === service.group_id);
  const crumbs: Crumb[] = [
    { label: "Services", to: "/services" },
    ...(group ? [{ label: group.name, to: `/services?group=${group.id}` }] : []),
    { label: service.name, to: servicePath(service.slug) },
    ...(tab !== "overview" ? [{ label: TABS[tab] }] : []),
  ];

  const runMonitor = async (m: Monitor) => {
    await api.post(`/monitors/${m.id}/run`);
    load();
  };

  return (
    <div>
      <Breadcrumbs items={crumbs} />
      <div className="page-head">
        <ServiceIcon icon={service.icon} name={service.name} size="lg" />
        <div>
          <h1 className="row">{service.name} {st && <Dot status={st.status} title={st.title} />}</h1>
          <div className="subtle">{service.description}</div>
          {service.tags.length > 0 && (
            <div className="row" style={{ marginTop: 6 }}>{service.tags.map((t) => <span key={t} className="pill">{t}</span>)}</div>
          )}
        </div>
        <div className="grow" />
        <PinButton service={service} className="icon" />
        {service.url && <a className="btn primary" href={service.url} target="_blank" rel="noopener noreferrer"><ExternalLink /> Open</a>}
        {editor && <button onClick={() => setEditing(true)}><Pencil /> Edit</button>}
      </div>

      <div className="tabs">
        <div className="segmented">
          <button className={tab === "overview" ? "on" : ""} onClick={() => setTab("overview")}>Overview</button>
          <button className={tab === "docs" ? "on" : ""} onClick={() => setTab("docs")}>Docs</button>
          {editor && <button className={tab === "vault" ? "on" : ""} onClick={() => setTab("vault")}>Vault</button>}
        </div>
      </div>

      {tab === "overview" && (
        <div className="grid-2">
          <div>
            <div className="glass panel">
              <div className="panel-head">
                <h3>Widgets</h3>
                <div className="grow" />
                {editor && <button onClick={() => setWidgetModal({})}><Plus /> Add widget</button>}
              </div>
              {service.widgets.length === 0 && (
                <div className="subtle">No widgets. Add an integration (Sonarr, Jellyfin, Pi-hole…) or a custom API widget to show live stats here and on the dashboard card.</div>
              )}
              <div className="stack">
                {service.widgets.map((w) => (
                  <div key={w.id}>
                    <div className="row" style={{ marginBottom: 6 }}>
                      <span className="faint" style={{ fontSize: 12, fontWeight: 600, flex: 1 }}>{w.title || w.type}</span>
                      {editor && <button className="ghost icon" onClick={() => setWidgetModal({ widget: w })}><Pencil /></button>}
                    </div>
                    <WidgetView widget={w} />
                  </div>
                ))}
              </div>
            </div>

            {service.notes && (
              <div className="glass panel"><h3 style={{ marginBottom: 8 }}>Notes</h3><Markdown>{service.notes}</Markdown></div>
            )}

            <div className="glass panel">
              <div className="panel-head">
                <h3>Monitors</h3>
                <div className="grow" />
                {editor && <button onClick={() => setMonitorModal({})}><Plus /> Add monitor</button>}
              </div>
              {monitors.length === 0 && <div className="subtle">No health checks yet.</div>}
              {monitors.length > 0 && (
                <table className="list">
                  <tbody>
                    {monitors.map((m) => (
                      <tr key={m.id}>
                        <td style={{ width: 20 }}><Dot status={m.enabled ? m.status : undefined} /></td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{m.name} <span className="pill">{m.type}</span></div>
                          <div className="faint" style={{ fontSize: 12 }}>{m.target}</div>
                        </td>
                        <td className="subtle" style={{ fontSize: 12 }}>{m.last_message}<div className="faint">{timeAgo(m.last_checked)}</div></td>
                        <td className="num">{m.last_latency_ms != null ? `${m.last_latency_ms} ms` : ""}</td>
                        <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                          {editor && <button className="ghost icon" title="Check now" onClick={() => runMonitor(m)}><Play /></button>}
                          {editor && <button className="ghost icon" title="Edit" onClick={() => setMonitorModal({ monitor: m })}><Pencil /></button>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div>
            {service.proxmox && <GuestPanel link={service.proxmox} />}
            {service.proxmox && <GuestBackups link={service.proxmox} />}
            <div className="glass panel">
              <h3 style={{ marginBottom: 12 }}>Details</h3>
              <dl className="kv">
                {service.url && <><dt>URL</dt><dd><a href={service.url} target="_blank" rel="noopener noreferrer">{service.url}</a></dd></>}
                {service.ip && <><dt>IP / host</dt><dd><code>{service.ip}</code></dd></>}
                {service.proxmox && <><dt>Guest</dt><dd>{service.proxmox.kind} {service.proxmox.vmid} on {service.proxmox.node}</dd></>}
                <dt>Updated</dt><dd>{timeAgo(service.updated_at)}</dd>
              </dl>
            </div>
          </div>
        </div>
      )}

      {tab === "docs" && <DocsPanel serviceId={service.id} initialDocId={Number(params.get("doc")) || undefined} editable={editor} />}
      {tab === "vault" && editor && <VaultPanel serviceId={service.id} />}

      {editing && (
        <ServiceEditor
          service={service}
          groups={groups}
          onClose={() => setEditing(false)}
          onSaved={(s) => { setEditing(false); reloadShared(); if (s.slug !== slug) nav(servicePath(s.slug, tab), { replace: true }); else load(); }}
          onDeleted={() => { reloadShared(); nav("/services"); }}
        />
      )}
      {widgetModal && (
        <WidgetEditor serviceId={service.id} widget={widgetModal.widget} onClose={() => setWidgetModal(null)} onSaved={() => { setWidgetModal(null); load(); }} />
      )}
      {monitorModal && (
        <MonitorEditor monitor={monitorModal.monitor} service={service} onClose={() => setMonitorModal(null)} onSaved={() => { setMonitorModal(null); load(); }} />
      )}
    </div>
  );
}
