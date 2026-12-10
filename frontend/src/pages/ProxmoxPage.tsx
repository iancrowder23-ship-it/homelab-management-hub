import { useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { RefreshCw, Server, SquareTerminal } from "lucide-react";
import { api, isAdmin, type PveConnectionResources, type PveResource } from "../lib/api";
import { formatBytes, formatDuration, pct } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Empty, Meter, errMsg, usePoll } from "../components/common";
import { GuestActions } from "../components/GuestPanel";
import { BackupsView, StorageView, TasksView } from "../components/ProxmoxViews";

type Filter = "all" | "running" | "stopped" | "lxc" | "qemu";
type View = "guests" | "storage" | "backups" | "tasks";
const VIEWS: Record<View, string> = { guests: "Guests", storage: "Storage", backups: "Backups", tasks: "Tasks" };

function NodeCard({ conn, node }: { conn: PveConnectionResources; node: PveResource }) {
  const { user } = useAuth();
  return (
    <div className="glass panel" style={{ padding: 16 }}>
      <div className="row" style={{ marginBottom: 10 }}>
        <Dot status={node.status} />
        <h3 style={{ flex: 1 }}>{node.node}</h3>
        <span className="faint" style={{ fontSize: 12 }}>{conn.name} · up {formatDuration(node.uptime ?? 0)}</span>
        {isAdmin(user) && node.status === "online" && (
          <Link className="btn ghost icon" title="Node shell" to={`/console/${conn.id}/${node.node}/node/0`}><SquareTerminal /></Link>
        )}
      </div>
      <div className="stack" style={{ gap: 6 }}>
        <Meter value={(node.cpu ?? 0) * 100} label={`CPU ${((node.cpu ?? 0) * 100).toFixed(0)}% · ${node.maxcpu} cores`} />
        <Meter value={pct(node.mem, node.maxmem)} label={`RAM ${formatBytes(node.mem ?? 0)} / ${formatBytes(node.maxmem ?? 0)}`} />
        <Meter value={pct(node.disk, node.maxdisk)} label={`Root ${formatBytes(node.disk ?? 0)} / ${formatBytes(node.maxdisk ?? 0)}`} />
      </div>
    </div>
  );
}

export default function ProxmoxPage() {
  const { user } = useAuth();
  const [data, setData] = useState<PveConnectionResources[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [view, setView] = useState<View>(() => (new URLSearchParams(location.search).get("view") as View) || "guests");
  const pickView = (v: View) => {
    setView(v);
    history.replaceState(null, "", v === "guests" ? location.pathname : `?view=${v}`);
  };

  const load = () =>
    api.get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) => { setData(r.connections); setError(null); })
      .catch((e) => setError(errMsg(e)));

  usePoll(load, 10000);

  if (error) return <div className="glass panel error-text">{error}</div>;
  if (!data) return <div className="subtle">Loading…</div>;
  if (data.length === 0) {
    return (
      <div className="glass panel">
        <Empty icon={<Server />}>
          No Proxmox connection yet.{" "}
          {isAdmin(user) ? <Link to="/settings/proxmox">Add one in Settings</Link> : "Ask an admin to add one."}
        </Empty>
      </div>
    );
  }

  const matches = (g: PveResource) =>
    (filter === "all" || (filter === "running" ? g.status === "running" : filter === "stopped" ? g.status !== "running" : g.type === filter)) &&
    (!q || `${g.vmid} ${g.name} ${g.tags ?? ""}`.toLowerCase().includes(q.toLowerCase()));

  const allGuests = data.flatMap((c) => c.guests.filter((g) => !g.template));
  const running = allGuests.filter((g) => g.status === "running").length;

  return (
    <div>
      <div className="page-head">
        <h1>Proxmox</h1>
        <span className="pill">{running} / {allGuests.length} running</span>
        <div className="segmented">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <button key={v} className={view === v ? "on" : ""} onClick={() => pickView(v)}>{VIEWS[v]}</button>
          ))}
        </div>
        <div className="grow" />
        {view === "guests" && (
          <>
            <input placeholder="Filter guests…" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 200 }} />
            <div className="segmented">
              {(["all", "running", "stopped", "lxc", "qemu"] as Filter[]).map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>{f === "qemu" ? "VMs" : f === "lxc" ? "LXC" : f[0].toUpperCase() + f.slice(1)}</button>
              ))}
            </div>
            <button className="icon" title="Refresh" onClick={load}><RefreshCw /></button>
          </>
        )}
      </div>

      {view === "storage" && <StorageView data={data} />}
      {view === "backups" && <BackupsView data={data} />}
      {view === "tasks" && <TasksView data={data} />}

      {view === "guests" && data.map((conn) => (
        <section key={conn.id} style={{ marginBottom: 24 }}>
          {conn.error && <div className="glass panel error-text">{conn.name}: {conn.error}</div>}
          <div className="cards" style={{ "--cols": 3, marginBottom: 16 } as CSSProperties}>
            {conn.nodes.map((n) => <NodeCard key={n.id} conn={conn} node={n} />)}
          </div>

          <div className="glass panel" style={{ overflowX: "auto" }}>
            <table className="list">
              <thead>
                <tr>
                  <th style={{ width: 20 }} />
                  <th>ID</th>
                  <th>Name</th>
                  <th>Node</th>
                  <th style={{ width: 160 }}>CPU</th>
                  <th style={{ width: 200 }}>Memory</th>
                  <th style={{ width: 180 }} className="desktop-only">Disk</th>
                  <th>Uptime</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {conn.guests.filter(matches).map((g) => {
                  const link = { connection_id: conn.id, node: g.node, kind: g.type as "lxc" | "qemu", vmid: g.vmid! };
                  const on = g.status === "running";
                  return (
                    <tr key={g.id}>
                      <td><Dot status={g.status} /></td>
                      <td className="num">{g.vmid}</td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{g.name}</div>
                        <div className="faint" style={{ fontSize: 11.5 }}>
                          {g.type === "lxc" ? "Container" : "VM"}{g.template ? " · template" : ""}{g.tags ? ` · ${g.tags.split(";").join(", ")}` : ""}
                        </div>
                      </td>
                      <td className="subtle">{g.node}</td>
                      <td>{on && <Meter value={(g.cpu ?? 0) * 100} label={`${((g.cpu ?? 0) * 100).toFixed(0)}%`} />}</td>
                      <td>{on && <Meter value={pct(g.mem, g.maxmem)} label={`${formatBytes(g.mem ?? 0)} / ${formatBytes(g.maxmem ?? 0)}`} />}</td>
                      <td className="desktop-only">
                        {g.type === "lxc" && g.maxdisk ? <Meter value={pct(g.disk, g.maxdisk)} label={formatBytes(g.maxdisk)} /> : <span className="faint">{g.maxdisk ? formatBytes(g.maxdisk) : ""}</span>}
                      </td>
                      <td className="subtle">{on ? formatDuration(g.uptime ?? 0) : ""}</td>
                      <td style={{ textAlign: "right" }}>
                        {!g.template && <GuestActions link={link} status={g.status} name={g.name ?? String(g.vmid)} onDone={load} withBackup />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
