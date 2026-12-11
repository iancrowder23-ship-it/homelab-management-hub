import { useState } from "react";
import { Link } from "react-router-dom";
import { Maximize2 } from "lucide-react";
import { Activity, Pencil, Play, Plus } from "lucide-react";
import { api, canEdit, servicePath, type Monitor, type Service } from "../lib/api";
import { useAuth } from "../auth";
import { Dot, MonitorMessage, usePoll } from "../components/common";
import MonitorEditor from "../components/MonitorEditor";
import MonitorHistory from "../components/MonitorHistory";
import { EmptyState, TimeAgo, ErrorState, PageSkeleton, Tabs } from "../ui";
import { IncidentList } from "../components/Incidents";
import { usePageTitle } from "../lib/title";

const STATUS_TABS = [
  { id: "monitors", label: "Monitors", to: "/status" },
  { id: "incidents", label: "Incidents", to: "/status/incidents" },
];

/** Status → Incidents: the incident log across every service. */
export function IncidentsPage() {
  usePageTitle("Incidents", "Status");
  return (
    <div>
      <div className="page-head">
        <h1>Status</h1>
      </div>
      <Tabs items={STATUS_TABS} label="Status sections" className="mb-12" />
      <IncidentList />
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

  const load = async () => {
    const [m, s] = await Promise.all([api.get<Monitor[]>("/monitors"), api.get<Service[]>("/services")]);
    setMonitors(m);
    setServices(s);
  };
  const { error, retry } = usePoll(load, 15000);
  usePageTitle("Status");

  const svc = new Map(services.map((s) => [s.id, s]));
  const counts = { up: 0, warn: 0, down: 0, unknown: 0 } as Record<string, number>;
  monitors?.filter((m) => m.enabled).forEach((m) => (counts[m.status] = (counts[m.status] ?? 0) + 1));
  const sorted = [...(monitors ?? [])].sort(
    (a, b) => ["down", "warn", "unknown", "up"].indexOf(a.status) - ["down", "warn", "unknown", "up"].indexOf(b.status),
  );

  return (
    <div>
      <div className="page-head">
        <h1>Status</h1>
        <span className="pill">
          <Dot status="up" /> {counts.up}
        </span>
        <span className="pill">
          <Dot status="warn" /> {counts.warn}
        </span>
        <span className="pill">
          <Dot status="down" /> {counts.down}
        </span>
        <div className="grow" />
        <Link to="/board" className="btn" data-tip="Full-screen board with big tiles, for a wall tablet">
          <Maximize2 /> Status board
        </Link>
        {editor && (
          <button className="desktop-only" onClick={() => setModal({})}>
            <Plus /> Add monitor
          </button>
        )}
      </div>

      <Tabs items={STATUS_TABS} label="Status sections" className="mb-12" />
      {error &&
        (monitors ? (
          <ErrorState inline error={error} onRetry={retry} title="Couldn't refresh" />
        ) : (
          <ErrorState error={error} onRetry={retry} />
        ))}
      {!monitors && !error && <PageSkeleton panels={1} />}
      {monitors && monitors.length === 0 && (
        <div className="glass panel">
          <EmptyState icon={<Activity />}>
            No monitors yet. {editor ? "Add" : "An editor can add"} HTTP, TCP, ping (ICMP), TLS-certificate or domain-expiry checks, here or
            on a service's page.
          </EmptyState>
        </div>
      )}

      {sorted.length > 0 && (
        <div className="glass panel scroll-x">
          <table className="list">
            <tbody>
              {sorted.map((m) => {
                const s = m.service_id ? svc.get(m.service_id) : undefined;
                return (
                  <tr key={m.id} className={m.enabled ? undefined : "dimmed"}>
                    <td className="w-20">
                      <Dot status={m.enabled ? m.status : undefined} />
                    </td>
                    <td>
                      <div className="strong">
                        {m.name} <span className="pill">{m.type}</span>
                      </div>
                      <div className="faint fs-sm">
                        {s && (
                          <>
                            <Link to={servicePath(s.slug)}>{s.name}</Link> ·{" "}
                          </>
                        )}
                        {m.type === "push"
                          ? m.last_push
                            ? `last check-in ${new Date(m.last_push.at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}`
                            : "waiting for the first check-in"
                          : m.target}
                      </div>
                    </td>
                    <td className="subtle fs-md">
                      <MonitorMessage message={m.last_message} target={m.target} />
                      <div className="faint">
                        <TimeAgo iso={m.last_checked} />
                      </div>
                    </td>
                    <td className="desktop-only">
                      <MonitorHistory id={m.id} />
                    </td>
                    <td className="num">{m.last_latency_ms != null ? `${m.last_latency_ms} ms` : ""}</td>
                    <td className="desktop-only nowrap text-right">
                      {editor && (
                        <button
                          className="ghost icon"
                          aria-label="Check now"
                          data-tip="Check now"
                          onClick={() => api.post(`/monitors/${m.id}/run`).then(load)}
                        >
                          <Play />
                        </button>
                      )}
                      {editor && (
                        <button className="ghost icon" aria-label="Edit" data-tip="Edit" onClick={() => setModal({ monitor: m })}>
                          <Pencil />
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {modal && (
        <MonitorEditor
          monitor={modal.monitor}
          services={services}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            load();
          }}
        />
      )}
    </div>
  );
}
