import { useEffect, useMemo, useState } from "react";
import { Link, NavLink, Navigate, Route, Routes } from "react-router-dom";
import { AlertTriangle, Network, ShieldCheck, Sparkles, Waypoints } from "lucide-react";
import {
  api, canEdit, servicePath, type CertificateRow, type FillSuggestion, type Inventory, type Service,
} from "../lib/api";
import { timeAgo } from "../lib/format";
import { useAuth } from "../auth";
import { useServices, worstStatus, isDegraded } from "../lib/services";
import { Dot, Empty, Modal, ServiceIcon, errMsg, usePoll } from "../components/common";

/** Network: every service's address and ports, certificate and domain expiry, and the dependency map. */
export default function NetworkPage() {
  return (
    <div>
      <div className="page-head"><h1>Network</h1></div>
      <div className="tabs">
        <div className="segmented">
          <NavLink to="inventory" className={({ isActive }) => (isActive ? "on" : "")}><Network size={14} /> Inventory</NavLink>
          <NavLink to="certificates" className={({ isActive }) => (isActive ? "on" : "")}><ShieldCheck size={14} /> Certificates and domains</NavLink>
          <NavLink to="map" className={({ isActive }) => (isActive ? "on" : "")}><Waypoints size={14} /> Dependency map</NavLink>
        </div>
      </div>
      <Routes>
        <Route index element={<Navigate to="inventory" replace />} />
        <Route path="inventory" element={<InventoryView />} />
        <Route path="certificates" element={<CertificatesView />} />
        <Route path="map" element={<DependencyMap />} />
        <Route path="*" element={<Navigate to="inventory" replace />} />
      </Routes>
    </div>
  );
}

// --- inventory ---------------------------------------------------------------------------

function ipKey(ip: string | null | undefined): string {
  // Sort IPv4 addresses numerically; everything else after, alphabetically.
  if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.split(".").map((n) => n.padStart(3, "0")).join(".");
  return `~${ip ?? "~"}`;
}

