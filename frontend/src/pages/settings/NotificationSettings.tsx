import { useEffect, useState } from "react";
import { BellRing, Pencil, Plus, ScrollText, Send } from "lucide-react";
import { HubMaintenancePanel } from "../../components/HubMaintenance";
import { api, type ChannelType, type Delivery, type NotificationChannel } from "../../lib/api";
import { timeAgo } from "../../lib/format";
import { Dot, Empty, Modal, errMsg, usePoll } from "../../components/common";
import ConfigFields from "../../components/ConfigFields";

interface TypesResponse { types: ChannelType[]; events: Record<string, string>; default_events: string[] }

function ChannelEditor({ meta, channel, onClose, onSaved }: { meta: TypesResponse; channel?: NotificationChannel; onClose: () => void; onSaved: () => void }) {
  const [type, setType] = useState(channel?.type ?? meta.types[0].key);
  const [name, setName] = useState(channel?.name ?? "");
  const [config, setConfig] = useState<Record<string, unknown>>(channel?.config ?? {});
  const [events, setEvents] = useState<string[]>(channel?.events ?? meta.default_events);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [error, setError] = useState<string | null>(null);
  const def = meta.types.find((t) => t.key === type)!;

  const save = async () => {
    setError(null);
    const body = { name: name || def.name, type, config, events, enabled };
    try {
      if (channel) await api.put(`/notifications/channels/${channel.id}`, body);
      else await api.post("/notifications/channels", body);
      onSaved();
    } catch (e) { setError(errMsg(e)); }
  };
  const remove = async () => {
    if (!channel || !confirm(`Delete ${channel.name}?`)) return;
    await api.del(`/notifications/channels/${channel.id}`);
    onSaved();
  };
  const toggle = (k: string) => setEvents((ev) => (ev.includes(k) ? ev.filter((e) => e !== k) : [...ev, k]));

  return (
    <Modal title={channel ? `Edit ${channel.name}` : "Add notification channel"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Type
            <select value={type} disabled={!!channel} onChange={(e) => { setType(e.target.value); setConfig({}); }}>
              {meta.types.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
            </select>
          </label>
          <label className="field">Name<input value={name} placeholder={def.name} onChange={(e) => setName(e.target.value)} /></label>
        </div>
        {def.description && <div className="subtle">{def.description}</div>}
        <div className="form-grid">
          <ConfigFields fields={def.fields} config={config} setField={(k, v) => setConfig((c) => ({ ...c, [k]: v }))} secretsSet={channel?.secrets_set} />
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <h3>Send</h3>
          <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
            {Object.entries(meta.events).map(([k, label]) => (
              <label key={k} className="check"><input type="checkbox" checked={events.includes(k)} onChange={() => toggle(k)} /> {label}</label>
            ))}
          </div>
        </div>
        <label className="check"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {channel && <button className="danger" onClick={remove}>Delete</button>}
          <div style={{ flex: 1 }} />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

/** The channel's last 50 deliveries, with retries. Refreshes while any is still being retried. */
function DeliveryLog({ channel, onClose }: { channel: NotificationChannel; onClose: () => void }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePoll(() => {
    api.get<Delivery[]>(`/notifications/channels/${channel.id}/deliveries`).then(setRows).catch((e) => setError(errMsg(e)));
  }, 5000, [channel.id]);
  return (
    <Modal title={`Delivery log · ${channel.name}`} onClose={onClose} wide>
      {error && <div className="error-text">{error}</div>}
      {rows && rows.length === 0 && <div className="subtle">Nothing sent to this channel yet.</div>}
      {rows && rows.length > 0 && (
        <table className="list">
          <thead><tr><th style={{ width: 20 }} /><th>When</th><th>Event</th><th>Attempts</th><th>Result</th></tr></thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id}>
                <td><Dot status={d.ok ? "up" : d.pending ? "warn" : "down"} /></td>
                <td className="subtle" title={new Date(d.created_at).toLocaleString()}>{timeAgo(d.created_at)}</td>
                <td><div>{d.title}</div><div className="faint" style={{ fontSize: 12 }}>{d.event}</div></td>
                <td className="num">{d.attempts}</td>
                <td className={d.ok ? "subtle" : "error-text"} style={{ fontSize: 12.5, maxWidth: 320 }}>
                  {d.ok ? "Sent" : d.pending ? `Retrying · ${d.error}` : d.error}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

export default function NotificationSettings() {
  const [meta, setMeta] = useState<TypesResponse | null>(null);
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [modal, setModal] = useState<{ channel?: NotificationChannel } | null>(null);
  const [log, setLog] = useState<NotificationChannel | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [testing, setTesting] = useState<Record<number, string>>({});
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => api.get<NotificationChannel[]>("/notifications/channels").then(setChannels);
  useEffect(() => {
    api.get<TypesResponse>("/notifications/types").then(setMeta);
    api.get<{ base_url: string }>("/notifications/settings").then((s) => setBaseUrl(s.base_url));
    load();
  }, []);

  const test = async (c: NotificationChannel) => {
    setTesting((t) => ({ ...t, [c.id]: "sending…" }));
    try {
      const r = await api.post<{ ok: boolean; error: string | null }>(`/notifications/channels/${c.id}/test`);
      setTesting((t) => ({ ...t, [c.id]: r.ok ? "sent ✓" : `failed: ${r.error}` }));
    } catch (e) {
      setTesting((t) => ({ ...t, [c.id]: errMsg(e) }));
    }
    load();
  };
  const saveBase = async () => {
    try { await api.put("/notifications/settings", { base_url: baseUrl.trim() }); setMsg("Saved"); }
    catch (e) { setMsg(errMsg(e)); }
    setTimeout(() => setMsg(null), 2000);
  };

  if (!meta) return <div className="subtle">Loading…</div>;
  const eventLabels = (c: NotificationChannel) => c.events.map((e) => meta.events[e] ?? e).join(", ") || "nothing";

  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head"><h3>Notification channels</h3><div className="grow" /><button onClick={() => setModal({})}><Plus /> Add</button></div>
        {channels.length === 0 && (
          <Empty icon={<BellRing />}>Add a channel (ntfy, Discord, email, a webhook…) to be told when a monitor goes down or something security-relevant happens.</Empty>
        )}
        <table className="list"><tbody>
          {channels.map((c) => (
            <tr key={c.id} style={{ opacity: c.enabled ? 1 : 0.5 }}>
              <td style={{ width: 20 }}><Dot status={c.last_error ? "down" : c.last_sent_at ? "up" : "unknown"} title={c.last_error ?? undefined} /></td>
              <td>
                <div style={{ fontWeight: 600 }}>{c.name}</div>
                <div className="faint" style={{ fontSize: 12 }}>{meta.types.find((t) => t.key === c.type)?.name ?? c.type} · {eventLabels(c)}</div>
              </td>
              <td className="subtle" style={{ fontSize: 12.5 }}>
                {testing[c.id] ?? (c.last_error ? <span className="error-text">{c.last_error}</span> : c.last_sent_at ? `last sent ${timeAgo(c.last_sent_at)}` : "never sent")}
              </td>
              <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                <button className="ghost" onClick={() => test(c)}><Send /> Test</button>
                <button className="ghost icon" title="Delivery log" aria-label={`Delivery log for ${c.name}`} onClick={() => setLog(c)}><ScrollText /></button>
                <button className="ghost icon" onClick={() => setModal({ channel: c })}><Pencil /></button>
              </td>
            </tr>
          ))}
        </tbody></table>
      </div>
      <div className="glass panel">
        <h3 style={{ marginBottom: 8 }}>Links in notifications</h3>
        <div className="subtle" style={{ fontSize: 13, marginBottom: 10 }}>The address you open the hub at, so alerts can link straight to the service. Leave blank for no links.</div>
        <div className="row">
          <input style={{ flex: 1 }} value={baseUrl} placeholder="http://10.0.0.20:8080" onChange={(e) => setBaseUrl(e.target.value)} />
          <button className="primary" onClick={saveBase}>Save</button>
          {msg && <span className="subtle">{msg}</span>}
        </div>
      </div>
      <div className="faint" style={{ fontSize: 12 }}>
        Monitors alert after two results in a row with the new status (change it per monitor). Recoveries are sent once a monitor that alerted is up again.
        A failed send is retried three times (after 10 seconds, 1 minute and 5 minutes).
      </div>
      <HubMaintenancePanel />
      {log && <DeliveryLog channel={log} onClose={() => setLog(null)} />}
      {modal && <ChannelEditor meta={meta} channel={modal.channel} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />}
    </div>
  );
}
