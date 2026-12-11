// Network → Reverse proxy (Nginx Proxy Manager cross-check) and Network → Discover (guests
// without a service page, and a port scan of one address).
import { useState } from "react";
import { Link } from "react-router-dom";
import { Radar, Shuffle } from "lucide-react";
import { api, canEdit, guestPath, servicePath } from "../lib/api";
import { useAuth } from "../auth";
import { Dot, ServiceIcon, errMsg } from "./common";
import { useApi } from "../lib/hooks";
import { EmptyState, ErrorState, Skeleton } from "../ui";

interface ServiceRef {
  id: number;
  name: string;
  slug: string;
  icon: string | null;
}

interface ProxyHost {
  id: number;
  widget_id: number;
  domains: string[];
  enabled: boolean;
  forward: string;
  ssl: boolean;
  ssl_forced: boolean;
  certificate: string | null;
  cert_expires: string | null;
  cert_days_left: number | null;
  services: ServiceRef[];
}

interface ProxyResponse {
  sources: { widget_id: number; title: string; service: string | null; error: string | null; count: number }[];
  hosts: ProxyHost[];
  services_without_proxy: ServiceRef[];
}

export function ProxyView() {
  const { data, error, reload } = useApi<ProxyResponse>("/network/proxy-hosts");
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton lines={5} />;
  if (data.sources.length === 0)
    return (
      <div className="glass panel">
        <EmptyState icon={<Shuffle />}>
          Add a Nginx Proxy Manager widget (with its login) to a service, and this page lists every proxy host, which service it points at,
          and certificates that are about to expire.
        </EmptyState>
      </div>
    );
  const orphans = data.hosts.filter((h) => h.services.length === 0);
  return (
    <div className="stack">
      {data.sources
        .filter((s) => s.error)
        .map((s) => (
          <div key={s.widget_id} className="glass panel error-text">
            {s.title}: {s.error}
          </div>
        ))}
      <div className="glass panel scroll-x">
        <div className="panel-head">
          <h3>Proxy hosts</h3>
          <span className="pill">{data.hosts.length}</span>
        </div>
        <table className="list">
          <thead>
            <tr>
              <th className="w-20" />
              <th>Domain</th>
              <th>Forwards to</th>
              <th>Service</th>
              <th>Certificate</th>
            </tr>
          </thead>
          <tbody>
            {data.hosts.map((h) => {
              const soon = h.cert_days_left != null && h.cert_days_left < 14;
              return (
                <tr key={`${h.widget_id}-${h.id}`} className={h.enabled ? undefined : "dimmed"}>
                  <td>
                    <Dot status={!h.enabled ? undefined : soon ? "warn" : h.services.length ? "up" : "unknown"} />
                  </td>
                  <td>
                    {h.domains.map((d) => (
                      <div key={d}>
                        <a href={`${h.ssl ? "https" : "http"}://${d}`} target="_blank" rel="noreferrer">
                          {d}
                        </a>
                      </div>
                    ))}
                  </td>
                  <td className="subtle mono fs-md">{h.forward}</td>
                  <td>
                    {h.services.length ? (
                      h.services.map((s) => (
                        <Link key={s.id} to={servicePath(s.slug)} className="row gap-6">
                          <ServiceIcon icon={s.icon} name={s.name} /> {s.name}
                        </Link>
                      ))
                    ) : (
                      <span className="faint">No matching service</span>
                    )}
                  </td>
                  <td className={soon ? "error-text" : "subtle"}>
                    {!h.ssl
                      ? "None"
                      : h.cert_days_left != null
                        ? `${h.certificate ?? "Certificate"} · ${h.cert_days_left} days left`
                        : (h.certificate ?? "Yes")}
                    {h.ssl && !h.ssl_forced && <div className="faint fs-sm">HTTPS not forced</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(orphans.length > 0 || data.services_without_proxy.length > 0) && (
        <div className="glass panel">
          <h3 className="mb-8">Worth a look</h3>
          {orphans.length > 0 && (
            <div className="subtle fs-md mb-8">
              {orphans.length} proxy host{orphans.length === 1 ? " doesn't" : "s don't"} match any service by domain or address:{" "}
              {orphans.map((h) => h.domains[0]).join(", ")}.
            </div>
          )}
          {data.services_without_proxy.length > 0 && (
            <div className="subtle fs-md">
              Services with no proxy host:{" "}
              {data.services_without_proxy.map((s, i) => (
                <span key={s.id}>
                  {i > 0 && ", "}
                  <Link to={servicePath(s.slug)}>{s.name}</Link>
                </span>
              ))}
              .
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface FoundGuest {
  connection_id: number;
  connection: string;
  node: string;
  kind: "lxc" | "qemu";
  vmid: number;
  name: string;
  status: string;
  tags: string[];
  ips: string[];
  address_error?: string | null;
}

interface ScanResult {
  ip: string;
  open: { port: number; label: string; widget: string | null }[];
  suggestion: { port: number; label: string; widget: string | null } | null;
}

function ScanResultView({ r }: { r: ScanResult }) {
  if (!r.open.length) return <div className="faint fs-md">Nothing answered on the usual ports.</div>;
  return (
    <div className="stack gap-6 fs-md">
      <div className="row wrap gap-6">
        {r.open.map((p) => (
          <span key={p.port} className="pill" title={p.widget ? `Has a ${p.widget} widget` : undefined}>
            {p.port} {p.label}
          </span>
        ))}
      </div>
      {r.suggestion && (
        <div className="subtle">
          Probably {r.suggestion.label} at{" "}
          <a href={`http://${r.ip}:${r.suggestion.port}`} target="_blank" rel="noreferrer">
            http://{r.ip}:{r.suggestion.port}
          </a>
          .
        </div>
      )}
    </div>
  );
}

export function DiscoverView() {
  const { user } = useAuth();
  const { data, error, reload } = useApi<{ guests: FoundGuest[]; errors: string[] }>(canEdit(user) ? "/network/discover" : null);
  const [ip, setIp] = useState("");
  const [scans, setScans] = useState<Record<string, ScanResult | string | "busy">>({});
  const scan = async (addr: string) => {
    setScans((s) => ({ ...s, [addr]: "busy" }));
    try {
      const r = await api.post<ScanResult>("/network/scan", { ip: addr });
      setScans((s) => ({ ...s, [addr]: r }));
    } catch (e) {
      setScans((s) => ({ ...s, [addr]: errMsg(e) }));
    }
  };
  const show = (addr: string) => {
    const r = scans[addr];
    if (r === undefined) return null;
    if (r === "busy") return <Skeleton lines={1} />;
    if (typeof r === "string") return <div className="error-text fs-md">{r}</div>;
    return <ScanResultView r={r} />;
  };
  if (!canEdit(user)) return <div className="glass panel subtle">Discovery is for editors and admins.</div>;
  return (
    <div className="stack">
      <div className="glass panel">
        <h3 className="mb-8">Scan an address</h3>
        <div className="subtle fs-ui mb-10">
          Tries about 40 well-known ports (web UIs, databases, media servers…) on one address on your network and guesses what runs there.
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (ip.trim()) scan(ip.trim());
          }}
        >
          <input className="grow" value={ip} placeholder="10.0.0.42" onChange={(e) => setIp(e.target.value)} aria-label="IP address" />
          <button className="primary" type="submit" disabled={!ip.trim()}>
            <Radar /> Scan
          </button>
        </form>
        {ip.trim() && scans[ip.trim()] !== undefined && <div className="mt-12">{show(ip.trim())}</div>}
      </div>
      <div className="glass panel scroll-x">
        <div className="panel-head">
          <h3>Guests without a service page</h3>
          {data && <span className="pill">{data.guests.length}</span>}
        </div>
        {error && <ErrorState inline error={error} onRetry={reload} />}
        {!data && !error && <Skeleton lines={4} />}
        {data?.errors.map((e) => (
          <div key={e} className="error-text fs-md">
            {e}
          </div>
        ))}
        {data && data.guests.length === 0 && <EmptyState icon={<Radar />}>Every Proxmox guest has a service page.</EmptyState>}
        {data && data.guests.length > 0 && (
          <table className="list">
            <tbody>
              {data.guests.map((g) => (
                <tr key={`${g.connection_id}-${g.vmid}`}>
                  <td className="w-20">
                    <Dot status={g.status === "running" ? "up" : "unknown"} />
                  </td>
                  <td>
                    <Link className="strong" to={guestPath({ connection_id: g.connection_id, node: g.node, kind: g.kind, vmid: g.vmid })}>
                      {g.name}
                    </Link>
                    <div className="faint fs-sm">
                      {g.kind === "lxc" ? "Container" : "VM"} {g.vmid} · {g.node}
                      {g.tags.length ? ` · ${g.tags.join(", ")}` : ""}
                    </div>
                    {g.ips.map((a) => (
                      <div key={a} className="mt-4">
                        {show(a)}
                      </div>
                    ))}
                  </td>
                  <td className="mono fs-md">
                    {g.ips.join(", ") || <span className="faint">{g.status === "running" ? "no address" : "stopped"}</span>}
                  </td>
                  <td className="text-right nowrap">
                    {g.ips.slice(0, 1).map((a) => (
                      <button key={a} className="ghost" onClick={() => scan(a)}>
                        <Radar /> Scan
                      </button>
                    ))}
                    <Link
                      className="btn ghost"
                      to={guestPath({ connection_id: g.connection_id, node: g.node, kind: g.kind, vmid: g.vmid })}
                    >
                      Create service
                    </Link>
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
