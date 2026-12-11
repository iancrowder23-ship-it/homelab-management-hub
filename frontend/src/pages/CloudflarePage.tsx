import NotFound from "./NotFound";
import { useMemo, useState, type ReactNode } from "react";
import { Link, Navigate, Route, Routes } from "react-router-dom";
import { AlertTriangle, Cable, Cloud, CloudOff, Eraser, Gauge, Globe, LayoutDashboard, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  api,
  canEdit,
  servicePath,
  type CfDns,
  type CfOverview,
  type CfRange,
  type CfCertificate,
  type CfSecurity,
  type CfTraffic,
  type CfTunnel,
  type CfZone,
  type CfZoneSummary,
} from "../lib/api";
import { useAuth } from "../auth";
import { useApi } from "../lib/hooks";
import { formatBytes, formatValue } from "../lib/format";
import { usePageTitle } from "../lib/title";
import { useCloudflare } from "../lib/cloudflare";
import { Dot, ServiceIcon, errMsg } from "../components/common";
import { BarList, Sparkline, TrafficChart } from "../components/TrafficChart";
import { Dialog, EmptyState, ErrorState, PageSkeleton, Tabs, TimeAgo, useToast } from "../ui";

/** Cloudflare: zones at a glance, traffic, DNS (checked against the hub's services), tunnels,
 *  edge certificates and security events. Data comes through the hub's Cloudflare connection. */
export default function CloudflarePage() {
  const { connected } = useCloudflare();
  const { user } = useAuth();
  return (
    <div>
      <div className="page-head">
        <h1>Cloudflare</h1>
      </div>
      {!connected ? (
        <div className="glass panel">
          <EmptyState
            icon={<Cloud />}
            title="Cloudflare isn't connected"
            action={
              user?.role === "admin" ? (
                <Link className="btn primary" to="/settings/integrations">
                  Connect Cloudflare
                </Link>
              ) : undefined
            }
          >
            An admin can connect it in Settings → Integrations with a read-only API token.
          </EmptyState>
        </div>
      ) : (
        <>
          <Tabs
            label="Cloudflare views"
            items={[
              { id: "overview", to: "overview", icon: <LayoutDashboard size={14} />, label: "Overview" },
              { id: "traffic", to: "traffic", icon: <Gauge size={14} />, label: "Traffic" },
              { id: "dns", to: "dns", icon: <Globe size={14} />, label: "DNS" },
              { id: "tunnels", to: "tunnels", icon: <Cable size={14} />, label: "Tunnels" },
              { id: "certificates", to: "certificates", icon: <ShieldCheck size={14} />, label: "Certificates" },
              { id: "security", to: "security", icon: <ShieldAlert size={14} />, label: "Security" },
            ]}
          />
          <Routes>
            <Route index element={<Navigate to="overview" replace />} />
            <Route path="overview" element={<OverviewView />} />
            <Route path="traffic" element={<TrafficView />} />
            <Route path="dns" element={<DnsView />} />
            <Route path="tunnels" element={<TunnelsView />} />
            <Route path="certificates" element={<CertificatesView />} />
            <Route path="security" element={<SecurityView />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </>
      )}
    </div>
  );
}

const TUNNEL_DOT: Record<string, string> = { healthy: "up", degraded: "warn", down: "down", inactive: "down" };
const SSL_MODES: Record<string, string> = { off: "Off", flexible: "Flexible", full: "Full", strict: "Full (strict)" };

function daysTone(days: number | null | undefined): string {
  if (days == null) return "";
  return days < 0 ? "bad" : days <= 14 ? "warn" : "good";
}

function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) {
  return (
    <div className={`stat ${tone ?? ""}`}>
      <div className="v">{value}</div>
      <div className="l">{label}</div>
    </div>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <div className="cf-problem">
      <AlertTriangle size={13} /> {children}
    </div>
  );
}

// --- overview -------------------------------------------------------------------------------

