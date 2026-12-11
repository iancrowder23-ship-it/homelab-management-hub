import { useState } from "react";
import { BellRing, Pencil, Plus, ScrollText, Send } from "lucide-react";
import { HubMaintenancePanel } from "../../components/HubMaintenance";
import { api, type ChannelType, type Delivery, type NotificationChannel } from "../../lib/api";
import { Dot, errMsg, usePoll } from "../../components/common";
import ConfigFields from "../../components/ConfigFields";
import { Dialog, EmptyState, useConfirm, TimeAgo, ErrorState, PageSkeleton, useToast } from "../../ui";

interface TypesResponse {
  types: ChannelType[];
  events: Record<string, string>;
  default_events: string[];
}

function ChannelEditor({
  meta,
  channel,
  onClose,
  onSaved,
}: {
  meta: TypesResponse;
  channel?: NotificationChannel;
  onClose: () => void;
  onSaved: () => void;
}) {
  const confirm = useConfirm();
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
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async () => {
    if (!channel || !(await confirm({ title: `Delete ${channel.name}?`, message: "Alerts stop going to this channel." }))) return;
    try {
      await api.del(`/notifications/channels/${channel.id}`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const toggle = (k: string) => setEvents((ev) => (ev.includes(k) ? ev.filter((e) => e !== k) : [...ev, k]));

  return (
    <Dialog title={channel ? `Edit ${channel.name}` : "Add notification channel"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Type
            <select
              value={type}
              disabled={!!channel}
              onChange={(e) => {
                setType(e.target.value);
                setConfig({});
              }}
            >
              {meta.types.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Name
            <input value={name} placeholder={def.name} onChange={(e) => setName(e.target.value)} />
          </label>
        </div>
        {def.description && <div className="subtle">{def.description}</div>}
        <div className="form-grid">
          <ConfigFields
            fields={def.fields}
            config={config}
            setField={(k, v) => setConfig((c) => ({ ...c, [k]: v }))}
            secretsSet={channel?.secrets_set}
          />
        </div>
        <div className="stack gap-6">
          <h3>Send</h3>
          <div className="row wrap gap-14">
            {Object.entries(meta.events).map(([k, label]) => (
              <label key={k} className="check">
                <input type="checkbox" checked={events.includes(k)} onChange={() => toggle(k)} /> {label}
              </label>
            ))}
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled
        </label>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {channel && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** The channel's last 50 deliveries, with retries. Refreshes while any is still being retried. */
function DeliveryLog({ channel, onClose }: { channel: NotificationChannel; onClose: () => void }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePoll(
    () => {
      api
        .get<Delivery[]>(`/notifications/channels/${channel.id}/deliveries`)
        .then(setRows)
        .catch((e) => setError(errMsg(e)));
    },
    5000,
    [channel.id],
  );
  return (
    <Dialog title={`Delivery log · ${channel.name}`} onClose={onClose} wide>
      {error && <div className="error-text">{error}</div>}
      {rows && rows.length === 0 && <div className="subtle">Nothing sent to this channel yet.</div>}
      {rows && rows.length > 0 && (
        <table className="list">
          <thead>
            <tr>
              <th className="w-20" />
              <th>When</th>
              <th>Event</th>
              <th>Attempts</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id}>
                <td>
                  <Dot status={d.ok ? "up" : d.pending ? "warn" : "down"} />
                </td>
                <td className="subtle">
                  <TimeAgo iso={d.created_at} />
                </td>
                <td>
                  <div>{d.title}</div>
                  <div className="faint fs-sm">{d.event}</div>
                </td>
                <td className="num">{d.attempts}</td>
                <td className={`${d.ok ? "subtle" : "error-text"} fs-md max-w-320`}>
                  {d.ok ? "Sent" : d.pending ? `Retrying · ${d.error}` : d.error}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Dialog>
  );
}

export default function NotificationSettings() {
  const [meta, setMeta] = useState<TypesResponse | null>(null);
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [modal, setModal] = useState<{ channel?: NotificationChannel } | null>(null);
  const [log, setLog] = useState<NotificationChannel | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [testing, setTesting] = useState<Record<number, string>>({});

  const toast = useToast();
  const load = () => api.get<NotificationChannel[]>("/notifications/channels").then(setChannels);
  const { error, retry } = usePoll(async () => {
    const [m, st] = await Promise.all([
      api.get<TypesResponse>("/notifications/types"),
      api.get<{ base_url: string }>("/notifications/settings"),
      load(),
    ]);
    setMeta(m);
    setBaseUrl(st.base_url);
  }, 0);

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
    try {
      await api.put("/notifications/settings", { base_url: baseUrl.trim() });
      toast.success("Saved");
    } catch (e) {
      toast.error(e);
    }
  };

  if (!meta && error) return <ErrorState error={error} onRetry={retry} />;
  if (!meta) return <PageSkeleton />;
  const eventLabels = (c: NotificationChannel) => c.events.map((e) => meta.events[e] ?? e).join(", ") || "nothing";

  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>Notification channels</h3>
          <div className="grow" />
          <button onClick={() => setModal({})}>
            <Plus /> Add
          </button>
        </div>
        {channels.length === 0 && (
          <EmptyState icon={<BellRing />}>
            Add a channel (ntfy, Discord, email, a webhook…) to be told when a monitor goes down or something security-relevant happens.
          </EmptyState>
        )}
        <table className="list">
          <tbody>
            {channels.map((c) => (
              <tr key={c.id} className={c.enabled ? undefined : "dimmed"}>
                <td className="w-20">
                  <Dot status={c.last_error ? "down" : c.last_sent_at ? "up" : "unknown"} title={c.last_error ?? undefined} />
                </td>
                <td>
                  <div className="strong">{c.name}</div>
                  <div className="faint fs-sm">
                    {meta.types.find((t) => t.key === c.type)?.name ?? c.type} · {eventLabels(c)}
                  </div>
                </td>
                <td className="subtle fs-md">
                  {testing[c.id] ??
                    (c.last_error ? (
                      <span className="error-text">{c.last_error}</span>
                    ) : c.last_sent_at ? (
                      <>
                        last sent <TimeAgo iso={c.last_sent_at} />
                      </>
                    ) : (
                      "never sent"
                    ))}
                </td>
                <td className="text-right nowrap">
                  <button className="ghost" onClick={() => test(c)}>
                    <Send /> Test
                  </button>
                  <button className="ghost icon" title="Delivery log" aria-label={`Delivery log for ${c.name}`} onClick={() => setLog(c)}>
                    <ScrollText />
                  </button>
                  <button className="ghost icon" aria-label={`Edit ${c.name}`} data-tip="Edit" onClick={() => setModal({ channel: c })}>
                    <Pencil />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="glass panel">
        <h3 className="mb-8">Links in notifications</h3>
        <div className="subtle fs-ui mb-10">
          The address you open the hub at, so alerts can link straight to the service. Leave blank for no links.
        </div>
        <div className="row">
          <input className="grow" value={baseUrl} placeholder="http://10.0.0.20:8080" onChange={(e) => setBaseUrl(e.target.value)} />
          <button className="primary" onClick={saveBase}>
            Save
          </button>
        </div>
      </div>
      <div className="faint fs-sm">
        Monitors alert after two results in a row with the new status (change it per monitor). Recoveries are sent once a monitor that
        alerted is up again. A failed send is retried three times (after 10 seconds, 1 minute and 5 minutes).
      </div>
      <HubMaintenancePanel />
      {log && <DeliveryLog channel={log} onClose={() => setLog(null)} />}
      {modal && (
        <ChannelEditor
          meta={meta}
          channel={modal.channel}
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
