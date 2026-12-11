import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Construction } from "lucide-react";
import { api, isAdmin, type HubMaintenance } from "../lib/api";
import { useAuth } from "../auth";
import { errMsg, usePoll } from "./common";

const CHANGED = "hub:maintenance";

/** The hub-wide maintenance window, polled once a minute and refreshed when it's changed here. */
export function useHubMaintenance(): HubMaintenance | null {
  const [m, setM] = useState<HubMaintenance | null>(null);
  const load = () =>
    api
      .get<{ maintenance: HubMaintenance | null }>("/maintenance")
      .then((r) => setM(r.maintenance))
      .catch(() => {});
  usePoll(load, 60000);
  useEffect(() => {
    window.addEventListener(CHANGED, load);
    return () => window.removeEventListener(CHANGED, load);
  }, []);
  return m;
}

function describe(m: HubMaintenance): string {
  const until = m.until ? ` until ${new Date(m.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
  return `Alerts are silenced across the hub${until}${m.reason ? `: ${m.reason}` : ""}.`;
}

/** Shown at the top of every page while a hub-wide window is on. */
export function HubMaintenanceBanner() {
  const m = useHubMaintenance();
  const { user } = useAuth();
  if (!m) return null;
  return (
    <div className="hub-banner" role="status">
      <Construction size={18} />
      <span className="grow">
        <strong>Hub maintenance.</strong> {describe(m)}
      </span>
      {isAdmin(user) && <Link to="/settings/notifications">Change</Link>}
    </div>
  );
}

function localInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Settings → Notifications: start, change or end the hub-wide window (admin). */
export function HubMaintenancePanel() {
  const m = useHubMaintenance();
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setReason(m?.reason ?? "");
    setUntil(m?.until ? localInput(new Date(m.until)) : "");
  }, [m?.since, m?.until, m?.reason]);

  const send = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/maintenance", {
        enabled,
        reason: reason.trim() || null,
        until: enabled && until ? new Date(until).toISOString() : null,
      });
      window.dispatchEvent(new Event(CHANGED));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const preset = (hours: number) => setUntil(localInput(new Date(Date.now() + hours * 3600_000)));

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Hub-wide maintenance</h3>
        {m && (
          <span className="pill">
            On since {new Date(m.since).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
            {m.by ? ` · ${m.by}` : ""}
          </span>
        )}
      </div>
      <div className="subtle fs-ui mb-10">
        Silences every monitor and Grafana alert, for example while you upgrade the Proxmox host. Monitors keep running; anything still down
        when the window ends alerts then. Security and Proxmox notifications are still sent.
      </div>
      <div className="form-grid">
        <label className="field">
          Reason
          <input value={reason} placeholder="Proxmox upgrade" onChange={(e) => setReason(e.target.value)} />
        </label>
        <label className="field">
          Ends (optional)
          <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
          <span className="row gap-6 mt-4">
            {[1, 4, 24].map((h) => (
              <button key={h} type="button" className="ghost" onClick={() => preset(h)}>
                {h} h
              </button>
            ))}
            {until && (
              <button type="button" className="ghost" onClick={() => setUntil("")}>
                No end
              </button>
            )}
          </span>
        </label>
      </div>
      {error && <div className="error-text">{error}</div>}
      <div className="row end mt-12">
        {m && (
          <button disabled={busy} onClick={() => send(false)}>
            End now
          </button>
        )}
        <button className="primary" disabled={busy} onClick={() => send(true)}>
          {m ? "Update" : "Start maintenance"}
        </button>
      </div>
    </div>
  );
}
