import { useState, type CSSProperties } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, RefreshCw, Server, SquareTerminal, X } from "lucide-react";
import { api, guestPath, isAdmin, type PveConnectionResources, type PveResource } from "../lib/api";
import { formatBytes, formatDuration, pct } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Meter, errMsg, usePoll } from "../components/common";
import { GuestActions } from "../components/GuestPanel";
import { BackupsView, StorageView, TasksView } from "../components/ProxmoxViews";
import { NodesView } from "../components/ProxmoxHealth";
import { NewContainerDialog } from "../components/Provision";
import { EmptyState, ErrorState, PageSkeleton, useContextMenu } from "../ui";
import { useGuestMenu } from "../components/HubContextMenu";
import { usePageTitle } from "../lib/title";

type Filter = "all" | "running" | "stopped" | "lxc" | "qemu";
type View = "guests" | "nodes" | "storage" | "backups" | "tasks";
const VIEWS: Record<View, string> = { guests: "Guests", nodes: "Nodes", storage: "Storage", backups: "Backups", tasks: "Tasks" };

function NodeCard({ conn, node }: { conn: PveConnectionResources; node: PveResource }) {
  const { user } = useAuth();
  return (
    <div className="glass panel p-16">
      <div className="row mb-10">
        <Dot status={node.status} />
        <h3 className="grow">{node.node}</h3>
        <span className="faint fs-sm">
          {conn.name} · up {formatDuration(node.uptime ?? 0)}
        </span>
        {isAdmin(user) && node.status === "online" && (
          <Link className="btn ghost icon" aria-label="Node shell" data-tip="Node shell" to={`/console/${conn.id}/${node.node}/node/0`}>
            <SquareTerminal />
          </Link>
        )}
      </div>
      <div className="stack gap-6">
        <Meter value={(node.cpu ?? 0) * 100} label={`CPU ${((node.cpu ?? 0) * 100).toFixed(0)}% · ${node.maxcpu} cores`} />
        <Meter value={pct(node.mem, node.maxmem)} label={`RAM ${formatBytes(node.mem ?? 0)} / ${formatBytes(node.maxmem ?? 0)}`} />
        <Meter value={pct(node.disk, node.maxdisk)} label={`Root ${formatBytes(node.disk ?? 0)} / ${formatBytes(node.maxdisk ?? 0)}`} />
      </div>
    </div>
  );
}

