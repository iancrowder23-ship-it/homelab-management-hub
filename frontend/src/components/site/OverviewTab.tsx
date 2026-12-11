import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, ExternalLink, KeyRound, Link2, Pencil, Plus, RefreshCw, Wrench } from "lucide-react";
import {
  api,
  servicePath,
  type ProxmoxLink,
  type Service,
  type Uptime,
  type UptimeWindow,
  type VaultItem,
  type WidgetT,
} from "../../lib/api";
import { Dot, Markdown, usePoll } from "../common";
import WidgetView from "../WidgetView";
import { GuestActions } from "../GuestPanel";
import { copyText } from "../VaultPanel";
import { degradedText } from "../ServiceCard";
import MaintenanceDialog from "./MaintenanceDialog";
import { useToast, TimeAgo } from "../../ui";

const WINDOW_LABELS: Record<UptimeWindow, string> = { "24h": "24 hours", "7d": "7 days", "30d": "30 days" };

export function UptimeTiles({ uptime }: { uptime: Uptime["service"] | null }) {
  return (
    <div className="uptime">
      {(Object.keys(WINDOW_LABELS) as UptimeWindow[]).map((w) => {
        const v = uptime?.[w];
        const tone = v == null ? "" : v >= 99.5 ? "good" : v >= 95 ? "warn" : "bad";
        return (
          <div key={w} className={`u ${tone}`}>
            <div className="v">{v == null ? "–" : `${v.toFixed(v === 100 ? 0 : 2)}%`}</div>
            <div className="l">{WINDOW_LABELS[w]}</div>
          </div>
        );
      })}
    </div>
  );
}

/** Power buttons for the linked guest, with its live status. */
function GuestQuickActions({ link, name }: { link: ProxmoxLink; name: string }) {
  const [status, setStatus] = useState<string | null>(null);
  const load = () =>
    api
      .get<{ status: { status: string; qmpstatus?: string } }>(`/proxmox/${link.connection_id}/${link.node}/${link.kind}/${link.vmid}`)
      .then((d) => setStatus(d.status.qmpstatus === "paused" ? "paused" : d.status.status))
      .catch(() => setStatus(null));
  usePoll(load, 15000, [link.connection_id, link.node, link.vmid]);
  if (!status) return null;
  return <GuestActions link={link} status={status} name={name} onDone={load} />;
}