function OverviewView() {
  const { user } = useAuth();
  const { data, error, reload } = useApi<CfOverview>("/cloudflare/overview", { poll: 120000 });
  const [purge, setPurge] = useState<CfZone | null>(null);
  usePageTitle("Overview", "Cloudflare");
  if (!data && error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <PageSkeleton />;
  const t = data.tunnels;
  const down = (t.by_status.down ?? 0) + (t.by_status.inactive ?? 0);
  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>
            <Cable size={16} /> Tunnels
          </h3>
          <div className="grow" />
          <Link to="../tunnels">Details</Link>
        </div>
        {t.error ? (
          <Problem>{t.error}</Problem>
        ) : (
          <div className="stats cf-stats">
            <Stat label="Tunnels" value={t.count} />
            <Stat label="Healthy" value={t.by_status.healthy ?? 0} tone="good" />
            <Stat label="Degraded" value={t.by_status.degraded ?? 0} tone={t.by_status.degraded ? "warn" : undefined} />
            <Stat label="Down" value={down} tone={down ? "bad" : undefined} />
          </div>
        )}
      </div>
      {data.zones.length === 0 && (
        <div className="glass panel">
          <EmptyState icon={<Globe />}>The token can't see any zones. Check its Zone Resources in Cloudflare.</EmptyState>
        </div>
      )}
      <div className="cf-zones">
        {data.zones.map((z) => (
          <ZoneCard key={z.id} z={z} onPurge={canEdit(user) ? () => setPurge(z) : undefined} />
        ))}
      </div>
      {purge && <PurgeDialog zone={purge} onClose={() => setPurge(null)} />}
    </div>
  );
}

function ZoneCard({ z, onPurge }: { z: CfZoneSummary; onPurge?: () => void }) {
  const tr = z.traffic;
  const soon = z.certificates?.soonest;
  const ssl = z.settings?.ssl;
  return (
    <div className="glass panel cf-zone">
      <div className="panel-head">
        <h3 className="truncate">{z.name}</h3>
        <div className="grow" />
        {z.paused ? (
          <span className="pill warn">paused</span>
        ) : (
          <span className={`pill ${z.status === "active" ? "good" : "warn"}`}>{z.status}</span>
        )}
        {z.under_attack && (
          <span className="pill bad">
            <ShieldAlert size={12} /> Under Attack mode
          </span>
        )}
      </div>
      <div className="faint fs-sm">
        {z.plan}
        {z.account_name && ` · ${z.account_name}`}
      </div>
      {tr ? (
        <>
          <div className="stats cf-stats mt-12">
            <Stat label="Requests" value={formatValue(tr.requests, "number")} />
            <Stat label="Cached" value={tr.cached_pct == null ? "–" : `${tr.cached_pct}%`} />
            <Stat label="Data" value={formatBytes(tr.bytes)} />
            <Stat label="Threats" value={formatValue(tr.threats, "number")} tone={tr.threats ? "warn" : undefined} />
          </div>
          <Sparkline values={z.series.map((p) => p.requests)} />
        </>
      ) : (
        z.errors.traffic && <Problem>Traffic: {z.errors.traffic}</Problem>
      )}
      <dl className="cf-facts">
        <dt>SSL/TLS mode</dt>
        <dd>
          {ssl ? <span className={ssl === "off" || ssl === "flexible" ? "warn-text" : undefined}>{SSL_MODES[ssl] ?? ssl}</span> : "–"}
        </dd>
        <dt>Always Use HTTPS</dt>
        <dd>{z.settings?.always_use_https ?? "–"}</dd>
        <dt>Minimum TLS</dt>
        <dd>{z.settings?.min_tls_version ?? "–"}</dd>
        {z.settings?.development_mode === "on" && (
          <>
            <dt>Development mode</dt>
            <dd className="warn-text">on (cache bypassed)</dd>
          </>
        )}
        <dt>Edge certificate</dt>
        <dd>
          {soon ? (
            <span className={`days-left ${daysTone(soon.days_left)}`}>
              {soon.days_left != null && soon.days_left < 0 ? "expired" : `${soon.days_left} d left`}
            </span>
          ) : z.certificates ? (
            "none active"
          ) : (
            "–"
          )}
        </dd>
      </dl>
      {Object.entries(z.errors)
        .filter(([k]) => k !== "traffic")
        .map(([k, v]) => (
          <Problem key={k}>
            {k}: {v}
          </Problem>
        ))}
      {onPurge && (
        <div className="row mt-12">
          <div className="grow" />
          <button onClick={onPurge}>
            <Eraser /> Purge cache
          </button>
        </div>
      )}
    </div>
  );
}