export default function ProxmoxPage() {
  const { user } = useAuth();
  const menu = useContextMenu();
  const guestMenu = useGuestMenu();
  const [data, setData] = useState<PveConnectionResources[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [creating, setCreating] = useState(false);
  // View, filter text and a single-guest focus (from search) live in the URL, through the router.
  const [params, setParams] = useSearchParams();
  const view: View = (params.get("view") as View) in VIEWS ? (params.get("view") as View) : "guests";
  const q = params.get("q") ?? "";
  const focus = params.get("vmid"); // "<connection id>:<vmid>", set by search
  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };
  const pickView = (v: View) => update({ view: v === "guests" ? null : v });
  const setQ = (v: string) => update({ q: v || null });

  const load = () =>
    api
      .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) => {
        setData(r.connections);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));

  usePoll(load, 10000);
  usePageTitle("Proxmox");

  if (error && !data) return <ErrorState error={error} onRetry={load} title="Couldn't reach the hub's Proxmox view" />;
  if (!data) return <PageSkeleton cards={3} panels={1} />;
  if (data.length === 0) {
    return (
      <div>
        <div className="page-head">
          <h1>Proxmox</h1>
        </div>
        <div className="glass panel">
          <EmptyState
            icon={<Server />}
            title="No Proxmox connection yet"
            action={
              isAdmin(user) && (
                <Link className="btn primary" to="/settings/proxmox">
                  Add a connection
                </Link>
              )
            }
          >
            {isAdmin(user)
              ? "Connect your Proxmox VE host with an API token to see nodes and guests, power them and open consoles."
              : "Ask an admin to connect Proxmox."}
          </EmptyState>
        </div>
      </div>
    );
  }

  const matches = (conn: PveConnectionResources, g: PveResource) =>
    (!focus || focus === `${conn.id}:${g.vmid}`) &&
    (filter === "all" ||
      (filter === "running" ? g.status === "running" : filter === "stopped" ? g.status !== "running" : g.type === filter)) &&
    (!q || `${g.vmid} ${g.name} ${g.tags ?? ""}`.toLowerCase().includes(q.toLowerCase()));

  const allGuests = data.flatMap((c) => c.guests.filter((g) => !g.template));
  const running = allGuests.filter((g) => g.status === "running").length;

  return (
    <div>
      <div className="page-head">
        <h1>Proxmox</h1>
        <span className="pill">
          {running} / {allGuests.length} running
        </span>
        <div className="segmented">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <button key={v} className={view === v ? "on" : ""} onClick={() => pickView(v)}>
              {VIEWS[v]}
            </button>
          ))}
        </div>
        <div className="grow" />
        {view === "guests" && (
          <>
            {focus && (
              <button className="toggle-btn on" title="Show all guests" onClick={() => update({ vmid: null })}>
                Guest {focus.split(":")[1]} <X />
              </button>
            )}
            <input className="w-200" placeholder="Filter guests…" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="segmented">
              {(["all", "running", "stopped", "lxc", "qemu"] as Filter[]).map((f) => (
                <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
                  {f === "qemu" ? "VMs" : f === "lxc" ? "LXC" : f[0].toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
            <button className="icon" aria-label="Refresh" data-tip="Refresh" onClick={load}>
              <RefreshCw />
            </button>
          </>
        )}
        {isAdmin(user) && (
          <button className="desktop-only" onClick={() => setCreating(true)}>
            <Plus /> New container
          </button>
        )}
      </div>

      {creating && (
        <NewContainerDialog
          data={data}
          onClose={() => {
            setCreating(false);
            load();
          }}
        />
      )}
      {view === "nodes" && <NodesView data={data} />}
      {view === "storage" && <StorageView data={data} />}
      {view === "backups" && <BackupsView data={data} />}
      {view === "tasks" && <TasksView data={data} />}

      {view === "guests" &&
        data.map((conn) => (
          <section className="mb-24" key={conn.id}>
            {conn.error && (
              <div className="glass panel error-text">
                {conn.name}: {conn.error}
              </div>
            )}
            <div className="cards mb-16" style={{ "--cols": 3 } as CSSProperties}>
              {conn.nodes.map((n) => (
                <NodeCard key={n.id} conn={conn} node={n} />
              ))}
            </div>

            <div className="glass panel scroll-x">
              <table className="list">
                <thead>
                  <tr>
                    <th className="w-20" />
                    <th>ID</th>
                    <th>Name</th>
                    <th>Node</th>
                    <th className="w-160">CPU</th>
                    <th className="w-200">Memory</th>
                    <th className="desktop-only w-180">Disk</th>
                    <th>Uptime</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {conn.guests
                    .filter((g) => matches(conn, g))
                    .map((g) => {
                      const link = { connection_id: conn.id, node: g.node, kind: g.type as "lxc" | "qemu", vmid: g.vmid! };
                      const on = g.status === "running";
                      return (
                        <tr
                          key={g.id}
                          onContextMenu={
                            g.template
                              ? undefined
                              : menu(
                                  guestMenu(
                                    {
                                      connId: conn.id,
                                      node: g.node,
                                      kind: link.kind,
                                      vmid: g.vmid!,
                                      name: g.name ?? String(g.vmid),
                                      status: g.status ?? "unknown",
                                    },
                                    load,
                                  ),
                                )
                          }
                        >
                          <td>
                            <Dot status={g.status} />
                          </td>
                          <td className="num">{g.vmid}</td>
                          <td>
                            <Link className="strong" to={guestPath(link)}>
                              {g.name}
                            </Link>
                            <div className="faint fs-xs">
                              {g.type === "lxc" ? "Container" : "VM"}
                              {g.template ? " · template" : ""}
                              {g.tags ? ` · ${g.tags.split(";").join(", ")}` : ""}
                            </div>
                          </td>
                          <td className="subtle">{g.node}</td>
                          <td>{on && <Meter value={(g.cpu ?? 0) * 100} label={`${((g.cpu ?? 0) * 100).toFixed(0)}%`} />}</td>
                          <td>
                            {on && (
                              <Meter value={pct(g.mem, g.maxmem)} label={`${formatBytes(g.mem ?? 0)} / ${formatBytes(g.maxmem ?? 0)}`} />
                            )}
                          </td>
                          <td className="desktop-only">
                            {g.type === "lxc" && g.maxdisk ? (
                              <Meter value={pct(g.disk, g.maxdisk)} label={formatBytes(g.maxdisk)} />
                            ) : (
                              <span className="faint">{g.maxdisk ? formatBytes(g.maxdisk) : ""}</span>
                            )}
                          </td>
                          <td className="subtle">{on ? formatDuration(g.uptime ?? 0) : ""}</td>
                          <td className="text-right">
                            {!g.template && (
                              <GuestActions link={link} status={g.status} name={g.name ?? String(g.vmid)} onDone={load} withBackup />
                            )}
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
