import { useEffect, useState } from "react";
import { Pencil, Play, Plus, Workflow } from "lucide-react";
import { api, type Automation, type Monitor, type PveConnectionResources, type PveStorage, type Schedule } from "../../lib/api";
import { useServices } from "../../lib/services";
import { Dot, errMsg, usePoll } from "../../components/common";
import { Dialog, ConfirmDialog, EmptyState, TimeAgo } from "../../ui";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const EVENTS: [string, string][] = [
  ["monitor.down", "Goes down"],
  ["monitor.warn", "Warning"],
  ["monitor.up", "Recovers"],
];
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

function scheduleText(s: Schedule | Record<string, never>): string {
  if (!("hour" in s)) return "";
  const hour = new Date(2000, 0, 1, s.hour).toLocaleTimeString([], { hour: "numeric" });
  return `${s.frequency === "weekly" ? `${WEEKDAYS[s.weekday]}s` : "Every day"} at ${hour} (${s.timezone})`;
}

function summary(a: Automation, names: Map<number, string>): string {
  const c = a.config as Record<string, string | number | string[] | null>;
  if (a.kind === "guest_backup") return `Back up ${c.kind} ${c.vmid} on ${c.node} to ${c.storage} · ${scheduleText(a.schedule)}`;
  const scope = c.monitor_id ? "one monitor" : c.service_id ? (names.get(Number(c.service_id)) ?? "a service") : "any monitor";
  const when = ((c.events as string[]) ?? []).map((e) => EVENTS.find(([k]) => k === e)?.[1].toLowerCase()).join(", ");
  return `POST to ${c.url} when ${scope} ${when ? `(${when})` : ""}`;
}

