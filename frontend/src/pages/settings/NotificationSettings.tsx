import { useState } from "react";
import { BellRing, Moon, Pencil, Plus, ScrollText, Send, Smartphone } from "lucide-react";
import { HubMaintenancePanel, MaintenanceWindowsPanel } from "../../components/HubMaintenance";
import { api, type ChannelType, type Delivery, type DigestSettings, type NotificationChannel, type QuietHours } from "../../lib/api";
import { Dot, errMsg, usePoll } from "../../components/common";
import ConfigFields from "../../components/ConfigFields";
import ServicePicker from "../../components/ServicePicker";
import { localZone } from "../../lib/format";
import { deviceName, pushUnavailable, subscribePush } from "../../lib/push";
import { Dialog, EmptyState, useConfirm, TimeAgo, ErrorState, PageSkeleton, useToast } from "../../ui";

export interface TypesResponse {
  types: ChannelType[];
  events: Record<string, string>;
  default_events: string[];
  /** What this user's personal channels may receive. */
  allowed_events: string[];
}

/** Hub channels (admin) or the signed-in user's own channels. */
type Scope = "hub" | "mine";
const BASE: Record<Scope, string> = { hub: "/notifications/channels", mine: "/notifications/mine" };

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" });

function ChannelEditor({
  meta,
  scope,
  channel,
  onClose,
  onSaved,
}: {
  meta: TypesResponse;
  scope: Scope;
  channel?: NotificationChannel;
  onClose: () => void;
  onSaved: () => void;
}) {
  const confirm = useConfirm();
  // App notifications are added with "Turn on for this device", not picked from the list.
  const types = meta.types.filter((t) => (scope === "hub" ? !t.personal_only : !t.personal_only || t.key === channel?.type));
  const eventKeys = Object.keys(meta.events).filter((k) => scope === "hub" || meta.allowed_events.includes(k));
  const [type, setType] = useState(channel?.type ?? types[0].key);
  const [name, setName] = useState(channel?.name ?? "");
  const [config, setConfig] = useState<Record<string, unknown>>(channel?.config ?? {});
  const [events, setEvents] = useState<string[]>(channel?.events ?? meta.default_events.filter((e) => eventKeys.includes(e)));
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [serviceIds, setServiceIds] = useState<number[]>(channel?.service_ids ?? []);
  const zone = localZone();
  const [quiet, setQuiet] = useState<QuietHours>(
    channel?.quiet?.start ? channel.quiet : { enabled: false, start: "22:00", end: "07:00", timezone: zone, urgent: true },
  );
  const [digest, setDigest] = useState<DigestSettings>(
    channel?.digest?.timezone ? channel.digest : { enabled: false, hour: 8, timezone: zone },
  );
  const [error, setError] = useState<string | null>(null);
  const def = meta.types.find((t) => t.key === type)!;

  const save = async () => {
    setError(null);
    const body = { name: name || def.name, type, config, events, enabled, service_ids: serviceIds, quiet, digest };
    try {
      if (channel) await api.put(`${BASE[scope]}/${channel.id}`, body);
      else await api.post(BASE[scope], body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async () => {
    if (!channel || !(await confirm({ title: `Delete ${channel.name}?`, message: "Alerts stop going to this channel." }))) return;
    try {
      await api.del(`${BASE[scope]}/${channel.id}`);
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
              {types.map((t) => (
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
        {!def.personal_only && (
          <div className="form-grid">
            <ConfigFields
              fields={def.fields}
              config={config}
              setField={(k, v) => setConfig((c) => ({ ...c, [k]: v }))}
              secretsSet={channel?.secrets_set}
            />
          </div>
        )}
        <div className="stack gap-6">
          <h3>Send</h3>
          <div className="row wrap gap-14">
            {eventKeys.map((k) => (
              <label key={k} className="check">
                <input type="checkbox" checked={events.includes(k)} onChange={() => toggle(k)} /> {meta.events[k]}
              </label>
            ))}
          </div>
        </div>
        <div className="stack gap-6 subsection">
          <h3>Only about</h3>
          <ServicePicker value={serviceIds} onChange={setServiceIds} />
          <div className="faint fs-sm">Monitor alerts and incidents for other services are skipped. Other kinds of event always come.</div>
        </div>
        <div className="stack gap-6 subsection">
          <label className="check">
            <input type="checkbox" checked={quiet.enabled} onChange={(e) => setQuiet({ ...quiet, enabled: e.target.checked })} />
            <strong>Quiet hours</strong>
          </label>
          {quiet.enabled && (
            <>
              <div className="row wrap gap-10">
                <label className="field">
                  From
                  <input type="time" value={quiet.start} onChange={(e) => setQuiet({ ...quiet, start: e.target.value })} />
                </label>
                <label className="field">
                  Until
                  <input type="time" value={quiet.end} onChange={(e) => setQuiet({ ...quiet, end: e.target.value })} />
                </label>
              </div>
              <label className="check">
                <input type="checkbox" checked={quiet.urgent} onChange={(e) => setQuiet({ ...quiet, urgent: e.target.checked })} /> Still
                send &ldquo;down&rdquo; alerts right away
              </label>
              <div className="faint fs-sm">
                Everything else waits and arrives as one summary when quiet hours end. Times are in {quiet.timezone}.
              </div>
            </>
          )}
        </div>
        <div className="stack gap-6 subsection">
          <label className="check">
            <input type="checkbox" checked={digest.enabled} onChange={(e) => setDigest({ ...digest, enabled: e.target.checked })} />
            <strong>Daily summary instead</strong>
          </label>
          {digest.enabled && (
            <>
              <label className="field max-w-240">
                Send at
                <select value={digest.hour} onChange={(e) => setDigest({ ...digest, hour: Number(e.target.value) })}>
                  {HOURS.map((h) => (
                    <option key={h} value={h}>
                      {hourLabel(h)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="faint fs-sm">
                Collects every event and sends one message a day ({digest.timezone}). &ldquo;Down&rdquo; alerts still come right away if
                quiet hours allow them.
              </div>
            </>
          )}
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
function DeliveryLog({ scope, channel, onClose }: { scope: Scope; channel: NotificationChannel; onClose: () => void }) {
  const [data, setData] = useState<{ deliveries: Delivery[]; held: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePoll(
    () => {
      api
        .get<{ deliveries: Delivery[]; held: number }>(`${BASE[scope]}/${channel.id}/deliveries`)
        .then(setData)
        .catch((e) => setError(errMsg(e)));
    },
    5000,
    [channel.id],
  );
  const rows = data?.deliveries;
  return (
    <Dialog title={`Delivery log · ${channel.name}`} onClose={onClose} wide>
      {error && <div className="error-text">{error}</div>}
      {data && data.held > 0 && (
        <div className="subtle mb-10">
          <Moon size={14} /> {data.held} {data.held === 1 ? "event is" : "events are"} waiting for the summary (quiet hours or daily
          summary).
        </div>
      )}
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

/** The list of channels with test, log and edit, shared by the hub's and your own. */
function ChannelList({
  scope,
  meta,
  channels,
  reload,
}: {
  scope: Scope;
  meta: TypesResponse;
  channels: NotificationChannel[];
  reload: () => void;
}) {
  const [modal, setModal] = useState<{ channel?: NotificationChannel } | null>(null);
  const [log, setLog] = useState<NotificationChannel | null>(null);
  const [testing, setTesting] = useState<Record<number, string>>({});
  const test = async (c: NotificationChannel) => {
    setTesting((t) => ({ ...t, [c.id]: "sending…" }));
    try {
      const r = await api.post<{ ok: boolean; error: string | null }>(`${BASE[scope]}/${c.id}/test`);
      setTesting((t) => ({ ...t, [c.id]: r.ok ? "sent ✓" : `failed: ${r.error}` }));
    } catch (e) {
      setTesting((t) => ({ ...t, [c.id]: errMsg(e) }));
    }
    reload();
  };
  const summary = (c: NotificationChannel) => {
    const parts = [
      meta.types.find((t) => t.key === c.type)?.name ?? c.type,
      c.events.map((e) => meta.events[e] ?? e).join(", ") || "nothing",
    ];
    if (c.service_ids.length) parts.push(`${c.service_ids.length} service${c.service_ids.length === 1 ? "" : "s"}`);
    if (c.digest.enabled) parts.push(`daily summary at ${hourLabel(c.digest.hour)}`);
    if (c.quiet.enabled) parts.push(`quiet ${c.quiet.start}–${c.quiet.end}`);
    return parts.join(" · ");
  };
  return (
    <>
      <div className="row end">
        <button onClick={() => setModal({})}>
          <Plus /> Add
        </button>
      </div>
      {channels.length > 0 && (
        <div className="scroll-x">
          <table className="list">
            <tbody>
              {channels.map((c) => (
                <tr key={c.id} className={c.enabled ? undefined : "dimmed"}>
                  <td className="w-20">
                    <Dot status={c.last_error ? "down" : c.last_sent_at ? "up" : "unknown"} title={c.last_error ?? undefined} />
                  </td>
                  <td>
                    <div className="strong">
                      {c.name}
                      {c.in_quiet_hours && c.quiet.enabled && (
                        <span className="pill ml-6">
                          <Moon size={12} /> quiet now
                        </span>
                      )}
                    </div>
                    <div className="faint fs-sm">{summary(c)}</div>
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
      )}
      {log && <DeliveryLog scope={scope} channel={log} onClose={() => setLog(null)} />}
      {modal && (
        <ChannelEditor
          meta={meta}
          scope={scope}
          channel={modal.channel}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            reload();
          }}
        />
      )}
    </>
  );
}

/** Settings → Account: your own channels and app notifications on this device. Any role. */
export function MyNotifications() {
  const toast = useToast();
  const [meta, setMeta] = useState<TypesResponse | null>(null);
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [busy, setBusy] = useState(false);
  const load = () => api.get<NotificationChannel[]>("/notifications/mine").then(setChannels);
  const { error, retry } = usePoll(async () => {
    const [m] = await Promise.all([api.get<TypesResponse>("/notifications/types"), load()]);
    setMeta(m);
  }, 0);
  const unavailable = pushUnavailable();

  const enablePush = async () => {
    if (!meta) return;
    setBusy(true);
    try {
      const subscription = await subscribePush();
      const events = meta.default_events.filter((e) => meta.allowed_events.includes(e));
      await api.post("/notifications/mine", { name: deviceName(), type: "webpush", config: { subscription }, events });
      toast.success("App notifications are on for this device");
      load();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="glass panel">
      <h3 className="mb-8">My notifications</h3>
      <div className="subtle fs-ui mb-10">
        Your own alerts, separate from the hub&rsquo;s channels: pick the services you care about, set quiet hours, or get a daily summary.
      </div>
      {error && <ErrorState error={error} onRetry={retry} />}
      {meta && (
        <div className="stack">
          <div className="row wrap gap-10">
            <button className="primary" disabled={busy || !!unavailable} onClick={enablePush}>
              <Smartphone /> Turn on app notifications for this device
            </button>
            {unavailable && <span className="faint fs-sm">{unavailable}</span>}
          </div>
          {channels.length === 0 && (
            <EmptyState icon={<BellRing />}>
              No personal channels yet. Turn on app notifications above, or add ntfy, email or another channel.
            </EmptyState>
          )}
          <ChannelList scope="mine" meta={meta} channels={channels} reload={load} />
        </div>
      )}
    </div>
  );
}

export default function NotificationSettings() {
  const [meta, setMeta] = useState<TypesResponse | null>(null);
  const [channels, setChannels] = useState<NotificationChannel[]>([]);
  const [baseUrl, setBaseUrl] = useState("");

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

  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>Notification channels</h3>
        </div>
        {channels.length === 0 && (
          <EmptyState icon={<BellRing />}>
            Add a channel (ntfy, Discord, email, a webhook…) to be told when a monitor goes down or something security-relevant happens.
            Everyone can also set up their own in Settings → Account.
          </EmptyState>
        )}
        <ChannelList scope="hub" meta={meta} channels={channels} reload={load} />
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
        alerted is up again. A failed send is retried three times (after 10 seconds, 1 minute and 5 minutes), even if the hub restarts in
        between.
      </div>
      <HubMaintenancePanel />
      <MaintenanceWindowsPanel />
    </div>
  );
}