function PinnedCredentials({
  service,
  onFlash,
  onError,
}: {
  service: Service;
  onFlash: (m: string) => void;
  onError: (e: unknown) => void;
}) {
  const [items, setItems] = useState<VaultItem[] | null>(null);
  useEffect(() => {
    api
      .get<VaultItem[]>(`/services/${service.id}/vault?pinned=true`)
      .then(setItems)
      .catch(() => setItems([]));
  }, [service.id]);
  if (!items?.length) return null;
  const copySecret = async (it: VaultItem) => {
    try {
      if (it.type === "totp") {
        await copyText((await api.get<{ code: string }>(`/vault/${it.id}/totp`)).code);
        onFlash("Code copied");
      } else {
        await copyText((await api.post<{ secret: string }>(`/vault/${it.id}/reveal?copy=true`)).secret);
        onFlash("Copied. The clipboard isn't cleared automatically");
      }
    } catch (e) {
      onError(e);
    }
  };
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Credentials</h3>
        <div className="grow" />
        <Link to={servicePath(service.slug, "vault")} className="faint">
          Vault
        </Link>
      </div>
      <div className="stack gap-6">
        {items.map((it) => (
          <div key={it.id} className="copy-line">
            <KeyRound size={15} className="subtle" />
            <div className="grow min-w-0">
              <div className="strong">{it.name}</div>
              {it.username && <div className="faint fs-sm">{it.username}</div>}
            </div>
            {it.username && (
              <button className="ghost" title="Copy username" onClick={() => copyText(it.username!).then(() => onFlash("Username copied"))}>
                User
              </button>
            )}
            <button
              className="ghost icon"
              aria-label={it.type === "totp" ? "Copy code" : "Copy (audited)"}
              data-tip={it.type === "totp" ? "Copy code" : "Copy (audited)"}
              onClick={() => copySecret(it)}
            >
              <Copy />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

interface Props {
  service: Service;
  editor: boolean;
  onReload: () => void;
  onAddWidget: () => void;
  onEditWidget: (w: WidgetT) => void;
}

export default function OverviewTab({ service, editor, onReload, onAddWidget, onEditWidget }: Props) {
  const [uptime, setUptime] = useState<Uptime | null>(null);
  const [checking, setChecking] = useState(false);
  const [maint, setMaint] = useState(false);
  const toast = useToast();

  usePoll(
    () => {
      api
        .get<Uptime>(`/services/${service.id}/uptime`)
        .then(setUptime)
        .catch(() => {});
    },
    60000,
    [service.id],
  );

  const checkAll = async () => {
    setChecking(true);
    try {
      const res = await api.post<{ status: string }[]>(`/services/${service.id}/check`);
      toast(res.length ? `Checked ${res.length} monitor${res.length === 1 ? "" : "s"}` : "No monitors to check");
      onReload();
      api
        .get<Uptime>(`/services/${service.id}/uptime`)
        .then(setUptime)
        .catch(() => {});
    } catch (e) {
      toast.error(e);
    } finally {
      setChecking(false);
    }
  };

  const enabledMonitors = service.monitors.length;
  return (
    <div className="grid-2">
      <div>
        <div className="glass panel">
          <div className="panel-head">
            <h3>Status</h3>
            <div className="grow" />
            {service.status && (
              <span className="row subtle">
                <Dot status={service.status} /> {service.status}
              </span>
            )}
          </div>
          {service.degraded_by.length > 0 && <div className="banner warn mb-12">{degradedText(service)}</div>}
          {enabledMonitors ? (
            <UptimeTiles uptime={uptime?.service ?? null} />
          ) : (
            <div className="subtle">
              No monitors yet
              {editor ? (
                <>
                  . <Link to={servicePath(service.slug, "monitors")}>Add one</Link> to track status and uptime.
                </>
              ) : (
                "."
              )}
            </div>
          )}
        </div>

        <div className="glass panel">
          <div className="panel-head">
            <h3>Quick actions</h3>
          </div>
          <div className="actions-row">
            {service.url && (
              <a className="btn primary" href={service.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink /> Open {service.links[0]?.label ?? "app"}
              </a>
            )}
            {editor && enabledMonitors > 0 && (
              <button disabled={checking} onClick={checkAll}>
                <RefreshCw /> {checking ? "Checking…" : "Check all monitors"}
              </button>
            )}
            {editor && (
              <button onClick={() => setMaint(true)}>
                <Wrench /> {service.maintenance ? "Maintenance…" : "Start maintenance"}
              </button>
            )}
          </div>
          {editor && service.proxmox && (
            <div className="mt-10">
              <GuestQuickActions link={service.proxmox} name={service.name} />
            </div>
          )}
        </div>

        <div className="glass panel">
          <div className="panel-head">
            <h3>Widgets</h3>
            <div className="grow" />
            {editor && (
              <button onClick={onAddWidget}>
                <Plus /> Add widget
              </button>
            )}
          </div>
          {service.widgets.length === 0 && (
            <div className="subtle">
              No widgets. Add an integration (Sonarr, Jellyfin, Pi-hole…) or a custom API widget to show live stats here and on the card.
            </div>
          )}
          <div className="stack">
            {service.widgets.map((w) => (
              <div key={w.id}>
                <div className="row mb-6">
                  <span className="faint fs-sm strong grow">{w.title || w.type}</span>
                  {editor && (
                    <button className="ghost icon" onClick={() => onEditWidget(w)} aria-label="Edit widget">
                      <Pencil />
                    </button>
                  )}
                </div>
                <WidgetView widget={w} service={service} />
              </div>
            ))}
          </div>
        </div>

        {service.notes && (
          <div className="glass panel">
            <h3 className="mb-8">Notes</h3>
            <Markdown>{service.notes}</Markdown>
          </div>
        )}
      </div>

      <div>
        {service.links.length > 0 && (
          <div className="glass panel">
            <div className="panel-head">
              <h3>Links</h3>
            </div>
            <div className="link-list">
              {service.links.map((l, i) => (
                <a key={i} href={l.url} target="_blank" rel="noopener noreferrer">
                  <Link2 /> {l.label}
                  <span className="faint">{l.url.replace(/^https?:\/\//, "")}</span>
                </a>
              ))}
            </div>
          </div>
        )}
        {editor && <PinnedCredentials service={service} onFlash={toast.success} onError={toast.error} />}
        <div className="glass panel">
          <h3 className="mb-12">Details</h3>
          <dl className="kv">
            {(service.host || service.ip) && (
              <>
                <dt>Host</dt>
                <dd>
                  <code>{[service.host, service.ip].filter(Boolean).join(" · ")}</code>
                </dd>
              </>
            )}
            {service.owner && (
              <>
                <dt>Owner</dt>
                <dd>{service.owner.name}</dd>
              </>
            )}
            {service.version && (
              <>
                <dt>Version</dt>
                <dd>{service.version}</dd>
              </>
            )}
            {service.last_updated_on && (
              <>
                <dt>Last updated</dt>
                <dd>{new Date(`${service.last_updated_on}T00:00`).toLocaleDateString()}</dd>
              </>
            )}
            {service.dependencies.length > 0 && (
              <>
                <dt>Depends on</dt>
                <dd>
                  {service.dependencies.map((d, i) => (
                    <span key={d.id}>
                      {i > 0 && ", "}
                      {d.slug ? <Link to={servicePath(d.slug)}>{d.name}</Link> : d.name}
                    </span>
                  ))}
                </dd>
              </>
            )}
            {service.proxmox && (
              <>
                <dt>Guest</dt>
                <dd>
                  <Link to={servicePath(service.slug, "infrastructure")}>
                    {service.proxmox.kind} {service.proxmox.vmid} on {service.proxmox.node}
                  </Link>
                </dd>
              </>
            )}
            <dt>Changed</dt>
            <dd>
              <TimeAgo iso={service.updated_at} />
            </dd>
          </dl>
          {service.update_notes && (
            <>
              <div className="section-title spaced">How to update</div>
              <Markdown>{service.update_notes}</Markdown>
            </>
          )}
        </div>
      </div>

      {maint && (
        <MaintenanceDialog
          service={service}
          onClose={() => setMaint(false)}
          onSaved={() => {
            setMaint(false);
            onReload();
          }}
        />
      )}
    </div>
  );
}
