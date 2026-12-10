import { useState } from "react";
import { Link } from "react-router-dom";
import { Activity, Pencil, Play, Plus } from "lucide-react";
import { api, canEdit, servicePath, type Monitor, type Service } from "../lib/api";
import { timeAgo } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Empty, usePoll } from "../components/common";
import MonitorEditor from "../components/MonitorEditor";

interface ResultRow { checked_at: string; status: string; latency_ms: number | null }

function History({ id }: { id: number }) {
  const [rows, setRows] = useState<ResultRow[]>([]);
  usePoll(() => { api.get<ResultRow[]>(`/monitors/${id}/results?limit=40`).then(setRows).catch(() => {}); }, 60000, [id]);
  const max = Math.max(1, ...rows.map((r) => r.latency_ms ?? 0));
  return (
    <div className="sparkline" style={{ width: 160 }} title="Last 40 checks">
      {rows.map((r, i) => (
        <span key={i} className={r.status} style={{ height: `${r.status === "up" ? Math.max(15, ((r.latency_ms ?? 0) / max) * 100) : 100}%` }}
          title={`${new Date(r.checked_at).toLocaleString()} · ${r.status}${r.latency_ms != null ? ` · ${r.latency_ms} ms` : ""}`} />
      ))}
    </div>
  );
}

/** Works on phones too: status at a glance is one of the mobile use cases. */
export default function StatusPage() {
  const { user } = useAuth();
  const editor = canEdit(user);
  const [monitors, setMonitors] = useState<Monitor[] | null>(null);
  const [services, setServices] = useState<Service[]>([]);
  const [modal, setModal] = useState<{ monitor?: Monitor } | null>(null);

  const load = () => {
    api.get<Monitor[]>("/monitors").then(setMonitors);
    api.get<Service[]>("/services").then(setServices);
  };
  usePoll(load, 15000);

  const svc = new Map(services.map((s) => [s.id, s]));
  const counts = { up: 0, warn: 0, down: 0, unknown: 0 } as Record<string, number>;
  monitors?.filter((m) => m.enabled).forEach((m) => (counts[m.status] = (counts[m.status] ?? 0) + 1));
  const sorted = [...(monitors ?? [])].sort((a, b) => ["down", "warn", "unknown", "up"].indexOf(a.status) - ["down", "warn", "unknown", "up"].indexOf(b.status));

  return (
    <div>
      <div className="page-head">
        <h1>Status</h1>
        <span className="pill"><Dot status="up" /> {counts.up}</span>
        <span className="pill"><Dot status="warn" /> {counts.warn}</span>
        <span className="pill"><Dot status="down" /> {counts.down}</span>
        <div className="grow" />
        {editor && <button className="desktop-only" onClick={() => setModal({})}><Plus /> Add monitor</button>}
      </div>

      {monitors && monitors.length === 0 && (
        <div className="glass panel"><Empty icon={<Activity />}>
          No monitors yet. {editor ? "Add" : "An editor can add"} HTTP, TCP, ping (ICMP), TLS-certificate or domain-expiry checks, here or on a service's page.
        </Empty></div>
      )}

      {sorted.length > 0 && (
        <div className="glass panel" style={{ overflowX: "auto" }}>
          <table className="list">
            <tbody>
              {sorted.map((m) => {
                const s = m.service_id ? svc.get(m.service_id) : undefined;
                return (
                  <tr key={m.id} style={{ opacity: m.enabled ? 1 : 0.5 }}>
                    <td style={{ width: 20 }}><Dot status={m.enabled ? m.status : undefined} /></td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{m.name} <span className="pill">{m.type}</span></div>
                      <div className="faint" style={{ fontSize: 12 }}>
                        {s && <><Link to={servicePath(s.slug)}>{s.name}</Link> · </>}{m.target}
                      </div>
                    </td>
                    <td className="subtle" style={{ fontSize: 12.5 }}>
                      {m.last_message}
                      <div className="faint">{timeAgo(m.last_checked)}</div>
                    </td>
                    <td className="desktop-only"><History id={m.id} /></td>
                    <td className="num">{m.last_latency_ms != null ? `${m.last_latency_ms} ms` : ""}</td>
                    <td style={{ whiteSpace: "nowrap", textAlign: "right" }} className="desktop-only">
                      {editor && <button className="ghost icon" title="Check now" onClick={() => api.post(`/monitors/${m.id}/run`).then(load)}><Play /></button>}
                      {editor && <button className="ghost icon" title="Edit" onClick={() => setModal({ monitor: m })}><Pencil /></button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {modal && (
        <MonitorEditor monitor={modal.monitor} services={services} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />
      )}
    </div>
  );
}