/** Settings → Automations (admins): scheduled guest backups and webhooks on monitor alerts. */
export default function AutomationSettings() {
  const { data } = useServices();
  const [rows, setRows] = useState<Automation[] | null>(null);
  const [modal, setModal] = useState<{ automation?: Automation } | null>(null);
  const [result, setResult] = useState<Record<number, { ok: boolean; message: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    api
      .get<Automation[]>("/automations")
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  };
  usePoll(load, 30000);
  const names = new Map((data?.services ?? []).map((s) => [s.id, s.name]));

  const run = async (a: Automation) => {
    try {
      const r = await api.post<{ ok: boolean; message: string }>(`/automations/${a.id}/run`);
      setResult((x) => ({ ...x, [a.id]: r }));
    } catch (e) {
      setResult((x) => ({ ...x, [a.id]: { ok: false, message: errMsg(e) } }));
    }
    load();
  };

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Automations</h3>
        <div className="grow" />
        <button onClick={() => setModal({})}>
          <Plus /> Add automation
        </button>
      </div>
      <p className="subtle mt-0 fs-ui">
        Small "when this, do that" rules: back up a Proxmox guest on a schedule, or call a URL when a monitor goes down or recovers (the
        same alerts notifications get, so maintenance and alert thresholds apply). Every run is in the audit log. For alerts to your phone,
        use Notifications instead.
      </p>
      {error && <div className="error-text">{error}</div>}
      {rows && rows.length === 0 && <EmptyState icon={<Workflow />}>No automations yet.</EmptyState>}
      {rows && rows.length > 0 && (
        <table className="list">
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} className={a.enabled ? undefined : "dimmed"}>
                <td className="w-20">
                  <Dot status={a.last_ok == null ? undefined : a.last_ok ? "up" : "down"} title={a.last_message ?? "not run yet"} />
                </td>
                <td>
                  <div className="strong">
                    {a.name} {!a.enabled && <span className="pill">off</span>}
                  </div>
                  <div className="faint fs-sm">{summary(a, names)}</div>
                </td>
                <td className="subtle fs-md">
                  {a.last_run_at ? (
                    <>
                      Last run <TimeAgo iso={a.last_run_at} />
                      {a.last_message && <div className={a.last_ok ? "faint" : "error-text"}>{a.last_message}</div>}
                    </>
                  ) : (
                    "Not run yet"
                  )}
                  {a.next_run_at && (
                    <div className="faint">
                      Next {new Date(a.next_run_at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}
                    </div>
                  )}
                  {result[a.id] && <div className={result[a.id].ok ? "" : "error-text"}>{result[a.id].message}</div>}
                </td>
                <td className="nowrap text-right">
                  <button
                    className="ghost icon"
                    aria-label={a.kind === "guest_backup" ? "Back up now" : "Send a test event"}
                    data-tip={a.kind === "guest_backup" ? "Back up now" : "Send a test event"}
                    onClick={() => run(a)}
                  >
                    <Play />
                  </button>
                  <button className="ghost icon" aria-label="Edit" data-tip="Edit" onClick={() => setModal({ automation: a })}>
                    <Pencil />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {modal && (
        <AutomationEditor
          automation={modal.automation}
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

function AutomationEditor({ automation, onClose, onSaved }: { automation?: Automation; onClose: () => void; onSaved: () => void }) {
  const { data } = useServices();
  const cfg = (automation?.config ?? {}) as Record<string, unknown>;
  const [name, setName] = useState(automation?.name ?? "");
  const [kind, setKind] = useState<Automation["kind"]>(automation?.kind ?? "guest_backup");
  const [enabled, setEnabled] = useState(automation?.enabled ?? true);
  // guest backup
  const [guest, setGuest] = useState(cfg.vmid ? `${cfg.connection_id}|${cfg.node}|${cfg.kind}|${cfg.vmid}` : "");
  const [storage, setStorage] = useState(String(cfg.storage ?? ""));
  const [mode, setMode] = useState(String(cfg.mode ?? "snapshot"));
  const [schedule, setSchedule] = useState<Schedule>({
    ...{ frequency: "daily", hour: 3, weekday: 0, timezone: localZone() },
    ...((automation?.schedule ?? {}) as Partial<Schedule>),
  } as Schedule);
  const [inventory, setInventory] = useState<PveConnectionResources[]>([]);
  const [storages, setStorages] = useState<PveStorage[]>([]);
  // webhook
  const [url, setUrl] = useState(String(cfg.url ?? ""));
  const [events, setEvents] = useState<string[]>((cfg.events as string[]) ?? ["monitor.down", "monitor.up"]);
  const [serviceId, setServiceId] = useState(cfg.service_id ? String(cfg.service_id) : "");
  const [monitorId, setMonitorId] = useState(cfg.monitor_id ? String(cfg.monitor_id) : "");
  const [headers, setHeaders] = useState("");
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    api
      .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) => setInventory(r.connections))
      .catch(() => {});
    api
      .get<Monitor[]>("/monitors")
      .then(setMonitors)
      .catch(() => {});
  }, []);
  const [cid, node] = guest.split("|");
  useEffect(() => {
    if (!cid || !node) return setStorages([]);
    api
      .get<PveStorage[]>(`/proxmox/${cid}/${encodeURIComponent(node)}/storage`)
      .then((r) => setStorages(r.filter((s) => s.content.split(",").includes("backup") && s.active !== 0)))
      .catch(() => setStorages([]));
  }, [cid, node]);

  const save = async () => {
    setError(null);
    let body: Record<string, unknown> = {
      name: name.trim() || (kind === "guest_backup" ? "Guest backup" : "Monitor webhook"),
      kind,
      enabled,
    };
    if (kind === "guest_backup") {
      const [c, n, k, v] = guest.split("|");
      body = { ...body, config: { connection_id: Number(c), node: n, kind: k, vmid: Number(v), storage, mode }, schedule };
    } else {
      let parsed: Record<string, string> | undefined;
      if (headers.trim()) {
        try {
          parsed = JSON.parse(headers);
        } catch {
          setError('Headers must be JSON, like {"Authorization": "Bearer …"}');
          return;
        }
      }
      body = {
        ...body,
        config: {
          url: url.trim(),
          events,
          service_id: serviceId ? Number(serviceId) : null,
          monitor_id: monitorId ? Number(monitorId) : null,
        },
        ...(parsed !== undefined ? { headers: parsed } : {}),
      };
    }
    try {
      if (automation) await api.put(`/automations/${automation.id}`, body);
      else await api.post("/automations", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const guests = inventory.flatMap((c) => c.guests.filter((g) => g.vmid != null && !g.template).map((g) => ({ c, g })));
  const scopedMonitors = monitors.filter((m) => !serviceId || m.service_id === Number(serviceId));
  const ok = kind === "guest_backup" ? !!guest && !!storage : /^https?:\/\/\S+$/.test(url.trim()) && events.length > 0;

  return (
    <Dialog title={automation ? `Edit ${automation.name}` : "Add automation"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            What it does
            <select value={kind} disabled={!!automation} onChange={(e) => setKind(e.target.value as Automation["kind"])}>
              <option value="guest_backup">Back up a Proxmox guest on a schedule</option>
              <option value="monitor_webhook">Call a URL when a monitor alerts</option>
            </select>
          </label>
          <label className="field">
            Name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={kind === "guest_backup" ? "Nightly Plex backup" : "Tell Home Assistant"}
              maxLength={128}
            />
          </label>
        </div>

        {kind === "guest_backup" ? (
          <div className="form-grid">
            <label className="field">
              Guest
              <select
                value={guest}
                onChange={(e) => {
                  setGuest(e.target.value);
                  setStorage("");
                }}
              >
                <option value="">Choose…</option>
                {guests.map(({ c, g }) => (
                  <option key={`${c.id}-${g.vmid}`} value={`${c.id}|${g.node}|${g.type}|${g.vmid}`}>
                    {g.name ?? g.vmid} ({g.type} {g.vmid} on {g.node}
                    {inventory.length > 1 ? `, ${c.name}` : ""})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Backup storage
              {storages.length ? (
                <select value={storage} onChange={(e) => setStorage(e.target.value)}>
                  <option value="">Choose…</option>
                  {storages.map((s) => (
                    <option key={s.storage} value={s.storage}>
                      {s.storage}
                    </option>
                  ))}
                </select>
              ) : (
                <input value={storage} onChange={(e) => setStorage(e.target.value)} placeholder="local" />
              )}
            </label>
            <label className="field">
              Mode
              <select value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="snapshot">Snapshot (no downtime)</option>
                <option value="suspend">Suspend</option>
                <option value="stop">Stop</option>
              </select>
            </label>
            <label className="field">
              How often
              <select
                value={schedule.frequency}
                onChange={(e) => setSchedule({ ...schedule, frequency: e.target.value as Schedule["frequency"] })}
              >
                <option value="daily">Every day</option>
                <option value="weekly">Once a week</option>
              </select>
            </label>
            {schedule.frequency === "weekly" && (
              <label className="field">
                Day
                <select value={schedule.weekday} onChange={(e) => setSchedule({ ...schedule, weekday: Number(e.target.value) })}>
                  {WEEKDAYS.map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              Time
              <select value={schedule.hour} onChange={(e) => setSchedule({ ...schedule, hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" })}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Time zone
              <input value={schedule.timezone} onChange={(e) => setSchedule({ ...schedule, timezone: e.target.value })} />
            </label>
            <div className="field-help full">
              Needs VM.Backup and Datastore.AllocateSpace for the hub's Proxmox token. Keeping old backups is up to the storage's retention
              settings in Proxmox.
            </div>
          </div>
        ) : (
          <div className="form-grid">
            <label className="field full">
              URL
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://homeassistant.lan:8123/api/webhook/…" />
            </label>
            <div className="field full">
              When the monitor
              <div className="row gap-14">
                {EVENTS.map(([k, label]) => (
                  <label key={k} className="check">
                    <input
                      type="checkbox"
                      checked={events.includes(k)}
                      onChange={() => setEvents((ev) => (ev.includes(k) ? ev.filter((x) => x !== k) : [...ev, k]))}
                    />{" "}
                    {label}
                  </label>
                ))}
              </div>
            </div>
            <label className="field">
              Service
              <select
                value={serviceId}
                onChange={(e) => {
                  setServiceId(e.target.value);
                  setMonitorId("");
                }}
              >
                <option value="">Any service</option>
                {(data?.services ?? [])
                  .slice()
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="field">
              Monitor
              <select value={monitorId} onChange={(e) => setMonitorId(e.target.value)}>
                <option value="">Any of its monitors</option>
                {scopedMonitors.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field full">
              Headers (JSON, optional, kept encrypted)
              <textarea
                className="code"
                rows={2}
                value={headers}
                onChange={(e) => setHeaders(e.target.value)}
                placeholder={
                  automation?.headers_set.length
                    ? `Set: ${automation.headers_set.join(", ")}. Leave blank to keep, {} to clear.`
                    : '{"Authorization": "Bearer …"}'
                }
              />
            </label>
            <div className="field-help full">
              The hub POSTs JSON: {"{"}event, title, message, severity, monitor, service, time{"}"}. Use it to drive Home Assistant, n8n or
              Node-RED.
            </div>
          </div>
        )}

        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> On
        </label>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          {automation && (
            <button className="danger" onClick={() => setDeleting(true)}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ok} onClick={save}>
            Save
          </button>
        </div>
      </div>
      {deleting && automation && (
        <ConfirmDialog
          title={`Delete ${automation.name}?`}
          confirmLabel="Delete automation"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api.del(`/automations/${automation.id}`);
            setDeleting(false);
            onSaved();
          }}
        >
          It stops running. Backups it already made stay in Proxmox.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
