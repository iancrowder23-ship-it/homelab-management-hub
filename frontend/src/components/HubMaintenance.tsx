import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, Construction, Plus, Trash2 } from "lucide-react";
import { api, isAdmin, type HubMaintenance, type MaintenanceWindow, type OpenWindow } from "../lib/api";
import { useAuth } from "../auth";
import { localZone } from "../lib/format";
import { useServices } from "../lib/services";
import ServicePicker from "./ServicePicker";
import { errMsg, usePoll } from "./common";
import { useToast } from "../ui";

const CHANGED = "hub:maintenance";

/** The hub-wide maintenance window, polled once a minute and refreshed when it's changed here. */
export function useHubMaintenance(): HubMaintenance | null {
  return useMaintenanceState().maintenance;
}

/** The one-off hub window and the recurring windows open right now. */
function useMaintenanceState(): { maintenance: HubMaintenance | null; windows: OpenWindow[] } {
  const [m, setM] = useState<{ maintenance: HubMaintenance | null; windows: OpenWindow[] }>({ maintenance: null, windows: [] });
  const load = () =>
    api
      .get<{ maintenance: HubMaintenance | null; windows?: OpenWindow[] }>("/maintenance")
      .then((r) => setM({ maintenance: r.maintenance, windows: r.windows ?? [] }))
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

/** Shown at the top of every page while a hub-wide window (one-off or recurring) is on. */
export function HubMaintenanceBanner() {
  const { maintenance: m, windows } = useMaintenanceState();
  const { user } = useAuth();
  const { data } = useServices();
  const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const names = (ids: number[]) =>
    (data?.services ?? [])
      .filter((s) => ids.includes(s.id))
      .map((s) => s.name)
      .join(", ");
  if (!m && windows.length === 0) return null;
  return (
    <>
      {m && (
        <div className="hub-banner" role="status">
          <Construction size={18} />
          <span className="grow">
            <strong>Hub maintenance.</strong> {describe(m)}
          </span>
          {isAdmin(user) && <Link to="/settings/notifications">Change</Link>}
        </div>
      )}
      {windows.map((w) => (
        <div key={w.id} className="hub-banner" role="status">
          <CalendarClock size={18} />
          <span className="grow">
            <strong>{w.name}.</strong> {w.service_ids.length ? `Alerts for ${names(w.service_ids) || "some services"} are` : "Alerts are"}{" "}
            silenced until {time(w.closes_at)}.
          </span>
          {isAdmin(user) && <Link to="/settings/notifications">Change</Link>}
        </div>
      ))}
    </>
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

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function blankWindow(): MaintenanceWindow {
  return { name: "Weekly updates", days: [6], start: "03:00", minutes: 60, timezone: localZone(), service_ids: [], enabled: true };
}

/** Settings → Notifications: recurring windows (e.g. Sunday 3–4 AM) that silence alerts on a schedule. */
export function MaintenanceWindowsPanel() {
  const toast = useToast();
  const [rows, setRows] = useState<MaintenanceWindow[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api
      .get<{ windows: MaintenanceWindow[] }>("/maintenance/windows")
      .then((r) => {
        setRows(r.windows);
        setDirty(false);
      })
      .catch((e) => setError(errMsg(e)));
  useEffect(() => {
    load();
  }, []);
  const edit = (i: number, patch: Partial<MaintenanceWindow>) => {
    setRows((r) => r && r.map((w, j) => (j === i ? { ...w, ...patch } : w)));
    setDirty(true);
  };
  const save = async () => {
    setError(null);
    try {
      const body = (rows ?? []).map(({ id, name, days, start, minutes, timezone, service_ids, enabled }) => ({
        id,
        name,
        days,
        start,
        minutes,
        timezone,
        service_ids,
        enabled,
      }));
      const r = await api.put<{ windows: MaintenanceWindow[] }>("/maintenance/windows", { windows: body });
      setRows(r.windows);
      setDirty(false);
      window.dispatchEvent(new Event(CHANGED));
      toast.success("Maintenance windows saved");
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const when = (w: MaintenanceWindow) =>
    w.next_open ? new Date(w.next_open).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : null;

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Recurring maintenance</h3>
        <div className="grow" />
        <button
          onClick={() => {
            setRows((r) => [...(r ?? []), blankWindow()]);
            setDirty(true);
          }}
        >
          <Plus /> Add window
        </button>
      </div>
      <div className="subtle fs-ui mb-10">
        Silence alerts on a schedule, for example while unattended upgrades run every Sunday night. Pick services to silence only those, or
        leave it on every service.
      </div>
      {rows && rows.length === 0 && <div className="faint fs-sm">No recurring windows.</div>}
      <div className="stack">
        {rows?.map((w, i) => (
          <div key={w.id ?? `new-${i}`} className="stack gap-6 subsection">
            <div className="row wrap gap-10">
              <input className="grow" aria-label="Window name" value={w.name} onChange={(e) => edit(i, { name: e.target.value })} />
              {w.open && <span className="pill">open now</span>}
              {!w.open && w.enabled && when(w) && <span className="faint fs-sm">next {when(w)}</span>}
              <label className="check">
                <input type="checkbox" checked={w.enabled} onChange={(e) => edit(i, { enabled: e.target.checked })} /> On
              </label>
              <button
                className="ghost icon"
                aria-label={`Remove ${w.name}`}
                onClick={() => {
                  setRows((r) => r && r.filter((_, j) => j !== i));
                  setDirty(true);
                }}
              >
                <Trash2 />
              </button>
            </div>
            <div className="day-picker" role="group" aria-label="Days">
              {DAYS.map((d, n) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={w.days.includes(n)}
                  onClick={() => edit(i, { days: w.days.includes(n) ? w.days.filter((x) => x !== n) : [...w.days, n].sort() })}
                >
                  {d}
                </button>
              ))}
            </div>
            <div className="form-grid">
              <label className="field">
                Starts at ({w.timezone})
                <input type="time" value={w.start} onChange={(e) => edit(i, { start: e.target.value })} />
              </label>
              <label className="field">
                Lasts (minutes)
                <input type="number" min={5} max={1440} value={w.minutes} onChange={(e) => edit(i, { minutes: Number(e.target.value) })} />
              </label>
            </div>
            <ServicePicker value={w.service_ids} onChange={(ids) => edit(i, { service_ids: ids })} allLabel="Every service (whole hub)" />
          </div>
        ))}
      </div>
      {error && <div className="error-text">{error}</div>}
      {dirty && (
        <div className="row end mt-12">
          <button onClick={load}>Discard</button>
          <button className="primary" onClick={save}>
            Save windows
          </button>
        </div>
      )}
    </div>
  );
}
