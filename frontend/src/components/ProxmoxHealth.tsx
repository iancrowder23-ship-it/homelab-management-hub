// Proxmox health (Phase 7): node overview, disks and ZFS pools, host updates, backup coverage.
// Everything here is read only; the hub never changes disks, pools or packages.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { HardDrive, PackageCheck, ShieldCheck } from "lucide-react";
import { api, canEdit, guestPath, type PveConnectionResources } from "../lib/api";
import { formatBytes, formatDuration } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Meter, errMsg } from "./common";
import { DateTime, EmptyState, Skeleton } from "../ui";

interface Usage {
  used: number | null;
  total: number | null;
  percent: number | null;
}

export interface NodeOverview {
  node: string;
  status: string;
  error?: string | null;
  cpu?: number | null;
  cpus?: number | null;
  cpu_model?: string | null;
  sockets?: number | null;
  loadavg?: string[] | null;
  uptime?: number | null;
  memory?: Usage;
  swap?: Usage;
  rootfs?: Usage;
  kernel?: string | null;
  pve_version?: string | null;
  boot_mode?: string | null;
  subscription?: { status: string | null; level: string | null };
  repositories?: { handle: string; name: string; enabled: boolean }[];
  warnings?: string[];
}

interface Pool {
  name: string;
  size: number;
  alloc: number;
  free: number;
  frag: number | null;
  health: string;
  used_percent: number | null;
  scan: string | null;
  status: string | null;
  action: string | null;
  errors: string | null;
  problems: string[];
}

interface Disk {
  devpath: string;
  model: string | null;
  serial: string | null;
  size: number | null;
  type: string | null;
  health: string | null;
  wearout: number | null;
  used: string | null;
  rpm: number | null;
  problems: string[];
}

interface DisksResponse {
  node: string;
  disks: Disk[];
  pools: Pool[];
  errors: string[];
  pool_warn_percent: number;
}

interface UpdatesResponse {
  source: "api" | "helper" | null;
  error: string | null;
  packages: { package: string; version: string; old_version: string | null; title?: string | null }[];
}

export interface CoverageRow {
  vmid: number;
  name: string | null;
  kind: "lxc" | "qemu";
  node: string;
  status: string;
  last_backup: number | null;
  age_days: number | null;
  storage: string | null;
  size: number | null;
  in_job: boolean | null;
  state: "ok" | "stale" | "never" | "no_job";
}

interface CoverageResponse {
  guests: CoverageRow[];
  jobs: {
    id: string;
    enabled: boolean;
    schedule: string | null;
    storage: string | null;
    all: boolean;
    vmid: string | null;
    comment: string | null;
  }[];
  failed: { upid: string; node: string; vmid: string | null; status: string; starttime: number }[];
  storages: string[];
  stale_days: number;
  errors: string[];
}

const usageLabel = (name: string, u?: Usage) => (u && u.total ? `${name} ${formatBytes(u.used ?? 0)} / ${formatBytes(u.total)}` : name);

