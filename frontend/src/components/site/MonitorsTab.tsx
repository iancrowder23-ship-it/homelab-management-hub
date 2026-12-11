import { useState } from "react";
import { Activity, Pencil, Play, Plus } from "lucide-react";
import { api, type Monitor, type Service, type Uptime } from "../../lib/api";
import { Dot, errMsg, MonitorMessage, usePoll } from "../common";
import MonitorHistory from "../MonitorHistory";
import { UptimeTiles } from "./OverviewTab";
import { EmptyState, TimeAgo } from "../../ui";

interface Props {
  service: Service;
  monitors: Monitor[];
  editor: boolean;
  onReload: () => void;
  onAdd: () => void;
  onEdit: (m: Monitor) => void;
}

const fmtPct = (v: number | null | undefined) => (v == null ? "–" : `${v.toFixed(v === 100 ? 0 : 1)}%`);

/** This service's checks, each with its history bar, last result and uptime. */
export default function MonitorsTab({ service, monitors, editor, onReload, onAdd, onEdit }: Props) {
  const [uptime, setUptime] = useState<Uptime | null>(null);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  usePoll(
    () => {
      api
        .get<Uptime>(`/services/${service.id}/uptime`)
        .then(setUptime)
        .catch(() => {});
    },
    60000,
    [service.id, tick],
  );

  const run = async (m: Monitor) => {
    setError(null);
    try {
      await api.post(`/monitors/${m.id}/run`);
      setTick((t) => t + 1);
      onReload();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const byId = new Map(uptime?.monitors.map((u) => [u.id, u]));

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Monitors</h3>
        {service.maintenance && <span className="pill maint">Alerts paused for maintenance</span>}
        <div className="grow" />
        {editor && (
          <button onClick={onAdd}>
            <Plus /> Add monitor
          </button>
        )}
      </div>
      {monitors.length > 0 && (
        <div className="mb-14">
          <UptimeTiles uptime={uptime?.service ?? null} />
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      {monitors.length === 0 && (
        <EmptyState icon={<Activity />}>
          No health checks yet. {editor ? "Add" : "An editor can add"} an HTTP, TCP, ping, TLS-certificate or domain-expiry check.
        </EmptyState>
      )}
      {monitors.length > 0 && (
        <div className="scroll-x">
          <table className="list">
            <thead>
              <tr>
                <th />
                <th>Check</th>
                <th>Last result</th>
                <th className="desktop-only">History</th>
                <th className="num">24 h</th>
                <th className="num">7 d</th>
                <th className="num">30 d</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {monitors.map((m) => {
                const u = byId.get(m.id);
                return (
                  <tr key={m.id} className={m.enabled ? undefined : "dimmed"}>
                    <td className="w-20">
                      <Dot status={m.enabled ? m.status : undefined} />
                    </td>
                    <td>
                      <div className="strong">
                        {m.name} <span className="pill">{m.type}</span>
                      </div>
                      <div className="faint fs-sm">{m.target}</div>
                    </td>
                    <td className="subtle fs-sm">
                      <MonitorMessage message={m.last_message} target={m.target} />
                      <div className="faint">
                        <TimeAgo iso={m.last_checked} />
                        {m.last_latency_ms != null ? ` · ${m.last_latency_ms} ms` : ""}
                      </div>
                    </td>
                    <td className="desktop-only">
                      <MonitorHistory id={m.id} refreshKey={tick} />
                    </td>
                    <td className="num">{fmtPct(u?.["24h"])}</td>
                    <td className="num">{fmtPct(u?.["7d"])}</td>
                    <td className="num">{fmtPct(u?.["30d"])}</td>
                    <td className="nowrap text-right">
                      {editor && (
                        <button className="ghost icon" aria-label="Check now" data-tip="Check now" onClick={() => run(m)}>
                          <Play />
                        </button>
                      )}
                      {editor && (
                        <button className="ghost icon" aria-label="Edit" data-tip="Edit" onClick={() => onEdit(m)}>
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
    </div>
  );
}