function PurgeDialog({ zone, onClose }: { zone: CfZone; onClose: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<"everything" | "files">("everything");
  const [files, setFiles] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = files
    .split(/\s+/)
    .map((f) => f.trim())
    .filter(Boolean);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/cloudflare/zones/${zone.id}/purge`, { files: mode === "files" ? list : [] });
      toast.success(
        mode === "files" ? `Purged ${list.length} URL${list.length === 1 ? "" : "s"} from ${zone.name}` : `Purged ${zone.name}'s cache`,
      );
      onClose();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Purge ${zone.name}'s cache`} onClose={onClose}>
      <div className="stack">
        <div className="segmented">
          <button type="button" className={mode === "everything" ? "on" : ""} onClick={() => setMode("everything")}>
            Everything
          </button>
          <button type="button" className={mode === "files" ? "on" : ""} onClick={() => setMode("files")}>
            Specific URLs
          </button>
        </div>
        {mode === "everything" ? (
          <p className="subtle m-0">
            Cloudflare drops every cached file for this zone. The next visitors are served from your origin until the cache fills again.
          </p>
        ) : (
          <label className="field">
            URLs, one per line (up to 30)
            <textarea rows={5} value={files} onChange={(e) => setFiles(e.target.value)} placeholder={`https://${zone.name}/app.js`} />
          </label>
        )}
        <p className="field-help m-0">Needs the token's optional Cache Purge permission. Recorded in the audit log.</p>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="danger" disabled={busy || (mode === "files" && !list.length)} onClick={go}>
            {busy ? "Purging…" : "Purge"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// --- zone + range pickers ----------------------------------------------------------------------

function useZonePick() {
  const { data, error, reload } = useApi<CfOverview>("/cloudflare/overview");
  const [zoneId, setZoneId] = useState<string | null>(null);
  const zones = data?.zones ?? [];
  const zone = zones.find((z) => z.id === zoneId) ?? zones[0] ?? null;
  return { zones, zone, setZoneId, error, reload, loaded: !!data };
}

function Pickers({
  zones,
  zone,
  setZoneId,
  range,
  setRange,
}: {
  zones: CfZone[];
  zone: CfZone | null;
  setZoneId: (id: string) => void;
  range: CfRange;
  setRange: (r: CfRange) => void;
}) {
  return (
    <div className="toolbar">
      {zones.length > 1 && (
        <select aria-label="Zone" value={zone?.id ?? ""} onChange={(e) => setZoneId(e.target.value)}>
          {zones.map((z) => (
            <option key={z.id} value={z.id}>
              {z.name}
            </option>
          ))}
        </select>
      )}
      <div className="segmented" role="group" aria-label="Time range">
        {(["24h", "7d", "30d"] as CfRange[]).map((r) => (
          <button key={r} type="button" className={range === r ? "on" : ""} aria-pressed={range === r} onClick={() => setRange(r)}>
            {r === "24h" ? "24 hours" : r === "7d" ? "7 days" : "30 days"}
          </button>
        ))}
      </div>
    </div>
  );
}

// --- traffic --------------------------------------------------------------------------------

function TrafficView() {
  const pick = useZonePick();
  const [range, setRange] = useState<CfRange>("24h");
  const { data, error, reload } = useApi<CfTraffic>(pick.zone ? `/cloudflare/zones/${pick.zone.id}/analytics?range=${range}` : null, {
    poll: 120000,
  });
  usePageTitle("Traffic", "Cloudflare");
  if (!pick.loaded && pick.error) return <ErrorState error={pick.error} onRetry={pick.reload} />;
  if (!pick.loaded) return <PageSkeleton />;
  if (!pick.zone) return <EmptyState icon={<Globe />}>No zones.</EmptyState>;
  const tt = data?.totals;
  const statusRows = data
    ? (["2xx", "3xx", "4xx", "5xx"] as const).map((k) => ({
        label: k,
        value: data.statuses[k],
        tone: k === "5xx" ? "bad" : k === "4xx" ? "warn" : undefined,
      }))
    : [];
  return (
    <>
      <Pickers {...pick} range={range} setRange={setRange} />
      {!data && error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data || !tt ? (
        <PageSkeleton />
      ) : (
        <div className="stack">
          <div className="glass panel">
            <div className="stats cf-stats">
              <Stat label="Requests" value={formatValue(tt.requests, "number")} />
              <Stat label="Cached" value={tt.cached_pct == null ? "–" : `${tt.cached_pct}%`} />
              <Stat label="Bandwidth" value={formatBytes(tt.bytes)} />
              <Stat label="Bandwidth saved" value={formatBytes(tt.cached_bytes)} />
              <Stat label="Page views" value={formatValue(tt.page_views, "number")} />
              <Stat label="Threats" value={formatValue(tt.threats, "number")} tone={tt.threats ? "warn" : undefined} />
            </div>
            <div className="section-title spaced">Requests</div>
            <TrafficChart series={data.series} hourly={data.range === "24h"} />
          </div>
          <div className="grid-2 even cf-pair">
            <div className="glass panel">
              <div className="section-title mt-0">Top countries</div>
              {data.countries.length ? (
                <BarList rows={data.countries.map((c) => ({ label: c.country, value: c.requests }))} />
              ) : (
                <div className="subtle">No data.</div>
              )}
            </div>
            <div className="glass panel">
              <div className="section-title mt-0">Responses</div>
              <BarList rows={statusRows} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// --- DNS ------------------------------------------------------------------------------------

function DnsView() {
  const { data, error, reload } = useApi<CfDns>("/cloudflare/dns", { poll: 120000 });
  const [q, setQ] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  usePageTitle("DNS", "Cloudflare");
  const rows = useMemo(
    () =>
      (data?.records ?? [])
        .filter((r) => !onlyIssues || r.notes.some((n) => n.tone !== "info"))
        .filter((r) => !q || `${r.name} ${r.content} ${r.services.map((s) => s.name).join(" ")}`.toLowerCase().includes(q.toLowerCase())),
    [data, q, onlyIssues],
  );
  if (!data && error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <PageSkeleton />;
  const s = data.summary;
  return (
    <div className="stack">
      <div className="toolbar">
        <input type="search" placeholder="Filter by name, address or service…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className={`toggle-btn ${onlyIssues ? "on" : ""}`} aria-pressed={onlyIssues} onClick={() => setOnlyIssues(!onlyIssues)}>
          <AlertTriangle /> Problems only
        </button>
        <span className="subtle fs-md">
          {s.records} records · {s.linked} linked to services
          {s.problems > 0 && <span className="error-text"> · {s.problems} to check</span>}
        </span>
      </div>
      {Object.entries(data.errors).map(([zone, err]) => (
        <Problem key={zone}>
          {zone}: {err}
        </Problem>
      ))}
      {data.missing.length > 0 && (
        <div className="glass panel">
          <div className="section-title mt-0 cf-missing-title">Services without a DNS record</div>
          <p className="subtle mt-0">
            These services use a host name inside one of your Cloudflare zones, but the zone has no record for it.
          </p>
          <div className="row wrap gap-4">
            {data.missing.map((m) => (
              <Link key={`${m.service.id}-${m.host}`} to={servicePath(m.service.slug)} className="pill">
                {m.service.name} · <span className="mono">{m.host}</span>
              </Link>
            ))}
          </div>
        </div>
      )}
      <div className="glass panel scroll-x">
        {rows.length === 0 ? (
          <EmptyState icon={<Globe />}>{data.records.length ? "Nothing matches." : "No A, AAAA or CNAME records."}</EmptyState>
        ) : (
          <table className="list">
            <thead>
              <tr>
                <th>Type</th>
                <th>Name</th>
                <th>Content</th>
                <th>Proxy</th>
                <th>Service</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.zone_id}-${r.id}`}>
                  <td>
                    <span className="pill">{r.type}</span>
                  </td>
                  <td className="mono">{r.name}</td>
                  <td className="mono truncate cf-content" title={r.content}>
                    {r.tunnel ? (
                      <span className="row gap-4">
                        <Dot status={TUNNEL_DOT[r.tunnel.status]} title={`Tunnel ${r.tunnel.status}`} /> tunnel {r.tunnel.name}
                      </span>
                    ) : (
                      r.content
                    )}
                  </td>
                  <td>
                    {r.proxied ? (
                      <span className="cf-proxied" title="Proxied through Cloudflare">
                        <Cloud size={15} /> Proxied
                      </span>
                    ) : (
                      <span className="faint" title="DNS only">
                        <CloudOff size={15} /> DNS only
                      </span>
                    )}
                  </td>
                  <td>
                    <div className="row wrap gap-4">
                      {r.services.map((sv) => (
                        <Link key={sv.id} to={servicePath(sv.slug)} className="row gap-4 color-inherit">
                          <ServiceIcon icon={sv.icon} name={sv.name} /> {sv.name}
                        </Link>
                      ))}
                      {!r.services.length && <span className="faint">—</span>}
                    </div>
                  </td>
                  <td className="fs-sm">
                    {r.notes.map((n, i) => (
                      <div key={i} className={`cf-note ${n.tone}`}>
                        {n.text}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// --- tunnels ----------------------------------------------------------------------------------

function TunnelsView() {
  const { user } = useAuth();
  const toast = useToast();
  const { data, error, reload } = useApi<CfTunnel[]>("/cloudflare/tunnels", { poll: 60000 });
  usePageTitle("Tunnels", "Cloudflare");
  if (!data && error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <PageSkeleton />;
  if (!data.length)
    return (
      <div className="glass panel">
        <EmptyState icon={<Cable />}>No Cloudflare Tunnels in this account.</EmptyState>
      </div>
    );
  const addMonitor = async (t: CfTunnel) => {
    try {
      await api.post("/monitors", { name: `Tunnel ${t.name}`, type: "cf_tunnel", target: t.name, interval_seconds: 120 });
      toast.success(`Monitoring ${t.name}: it alerts when the tunnel goes down`);
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <div className="cf-zones">
      {data.map((t) => (
        <div key={t.id} className="glass panel">
          <div className="panel-head">
            <Dot status={TUNNEL_DOT[t.status] ?? "down"} title={t.status} />
            <h3 className="truncate">{t.name}</h3>
            <div className="grow" />
            <span className={`pill ${t.status === "healthy" ? "good" : t.status === "degraded" ? "warn" : "bad"}`}>{t.status}</span>
          </div>
          <div className="faint fs-sm">
            {t.remote_config ? "Managed in the Cloudflare dashboard" : "Managed with a local config file"}
            {t.status === "healthy" || t.status === "degraded" ? (
              t.active_at && (
                <>
                  {" "}
                  · up since <TimeAgo iso={t.active_at} />
                </>
              )
            ) : t.inactive_at ? (
              <>
                {" "}
                · down since <TimeAgo iso={t.inactive_at} />
              </>
            ) : null}
          </div>
          <div className="section-title spaced">
            {t.connections.length} connection{t.connections.length === 1 ? "" : "s"} from {t.connectors} connector
            {t.connectors === 1 ? "" : "s"}
          </div>
          {t.connections.length ? (
            <div className="row wrap gap-4">
              {t.connections.map((c, i) => (
                <span
                  key={i}
                  className={`pill ${c.pending_reconnect ? "warn" : ""}`}
                  title={`${c.origin_ip ?? ""} · cloudflared ${c.version ?? "?"}`}
                >
                  {c.colo?.toUpperCase() ?? "?"}
                  {c.pending_reconnect && " (reconnecting)"}
                </span>
              ))}
            </div>
          ) : (
            <div className="subtle">No connector is running.</div>
          )}
          {t.connections[0]?.version && (
            <div className="faint fs-sm mt-6">
              cloudflared {t.connections[0].version} on {t.connections[0].origin_ip}
            </div>
          )}
          {t.routes.length > 0 && (
            <>
              <div className="section-title spaced">Public hostnames</div>
              <ul className="cf-routes">
                {t.routes.map((r) => (
                  <li key={`${r.hostname}${r.path ?? ""}`}>
                    <span className="mono">
                      {r.hostname}
                      {r.path ?? ""}
                    </span>{" "}
                    <span className="faint">→ {r.service}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {canEdit(user) && (
            <div className="row mt-12">
              <div className="grow" />
              <button className="ghost" onClick={() => addMonitor(t)}>
                Add a monitor
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// --- certificates ------------------------------------------------------------------------------

function CertificatesView() {
  const pick = useZonePick();
  usePageTitle("Certificates", "Cloudflare");
  if (!pick.loaded && pick.error) return <ErrorState error={pick.error} onRetry={pick.reload} />;
  if (!pick.loaded) return <PageSkeleton />;
  return (
    <div className="stack">
      {pick.zones.map((z) => (
        <ZoneCertificates key={z.id} zone={z} />
      ))}
    </div>
  );
}

function ZoneCertificates({ zone }: { zone: CfZoneSummary }) {
  const { data, error, reload } = useApi<CfCertificate[]>(`/cloudflare/zones/${zone.id}/certificates`);
  const ssl = zone.settings?.ssl;
  return (
    <div className="glass panel scroll-x">
      <div className="panel-head">
        <h3>{zone.name}</h3>
        <div className="grow" />
        {ssl && (
          <span className={`pill ${ssl === "strict" ? "good" : ssl === "full" ? "" : "warn"}`}>SSL/TLS: {SSL_MODES[ssl] ?? ssl}</span>
        )}
      </div>
      {!data && error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data ? (
        <PageSkeleton />
      ) : !data.length ? (
        <div className="subtle">No edge certificates.</div>
      ) : (
        <table className="list">
          <thead>
            <tr>
              <th>Hosts</th>
              <th>Type</th>
              <th>Status</th>
              <th>Issuer</th>
              <th>Expires</th>
              <th>Days left</th>
            </tr>
          </thead>
          <tbody>
            {data.map((c) => (
              <tr key={c.id}>
                <td className="mono">{c.hosts.join(", ")}</td>
                <td>{c.type}</td>
                <td>
                  <span className={`pill ${c.status === "active" ? "good" : "warn"}`}>{c.status}</span>
                </td>
                <td>{c.issuer ?? c.authority ?? "–"}</td>
                <td>{c.expires_on ? new Date(c.expires_on).toLocaleDateString() : "–"}</td>
                <td>
                  <span className={`days-left ${daysTone(c.days_left)}`}>{c.days_left == null ? "—" : `${c.days_left} d`}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {ssl === "flexible" && (
        <Problem>Flexible SSL sends traffic from Cloudflare to your origin unencrypted. Full (strict) is safer.</Problem>
      )}
    </div>
  );
}

// --- security --------------------------------------------------------------------------------

const ACTION_TONE: Record<string, string> = { block: "bad", managed_challenge: "warn", challenge: "warn", jschallenge: "warn" };

function SecurityView() {
  const pick = useZonePick();
  const [range, setRange] = useState<CfRange>("24h");
  const { data, error, reload } = useApi<CfSecurity>(pick.zone ? `/cloudflare/zones/${pick.zone.id}/security?range=${range}` : null, {
    poll: 120000,
  });
  usePageTitle("Security", "Cloudflare");
  if (!pick.loaded && pick.error) return <ErrorState error={pick.error} onRetry={pick.reload} />;
  if (!pick.loaded) return <PageSkeleton />;
  if (!pick.zone) return <EmptyState icon={<Globe />}>No zones.</EmptyState>;
  return (
    <>
      <Pickers {...pick} range={range} setRange={setRange} />
      {!data && error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data ? (
        <PageSkeleton />
      ) : (
        <div className="stack">
          <div className="grid-2 even cf-pair">
            <div className="glass panel">
              <div className="section-title mt-0">By action</div>
              {data.total ? (
                <BarList
                  rows={Object.entries(data.by_action).map(([k, v]) => ({ label: k.replace(/_/g, " "), value: v, tone: ACTION_TONE[k] }))}
                />
              ) : (
                <div className="subtle">No security events in this range.</div>
              )}
            </div>
            <div className="glass panel">
              <div className="section-title mt-0">By source</div>
              {data.total ? (
                <BarList rows={Object.entries(data.by_source).map(([k, v]) => ({ label: k, value: v }))} />
              ) : (
                <div className="subtle">Nothing blocked or challenged.</div>
              )}
            </div>
          </div>
          {data.events.length > 0 && (
            <div className="glass panel scroll-x">
              <div className="section-title mt-0">Latest events</div>
              <table className="list">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Action</th>
                    <th>Source</th>
                    <th>Client</th>
                    <th>Request</th>
                  </tr>
                </thead>
                <tbody>
                  {data.events.map((e, i) => (
                    <tr key={i}>
                      <td className="subtle fs-sm">
                        <TimeAgo iso={e.at} />
                      </td>
                      <td>
                        <span className={`pill ${ACTION_TONE[e.action] ?? ""}`}>{e.action.replace(/_/g, " ")}</span>
                      </td>
                      <td className="fs-sm">{e.source}</td>
                      <td className="mono fs-sm">
                        {e.ip} <span className="faint">{e.country}</span>
                      </td>
                      <td className="mono fs-sm truncate cf-content" title={e.user_agent ?? undefined}>
                        {e.method} {e.host}
                        {e.path}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </>
  );
}