function Problems({ items }: { items: string[] }) {
  if (!items.length) return null;
  return (
    <ul className="problem-list fs-md">
      {items.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  );
}

function NodeDisks({ conn, node }: { conn: number; node: string }) {
  const [d, setD] = useState<DisksResponse | string | null>(null);
  useEffect(() => {
    api
      .get<DisksResponse>(`/proxmox/${conn}/${encodeURIComponent(node)}/disks`)
      .then(setD)
      .catch((e) => setD(errMsg(e)));
  }, [conn, node]);
  if (d === null) return <Skeleton lines={3} />;
  if (typeof d === "string") return <div className="error-text">{d}</div>;
  return (
    <div className="stack">
      {d.pools.length > 0 && (
        <div className="stack gap-6">
          <h4>ZFS pools</h4>
          {d.pools.map((p) => (
            <div key={p.name} className="stack gap-6">
              <div className="row gap-6">
                <Dot status={p.problems.length ? (p.health === "ONLINE" ? "warn" : "down") : "up"} />
                <span className="strong">{p.name}</span>
                <span className="faint fs-sm">
                  {p.health}
                  {p.frag != null ? ` · ${p.frag}% fragmented` : ""}
                </span>
              </div>
              <Meter value={p.used_percent ?? 0} label={`${formatBytes(p.alloc)} of ${formatBytes(p.size)} (${p.used_percent ?? 0}%)`} />
              {p.scan && <div className="faint fs-sm">{p.scan}</div>}
              <Problems items={p.problems} />
            </div>
          ))}
          <div className="faint fs-sm">Pools warn above {d.pool_warn_percent}% full; ZFS slows down as it fills.</div>
        </div>
      )}
      {d.disks.length > 0 && (
        <div className="scroll-x">
          <h4 className="mb-8">Disks</h4>
          <table className="list">
            <thead>
              <tr>
                <th className="w-20" />
                <th>Disk</th>
                <th>Size</th>
                <th>SMART</th>
                <th>Life left</th>
                <th>Used by</th>
              </tr>
            </thead>
            <tbody>
              {d.disks.map((x) => (
                <tr key={x.devpath}>
                  <td>
                    <Dot status={x.problems.length ? "warn" : x.health === "PASSED" || x.health === "OK" ? "up" : "unknown"} />
                  </td>
                  <td>
                    <div className="strong">{x.model ?? x.devpath}</div>
                    <div className="faint fs-sm">
                      {x.devpath}
                      {x.type ? ` · ${x.type.toUpperCase()}` : ""}
                      {x.serial ? ` · ${x.serial}` : ""}
                    </div>
                    <Problems items={x.problems} />
                  </td>
                  <td className="num">{x.size ? formatBytes(x.size) : "—"}</td>
                  <td>{x.health ?? "—"}</td>
                  <td className="num">{x.wearout != null ? `${x.wearout}%` : "—"}</td>
                  <td className="subtle">{x.used ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d.errors.map((e) => (
        <div key={e} className="error-text fs-md">
          {e}
        </div>
      ))}
    </div>
  );
}

export function NodeUpdates({ conn, node }: { conn: number; node: string }) {
  const [u, setU] = useState<UpdatesResponse | string | null>(null);
  const [busy, setBusy] = useState(false);
  const check = () => {
    setBusy(true);
    api
      .get<UpdatesResponse>(`/proxmox/${conn}/${encodeURIComponent(node)}/updates`)
      .then(setU)
      .catch((e) => setU(errMsg(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="stack gap-6">
      <div className="row">
        <h4 className="grow">Host updates</h4>
        <button className="ghost" disabled={busy} onClick={check}>
          <PackageCheck /> {u ? "Check again" : "Check"}
        </button>
      </div>
      {typeof u === "string" && <div className="error-text fs-md">{u}</div>}
      {u && typeof u !== "string" && u.error && <div className="error-text fs-md">{u.error}</div>}
      {u && typeof u !== "string" && !u.error && u.packages.length === 0 && <div className="subtle fs-md">Up to date.</div>}
      {u && typeof u !== "string" && u.packages.length > 0 && (
        <>
          <div className="subtle fs-md">
            {u.packages.length} package{u.packages.length === 1 ? "" : "s"} can be upgraded. Run <code>apt full-upgrade</code> in the node
            shell; the hub doesn&rsquo;t upgrade the host itself.
          </div>
          <table className="list">
            <tbody>
              {u.packages.slice(0, 50).map((p) => (
                <tr key={p.package}>
                  <td className="strong">{p.package}</td>
                  <td className="subtle fs-md">
                    {p.old_version ? `${p.old_version} → ` : ""}
                    {p.version}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

/** Proxmox → Nodes: one panel per node, with versions, warnings, disks, pools and updates. */
export function NodesView({ data }: { data: PveConnectionResources[] }) {
  const { user } = useAuth();
  const [nodes, setNodes] = useState<Record<number, NodeOverview[] | string>>({});
  useEffect(() => {
    data.forEach((c) =>
      api
        .get<NodeOverview[]>(`/proxmox/${c.id}/nodes`)
        .then((r) => setNodes((x) => ({ ...x, [c.id]: r })))
        .catch((e) => setNodes((x) => ({ ...x, [c.id]: errMsg(e) }))),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.map((c) => c.id).join(",")]);

  return (
    <div className="stack">
      {data.map((c) => {
        const r = nodes[c.id];
        return (
          <div key={c.id} className="stack">
            {r === undefined && <Skeleton lines={4} />}
            {typeof r === "string" && <div className="glass panel error-text">{r}</div>}
            {Array.isArray(r) &&
              r.map((n) => (
                <div key={n.node} className="glass panel">
                  <div className="panel-head">
                    <Dot status={n.status} />
                    <h3>{n.node}</h3>
                    <span className="faint fs-sm">
                      {c.name}
                      {n.uptime ? ` · up ${formatDuration(n.uptime)}` : ""}
                    </span>
                  </div>
                  {n.error && <div className="error-text">{n.error}</div>}
                  {n.status === "online" && (
                    <div className="stack">
                      <div className="form-grid">
                        <div className="stack gap-6">
                          <div className="subtle fs-md">
                            {n.cpu_model ?? "CPU"} · {n.cpus} threads{n.sockets && n.sockets > 1 ? ` · ${n.sockets} sockets` : ""}
                          </div>
                          <Meter
                            value={(n.cpu ?? 0) * 100}
                            label={`CPU ${((n.cpu ?? 0) * 100).toFixed(0)}% · load ${(n.loadavg ?? []).join(" ")}`}
                          />
                          <Meter value={n.memory?.percent ?? 0} label={usageLabel("RAM", n.memory)} />
                          {n.swap?.total ? <Meter value={n.swap.percent ?? 0} label={usageLabel("Swap", n.swap)} /> : null}
                          <Meter value={n.rootfs?.percent ?? 0} label={usageLabel("Root", n.rootfs)} />
                        </div>
                        <div className="stack gap-6 fs-md">
                          <div>
                            <span className="faint">Version </span>
                            {n.pve_version ?? "—"}
                          </div>
                          <div>
                            <span className="faint">Kernel </span>
                            {n.kernel ?? "—"}
                          </div>
                          {n.boot_mode && (
                            <div>
                              <span className="faint">Boot </span>
                              {n.boot_mode.toUpperCase()}
                            </div>
                          )}
                          <div>
                            <span className="faint">Subscription </span>
                            {n.subscription?.status === "active" ? (n.subscription.level ?? "active") : "none (community)"}
                          </div>
                          {!!n.repositories?.length && (
                            <div>
                              <span className="faint">Repositories </span>
                              {n.repositories.map((x) => `${x.name}${x.enabled ? "" : " (off)"}`).join(", ")}
                            </div>
                          )}
                        </div>
                      </div>
                      {!!n.warnings?.length && (
                        <div className="stack gap-6">
                          <h4>
                            <ShieldCheck size={16} /> Needs a look
                          </h4>
                          <Problems items={n.warnings} />
                        </div>
                      )}
                      <div className="subsection">
                        <NodeDisks conn={c.id} node={n.node} />
                      </div>
                      {canEdit(user) && (
                        <div className="subsection">
                          <NodeUpdates conn={c.id} node={n.node} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
          </div>
        );
      })}
    </div>
  );
}

const STATE: Record<CoverageRow["state"], { dot: string; label: string }> = {
  ok: { dot: "up", label: "Backed up" },
  stale: { dot: "warn", label: "Too old" },
  never: { dot: "down", label: "Never" },
  no_job: { dot: "warn", label: "Not in a job" },
};

/** Top of Proxmox → Backups: which guests have a recent backup, and failed backup tasks. */
export function BackupCoverage({ conn }: { conn: PveConnectionResources }) {
  const [r, setR] = useState<CoverageResponse | string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api
      .get<CoverageResponse>(`/proxmox/${conn.id}/backup-coverage`)
      .then(setR)
      .catch((e) => setR(errMsg(e)));
  }, [conn.id]);
  if (r === null) return <Skeleton lines={2} />;
  if (typeof r === "string") return <div className="error-text">{r}</div>;
  const counts = { ok: 0, stale: 0, never: 0, no_job: 0 };
  r.guests.forEach((g) => (counts[g.state] += 1));
  const problems = r.guests.filter((g) => g.state !== "ok");
  const shown = all ? r.guests : problems;
  return (
    <div className="stack">
      <div className="stat-row">
        <div className="stat">
          <div className="stat-value">{counts.ok}</div>
          <div className="faint fs-sm">backed up in the last {r.stale_days} days</div>
        </div>
        <div className={`stat ${counts.stale ? "warn" : ""}`}>
          <div className="stat-value">{counts.stale}</div>
          <div className="faint fs-sm">backup older than {r.stale_days} days</div>
        </div>
        <div className={`stat ${counts.never ? "bad" : ""}`}>
          <div className="stat-value">{counts.never}</div>
          <div className="faint fs-sm">never backed up</div>
        </div>
        <div className={`stat ${r.failed.length ? "bad" : ""}`}>
          <div className="stat-value">{r.failed.length}</div>
          <div className="faint fs-sm">failed backup tasks</div>
        </div>
      </div>
      {r.failed.length > 0 && (
        <div className="stack gap-6">
          <h4>Failed backups</h4>
          {r.failed.map((t) => (
            <div key={t.upid} className="row gap-6 fs-md">
              <Dot status="down" />
              <span className="strong">{t.vmid ? `Guest ${t.vmid}` : "Backup job"}</span>
              <span className="error-text grow">{t.status}</span>
              <span className="faint">
                <DateTime iso={new Date(t.starttime * 1000).toISOString()} />
              </span>
            </div>
          ))}
        </div>
      )}
      {r.jobs.length === 0 && <div className="subtle fs-md">No scheduled backup job. Add one in Proxmox under Datacenter → Backup.</div>}
      {r.jobs.length > 0 && (
        <div className="faint fs-sm">
          Jobs:{" "}
          {r.jobs.map((j) => `${j.comment || j.id} (${j.schedule ?? "?"} → ${j.storage ?? "?"}${j.enabled ? "" : ", off"})`).join(", ")}
        </div>
      )}
      <div className="row">
        <h4 className="grow">{all ? "Every guest" : problems.length ? "Guests to look at" : "Every guest has a recent backup"}</h4>
        <button className="ghost" onClick={() => setAll(!all)}>
          {all ? "Only problems" : "Show all"}
        </button>
      </div>
      {shown.length > 0 && (
        <table className="list">
          <tbody>
            {shown.map((g) => (
              <tr key={g.vmid}>
                <td className="w-20">
                  <Dot status={STATE[g.state].dot} />
                </td>
                <td>
                  <Link to={guestPath({ connection_id: conn.id, node: g.node, kind: g.kind, vmid: g.vmid })} className="strong">
                    {g.vmid} {g.name}
                  </Link>
                </td>
                <td>{STATE[g.state].label}</td>
                <td className="subtle fs-md">
                  {g.last_backup ? (
                    <>
                      <DateTime iso={new Date(g.last_backup * 1000).toISOString()} /> · {g.storage}
                    </>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {r.errors.map((e) => (
        <div key={e} className="error-text fs-md">
          {e}
        </div>
      ))}
      {r.guests.length === 0 && <EmptyState icon={<HardDrive />}>No guests on this connection.</EmptyState>}
    </div>
  );
}