function InventoryView() {
  const { user } = useAuth();
  const editor = canEdit(user);
  const [inv, setInv] = useState<Inventory | null>(null);
  const [q, setQ] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [fill, setFill] = useState(false);
  const load = () => { api.get<Inventory>("/network/inventory").then(setInv).catch(() => {}); };
  usePoll(load, 30000);

  if (!inv) return <div className="subtle">Loading…</div>;
  const rows = inv.services
    .filter((r) => !onlyIssues || r.port_clashes.length || r.mac_clash.length)
    .filter((r) => !q || `${r.name} ${r.host ?? ""} ${r.ip ?? ""} ${r.mac ?? ""} ${r.ports.map((p) => p.port).join(" ")}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => ipKey(a.ip || a.host).localeCompare(ipKey(b.ip || b.host)) || a.name.localeCompare(b.name));

  return (
    <>
      <div className="toolbar">
        <input type="search" placeholder="Filter by name, address, port or MAC…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className={`toggle-btn ${onlyIssues ? "on" : ""}`} aria-pressed={onlyIssues} onClick={() => setOnlyIssues(!onlyIssues)}>
          <AlertTriangle /> Clashes only
        </button>
        <span className="subtle" style={{ fontSize: 12.5 }}>
          {inv.summary.with_address} of {inv.summary.services} services have an address · {inv.summary.addresses} addresses
          {inv.summary.port_clashes > 0 && <> · <span className="error-text">{inv.summary.port_clashes} port clash{inv.summary.port_clashes === 1 ? "" : "es"}</span></>}
        </span>
        <div className="grow" />
        {editor && <button onClick={() => setFill(true)}><Sparkles /> Fill in from Proxmox and UniFi</button>}
      </div>
      <div className="glass panel" style={{ overflowX: "auto" }}>
        {rows.length === 0 ? <Empty icon={<Network />}>{inv.services.length ? "Nothing matches." : "No services yet."}</Empty> : (
          <table className="list">
            <thead><tr><th /><th>Service</th><th>IP</th><th>Host</th><th>Ports</th><th>MAC</th><th>Notes</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td style={{ width: 20 }}><Dot status={r.status} /></td>
                  <td>
                    <Link to={servicePath(r.slug)} className="row" style={{ color: "inherit" }}>
                      <ServiceIcon icon={r.icon} name={r.name} />
                      <span>
                        <span style={{ fontWeight: 600 }}>{r.name}</span>
                        {r.group && <span className="faint" style={{ display: "block", fontSize: 12 }}>{r.group}</span>}
                      </span>
                    </Link>
                  </td>
                  <td className="mono">{r.ip ?? <span className="faint">—</span>}</td>
                  <td className="mono">{r.host ?? <span className="faint">—</span>}</td>
                  <td>
                    <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
                      {r.ports.map((p, i) => {
                        const clash = r.port_clashes.some((c) => c.port === p.port && c.protocol === (p.protocol ?? "tcp"));
                        return <span key={i} className={`pill ${clash ? "bad" : ""}`} title={p.label ?? undefined}>{p.port}/{p.protocol ?? "tcp"}</span>;
                      })}
                    </div>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>{r.mac ?? <span className="faint">—</span>}</td>
                  <td className="subtle" style={{ fontSize: 12 }}>
                    {r.port_clashes.length > 0 && (
                      <div className="error-text">Port clash with {[...new Set(r.port_clashes.map((c) => `${c.service} (${c.port}/${c.protocol})`))].join(", ")}</div>
                    )}
                    {r.mac_clash.length > 0 && <div className="error-text">Same MAC as {r.mac_clash.join(", ")}</div>}
                    {r.shared_with.length > 0 && <div>Same address as {r.shared_with.join(", ")}</div>}
                    {r.proxmox && <div className="faint">{r.proxmox.kind} {r.proxmox.vmid} on {r.proxmox.node}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {fill && <FillDialog onClose={() => setFill(false)} onDone={() => { setFill(false); load(); }} />}
    </>
  );
}

function FillDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [res, setRes] = useState<{ suggestions: FillSuggestion[]; errors: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.post<{ suggestions: FillSuggestion[]; errors: string[] }>("/network/fill", { apply: false }).then(setRes).catch((e) => setError(errMsg(e)));
  }, []);
  const apply = async () => {
    setBusy(true);
    try { await api.post("/network/fill", { apply: true }); onDone(); }
    catch (e) { setError(errMsg(e)); setBusy(false); }
  };
  return (
    <Modal title="Fill in addresses" onClose={onClose}>
      <div className="stack">
        <p className="subtle" style={{ margin: 0 }}>
          Missing IPs come from the Proxmox guests services are linked to (containers report them; VMs need the QEMU guest
          agent) and from the clients a UniFi widget can see, matched by MAC address or name. Only empty fields are filled.
        </p>
        {error && <div className="error-text">{error}</div>}
        {!res && !error && <div className="subtle">Looking…</div>}
        {res && res.suggestions.length === 0 && <div className="subtle">Nothing to fill in.</div>}
        {res && res.suggestions.length > 0 && (
          <table className="list">
            <thead><tr><th>Service</th><th>Field</th><th>Value</th><th>From</th></tr></thead>
            <tbody>
              {res.suggestions.map((s, i) => (
                <tr key={i}><td>{s.name}</td><td>{s.field.toUpperCase()}</td><td className="mono">{s.value}</td><td className="subtle">{s.source}</td></tr>
              ))}
            </tbody>
          </table>
        )}
        {res && res.errors.length > 0 && (
          <ul className="subtle" style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>{res.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        )}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!res?.suggestions.length || busy} onClick={apply}>Fill in {res?.suggestions.length || ""}</button>
        </div>
      </div>
    </Modal>
  );
}

// --- certificates and domains ---------------------------------------------------------------

function CertificatesView() {
  const [rows, setRows] = useState<CertificateRow[] | null>(null);
  usePoll(() => { api.get<CertificateRow[]>("/network/certificates").then(setRows).catch(() => {}); }, 60000);
  if (!rows) return <div className="subtle">Loading…</div>;
  if (!rows.length) {
    return <div className="glass panel"><Empty icon={<ShieldCheck />}>No TLS or domain monitors yet. Add one on a service's Monitors tab to track certificate and domain expiry here.</Empty></div>;
  }
  const tone = (r: CertificateRow) => r.days_left == null ? "" : r.days_left < 0 ? "bad" : r.days_left <= (r.warn_days ?? (r.type === "tls" ? 14 : 30)) ? "warn" : "good";
  return (
    <div className="glass panel" style={{ overflowX: "auto" }}>
      <table className="list">
        <thead><tr><th /><th>Name</th><th>Kind</th><th>Expires</th><th>Days left</th><th>Last check</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.monitor_id} style={{ opacity: r.enabled ? 1 : 0.55 }}>
              <td style={{ width: 20 }}><Dot status={r.enabled ? r.status : undefined} /></td>
              <td>
                <div style={{ fontWeight: 600 }}>{r.name}</div>
                <div className="faint" style={{ fontSize: 12 }}>
                  {r.service && <><Link to={servicePath(r.service.slug, "monitors")}>{r.service.name}</Link> · </>}{r.target}
                </div>
              </td>
              <td><span className="pill">{r.type === "tls" ? "Certificate" : "Domain"}</span></td>
              <td>{r.expires_on ?? <span className="faint">unknown</span>}</td>
              <td><span className={`days-left ${tone(r)}`}>{r.days_left == null ? "—" : r.days_left < 0 ? `expired ${-r.days_left} d ago` : `${r.days_left} d`}</span></td>
              <td className="subtle" style={{ fontSize: 12 }}>{r.last_checked ? timeAgo(r.last_checked) : r.enabled ? "not yet" : "paused"}{r.status !== "up" && r.message && <div className="faint">{r.message}</div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- dependency map -------------------------------------------------------------------------

const NODE_W = 170, NODE_H = 44, COL_GAP = 90, ROW_GAP = 16, PAD = 20;

/**
 * Services as boxes in columns: what everything depends on (the NAS, the Proxmox host) on the
 * left, the things that depend on it to the right. Coloured by status; a service that is up but
 * has a dependency down shows as degraded. Only services that take part in a dependency are drawn.
 */
export function DependencyMap() {
  const { data } = useServices();
  const layout = useMemo(() => {
    const services = data?.services ?? [];
    const byId = new Map(services.map((s) => [s.id, s]));
    const edges = services.flatMap((s) => s.dependencies.filter((d) => byId.has(d.id)).map((d) => ({ from: d.id, to: s.id, kind: d.kind })));
    const involved = new Set(edges.flatMap((e) => [e.from, e.to]));
    // Column = longest chain of dependencies below a service (cycles are cut).
    const depth = new Map<number, number>();
    const visit = (id: number, stack: Set<number>): number => {
      if (depth.has(id)) return depth.get(id)!;
      if (stack.has(id)) return 0;
      stack.add(id);
      const deps = byId.get(id)?.dependencies.filter((d) => byId.has(d.id)) ?? [];
      const d = deps.length ? Math.max(...deps.map((x) => visit(x.id, stack) + 1)) : 0;
      stack.delete(id);
      depth.set(id, d);
      return d;
    };
    const nodes = [...involved].map((id) => byId.get(id)!).filter(Boolean);
    nodes.forEach((n) => visit(n.id, new Set()));
    const cols: Service[][] = [];
    for (const n of nodes) (cols[depth.get(n.id)!] ??= []).push(n);
    // Order each column by the average row of what it depends on, so lines cross less.
    const row = new Map<number, number>();
    cols.forEach((col, ci) => {
      if (ci === 0) col.sort((a, b) => a.name.localeCompare(b.name));
      else col.sort((a, b) => {
        const avg = (s: Service) => { const r = s.dependencies.map((d) => row.get(d.id)).filter((x): x is number => x != null); return r.length ? r.reduce((x, y) => x + y, 0) / r.length : 0; };
        return avg(a) - avg(b) || a.name.localeCompare(b.name);
      });
      col.forEach((s, i) => row.set(s.id, i));
    });
    const pos = new Map<number, { x: number; y: number }>();
    cols.forEach((col, ci) => col.forEach((s, i) => pos.set(s.id, { x: PAD + ci * (NODE_W + COL_GAP), y: PAD + i * (NODE_H + ROW_GAP) })));
    const width = PAD * 2 + Math.max(1, cols.length) * NODE_W + Math.max(0, cols.length - 1) * COL_GAP;
    const height = PAD * 2 + Math.max(1, ...cols.map((c) => c.length)) * (NODE_H + ROW_GAP) - ROW_GAP;
    return { nodes, edges, pos, width, height, alone: services.length - nodes.length };
  }, [data]);

  if (!data) return <div className="subtle">Loading…</div>;
  if (!layout.nodes.length) {
    return <div className="glass panel"><Empty icon={<Waypoints />}>No dependencies yet. Add them on a service's Settings tab ("Runs on" / "Depends on") and they'll be drawn here.</Empty></div>;
  }
  const tone = (s: Service) => {
    const st = worstStatus(s);
    return st === "down" ? "down" : st === "warn" || isDegraded(s) ? "warn" : st === "up" ? "up" : "unknown";
  };
  return (
    <div className="glass panel dep-map" style={{ overflow: "auto" }}>
      <svg width={layout.width} height={layout.height} role="img" aria-label="Dependency map">
        <defs>
          <marker id="dep-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="dep-arrow" />
          </marker>
        </defs>
        {layout.edges.map((e, i) => {
          const a = layout.pos.get(e.from)!, b = layout.pos.get(e.to)!;
          const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2, x2 = b.x, y2 = b.y + NODE_H / 2;
          const mid = (x1 + x2) / 2;
          const down = tone(layout.nodes.find((n) => n.id === e.from)!) === "down";
          return (
            <path key={i} d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2 - 2} ${y2}`}
              className={`dep-edge ${e.kind === "runs_on" ? "runs-on" : ""} ${down ? "down" : ""}`} markerEnd="url(#dep-arrow)">
              <title>{`${layout.nodes.find((n) => n.id === e.to)?.name} ${e.kind === "runs_on" ? "runs on" : "depends on"} ${layout.nodes.find((n) => n.id === e.from)?.name}`}</title>
            </path>
          );
        })}
        {layout.nodes.map((s) => {
          const p = layout.pos.get(s.id)!;
          return (
            <Link key={s.id} to={servicePath(s.slug)}>
              <g transform={`translate(${p.x}, ${p.y})`} className={`dep-node ${tone(s)}`}>
                <rect width={NODE_W} height={NODE_H} rx={10} />
                <circle cx={16} cy={NODE_H / 2} r={5} />
                <text x={30} y={NODE_H / 2 + 4}>{s.name.length > 18 ? `${s.name.slice(0, 17)}…` : s.name}</text>
                <title>{`${s.name}: ${tone(s) === "warn" && isDegraded(s) ? `degraded, ${s.degraded_by.join(", ")} down` : worstStatus(s) ?? "no monitors"}`}</title>
              </g>
            </Link>
          );
        })}
      </svg>
      <div className="row subtle" style={{ fontSize: 12, marginTop: 8, gap: 14, flexWrap: "wrap" }}>
        <span>Arrows point from what a service needs to the service.</span>
        <span><span className="dep-legend solid" /> depends on</span>
        <span><span className="dep-legend dashed" /> runs on</span>
        {layout.alone > 0 && <span>{layout.alone} service{layout.alone === 1 ? "" : "s"} without dependencies not shown.</span>}
      </div>
    </div>
  );
}
