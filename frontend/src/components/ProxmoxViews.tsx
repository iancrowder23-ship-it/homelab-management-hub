// Proxmox storage, backups and tasks: read-only views plus "back up now".
import { BackupCoverage } from "./ProxmoxHealth";
import { useEffect, useMemo, useState } from "react";
import { Archive, HardDrive, ListChecks, Lock } from "lucide-react";
import { api, canEdit, type ProxmoxLink, type PveBackup, type PveConnectionResources, type PveStorage, type PveTask } from "../lib/api";
import { formatBytes, formatDuration, pct } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Meter, errMsg, usePoll } from "./common";
import { Dialog, EmptyState, TimeAgo, DateTime, Skeleton } from "../ui";

const onlineNodes = (c: PveConnectionResources) => c.nodes.filter((n) => n.status === "online").map((n) => n.node);
const hasContent = (s: PveStorage, kind: string) => s.content.split(",").includes(kind);
const fromEpoch = (t: number) => new Date(t * 1000).toISOString();
const taskDuration = (t: PveTask) => {
  const s = (t.endtime ?? Date.now() / 1000) - t.starttime;
  return s < 60 ? `${Math.max(0, Math.round(s))}s` : formatDuration(s);
};

export const TASK_LABELS: Record<string, string> = {
  vzdump: "Backup",
  qmstart: "Start VM",
  qmstop: "Stop VM",
  qmshutdown: "Shut down VM",
  qmreboot: "Reboot VM",
  qmsuspend: "Suspend VM",
  qmresume: "Resume VM",
  vzstart: "Start CT",
  vzstop: "Stop CT",
  vzshutdown: "Shut down CT",
  vzreboot: "Reboot CT",
  vncproxy: "VNC console",
  termproxy: "Console",
  vncshell: "Shell",
  qmrestore: "Restore VM",
  vzrestore: "Restore CT",
  qmclone: "Clone VM",
  vzcreate: "Create CT",
  qmcreate: "Create VM",
  qmigrate: "Migrate VM",
  vzmigrate: "Migrate CT",
  aptupdate: "Update package list",
  startall: "Start all",
  stopall: "Stop all",
};

/** Proxmox reports "OK", an error message, or nothing while running. */
function taskState(t: { status?: string; endtime?: number }): { dot: string; label: string } {
  if (!t.endtime && !t.status) return { dot: "warn", label: "running" };
  if (t.status === "OK") return { dot: "up", label: "OK" };
  if (t.status?.startsWith("WARNINGS")) return { dot: "warn", label: t.status };
  return { dot: "down", label: t.status ?? "failed" };
}

// --- storage ------------------------------------------------------------------------

function useNodeStorage(connId: number, node: string) {
  const [rows, setRows] = useState<PveStorage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePoll(
    () => {
      api
        .get<PveStorage[]>(`/proxmox/${connId}/${node}/storage`)
        .then((r) => {
          setRows(r);
          setError(null);
        })
        .catch((e) => setError(errMsg(e)));
    },
    30000,
    [connId, node],
  );
  return { rows, error };
}

function NodeStorage({ conn, node }: { conn: PveConnectionResources; node: string }) {
  const { rows, error } = useNodeStorage(conn.id, node);
  return (
    <div className="glass panel scroll-x">
      <div className="panel-head">
        <h3>{node}</h3>
        <span className="faint fs-sm">{conn.name}</span>
      </div>
      {error && <div className="error-text">{error}</div>}
      {rows && (
        <table className="list">
          <thead>
            <tr>
              <th className="w-20" />
              <th>Storage</th>
              <th>Type</th>
              <th>Content</th>
              <th className="w-260">Usage</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.storage} className={s.active === 0 ? "dimmed" : undefined}>
                <td>
                  <Dot status={s.active === 0 ? "offline" : "online"} title={s.active === 0 ? "inactive" : "active"} />
                </td>
                <td className="strong">
                  {s.storage}
                  {s.shared ? <span className="pill ml-6">shared</span> : null}
                </td>
                <td className="subtle">{s.type}</td>
                <td className="subtle fs-md">{s.content.split(",").join(", ")}</td>
                <td>
                  {s.total ? (
                    <Meter value={pct(s.used, s.total)} label={`${formatBytes(s.used ?? 0)} / ${formatBytes(s.total)}`} />
                  ) : (
                    <span className="faint">–</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function StorageView({ data }: { data: PveConnectionResources[] }) {
  const nodes = data.flatMap((c) => onlineNodes(c).map((n) => ({ conn: c, node: n })));
  if (nodes.length === 0)
    return (
      <div className="glass panel">
        <EmptyState icon={<HardDrive />}>No online nodes.</EmptyState>
      </div>
    );
  return (
    <div className="stack">
      {nodes.map(({ conn, node }) => (
        <NodeStorage key={`${conn.id}/${node}`} conn={conn} node={node} />
      ))}
    </div>
  );
}

// --- backups ------------------------------------------------------------------------

/** All backups on backup-capable storage of one connection; shared storage is read once. */
async function loadBackups(conn: PveConnectionResources, vmid?: number): Promise<PveBackup[]> {
  const seenShared = new Set<string>();
  const out: PveBackup[] = [];
  for (const node of onlineNodes(conn)) {
    const storages = await api.get<PveStorage[]>(`/proxmox/${conn.id}/${node}/storage`);
    const targets = storages.filter((s) => hasContent(s, "backup") && s.active !== 0 && !(s.shared && seenShared.has(s.storage)));
    targets.forEach((s) => s.shared && seenShared.add(s.storage));
    const lists = await Promise.all(
      targets.map((s) =>
        api
          .get<PveBackup[]>(`/proxmox/${conn.id}/${node}/storage/${s.storage}/backups${vmid !== undefined ? `?vmid=${vmid}` : ""}`)
          .then((rows) => rows.map((b) => ({ ...b, storage: s.storage, node })))
          .catch(() => [] as PveBackup[]),
      ),
    );
    out.push(...lists.flat());
  }
  return out.sort((a, b) => b.ctime - a.ctime);
}

function BackupTable({ rows, names, compact }: { rows: PveBackup[]; names?: Map<number, string>; compact?: boolean }) {
  return (
    <table className="list" style={compact ? { whiteSpace: "nowrap" } : undefined}>
      <thead>
        <tr>
          {names && <th>Guest</th>}
          <th>When</th>
          <th>Size</th>
          <th>Storage</th>
          {!compact && <th>Notes</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((b) => (
          <tr key={`${b.storage}/${b.volid}`} title={compact ? b.notes : undefined}>
            {names && (
              <td>
                <span className="num">{b.vmid}</span>{" "}
                <span className="strong">{b.vmid !== undefined ? (names.get(b.vmid) ?? "") : ""}</span>
              </td>
            )}
            <td>
              <TimeAgo iso={fromEpoch(b.ctime)} />
            </td>
            <td className="num">{formatBytes(b.size)}</td>
            <td className="subtle">
              {b.protected ? <Lock className="align-icon mr-4" size={13} /> : null}
              {b.storage}
              {!compact && b.subtype ? ` · ${b.subtype === "qemu" ? "VM" : "CT"}` : ""}
            </td>
            {!compact && <td className="subtle">{b.notes}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function BackupsView({ data }: { data: PveConnectionResources[] }) {
  const [rows, setRows] = useState<Record<number, PveBackup[] | string>>({});
  const [q, setQ] = useState("");
  useEffect(() => {
    data.forEach((c) =>
      loadBackups(c)
        .then((r) => setRows((x) => ({ ...x, [c.id]: r })))
        .catch((e) => setRows((x) => ({ ...x, [c.id]: errMsg(e) }))),
    );
    // Reload only when the set of connections changes, not on every inventory poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.map((c) => c.id).join(",")]);

  return (
    <div className="stack">
      <div className="row">
        <input className="w-260" placeholder="Filter by guest ID or name…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {data.map((c) => {
        const r = rows[c.id];
        const names = new Map(c.guests.map((g) => [g.vmid!, g.name ?? ""]));
        const shown = Array.isArray(r)
          ? r.filter((b) => !q || `${b.vmid} ${names.get(b.vmid!) ?? ""}`.toLowerCase().includes(q.toLowerCase()))
          : [];
        return (
          <div key={c.id} className="glass panel scroll-x">
            <div className="panel-head">
              <h3>{c.name}</h3>
              {Array.isArray(r) && (
                <span className="pill">
                  {r.length} backups · {formatBytes(r.reduce((n, b) => n + b.size, 0))}
                </span>
              )}
            </div>
            <BackupCoverage conn={c} />
            <h4 className="mt-12 mb-8">Backup files</h4>
            {r === undefined && <Skeleton lines={3} />}
            {typeof r === "string" && <div className="error-text">{r}</div>}
            {Array.isArray(r) &&
              (shown.length ? <BackupTable rows={shown} names={names} /> : <EmptyState icon={<Archive />}>No backups found.</EmptyState>)}
          </div>
        );
      })}
    </div>
  );
}

/** Latest backups of one guest (service page). */
export function GuestBackups({ link }: { link: ProxmoxLink }) {
  const [rows, setRows] = useState<PveBackup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    // Only this guest's node matters; storage shared with other nodes is listed there too.
    const conn = { id: link.connection_id, nodes: [{ node: link.node, status: "online" }] } as unknown as PveConnectionResources;
    loadBackups(conn, link.vmid)
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  };
  useEffect(load, [link.connection_id, link.node, link.vmid]);
  return (
    <div className="glass panel scroll-x">
      <div className="panel-head">
        <h3>Backups</h3>
        <div className="grow" />
        <BackupButton link={link} name={`${link.vmid}`} onStarted={() => setTimeout(load, 3000)} />
      </div>
      {error && <div className="error-text">{error}</div>}
      {rows &&
        (rows.length ? <BackupTable rows={rows.slice(0, 5)} compact /> : <div className="subtle">No backups of this guest yet.</div>)}
      {rows && rows.length > 5 && <div className="faint fs-sm mt-6">{rows.length - 5} older backups on the Proxmox page.</div>}
    </div>
  );
}

function BackupDialog({ link, name, onClose, onStarted }: { link: ProxmoxLink; name: string; onClose: () => void; onStarted: () => void }) {
  const [storages, setStorages] = useState<PveStorage[] | null>(null);
  const [f, setF] = useState({ storage: "", mode: "snapshot", notes: "{{guestname}} · from Homelab Hub" });
  const [error, setError] = useState<string | null>(null);
  const [upid, setUpid] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<PveStorage[]>(`/proxmox/${link.connection_id}/${link.node}/storage`)
      .then((r) => {
        const ok = r.filter((s) => hasContent(s, "backup") && s.active !== 0);
        setStorages(ok);
        setF((x) => ({ ...x, storage: ok[0]?.storage ?? "" }));
      })
      .catch((e) => setError(errMsg(e)));
  }, [link.connection_id, link.node]);
  const start = async () => {
    setError(null);
    try {
      const r = await api.post<{ upid: string }>(`/proxmox/${link.connection_id}/${link.node}/${link.kind}/${link.vmid}/backup`, f);
      setUpid(r.upid);
      onStarted();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <Dialog title={`Back up ${name}`} onClose={onClose}>
      {upid ? (
        <div className="stack">
          <div>Backup started. Follow it under Proxmox → Tasks.</div>
          <code className="faint fs-xs break-all">{upid}</code>
          <div className="row end">
            <button className="primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <div className="stack">
          {storages && storages.length === 0 && <div className="error-text">No active storage on {link.node} accepts backups.</div>}
          <div className="form-grid">
            <label className="field">
              Storage
              <select value={f.storage} onChange={(e) => setF({ ...f, storage: e.target.value })}>
                {(storages ?? []).map((s) => (
                  <option key={s.storage} value={s.storage}>
                    {s.storage}
                    {s.avail ? ` · ${formatBytes(s.avail)} free` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Mode
              <select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>
                <option value="snapshot">Snapshot (no downtime)</option>
                <option value="suspend">Suspend</option>
                <option value="stop">Stop (most consistent)</option>
              </select>
            </label>
            <label className="field full">
              Notes
              <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
              <span className="field-help">{"{{guestname}}, {{vmid}}, {{node}} and {{cluster}} are filled in by Proxmox."}</span>
            </label>
          </div>
          <div className="faint fs-sm">Uses zstd compression. The API token needs VM.Backup and Datastore.AllocateSpace.</div>
          {error && <div className="error-text">{error}</div>}
          <div className="row end">
            <button onClick={onClose}>Cancel</button>
            <button className="primary" disabled={!f.storage} onClick={start}>
              Start backup
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function BackupButton({
  link,
  name,
  onStarted,
  compact,
}: {
  link: ProxmoxLink;
  name: string;
  onStarted?: () => void;
  compact?: boolean;
}) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  if (!canEdit(user)) return null;
  return (
    <>
      <button className={compact ? "icon" : ""} onClick={() => setOpen(true)} aria-label="Back up now" data-tip="Back up now">
        <Archive />
        {compact ? null : " Back up"}
      </button>
      {open && <BackupDialog link={link} name={name} onClose={() => setOpen(false)} onStarted={() => onStarted?.()} />}
    </>
  );
}

// --- tasks --------------------------------------------------------------------------

function TaskLog({ connId, task, onClose }: { connId: number; task: PveTask; onClose: () => void }) {
  const [detail, setDetail] = useState<{ status: PveTask & { exitstatus?: string; status: string }; log: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = !detail || detail.status.status === "running";
  usePoll(
    () => {
      if (!running && detail) return;
      api
        .get<typeof detail>(`/proxmox/${connId}/${task.node}/tasks/${encodeURIComponent(task.upid)}`)
        .then(setDetail)
        .catch((e) => setError(errMsg(e)));
    },
    2000,
    [running],
  );
  const st = detail ? taskState({ status: detail.status.exitstatus, endtime: detail.status.status === "running" ? undefined : 1 }) : null;
  return (
    <Dialog title={`${TASK_LABELS[task.type] ?? task.type}${task.id ? ` · ${task.id}` : ""}`} onClose={onClose} wide>
      <div className="stack">
        <div className="row subtle">
          {st && (
            <>
              <Dot status={st.dot} /> {st.label}
            </>
          )}
          <span>
            · {task.node} · {task.user} · started <DateTime iso={fromEpoch(task.starttime)} />
          </span>
        </div>
        {error && <div className="error-text">{error}</div>}
        <pre className="task-log">{detail ? detail.log.join("\n") || "(no output)" : "Loading the task log…"}</pre>
      </div>
    </Dialog>
  );
}

export function TasksView({ data }: { data: PveConnectionResources[] }) {
  const [tasks, setTasks] = useState<Record<number, PveTask[] | string>>({});
  const [open, setOpen] = useState<{ connId: number; task: PveTask } | null>(null);
  const ids = useMemo(() => data.map((c) => c.id), [data]);
  usePoll(
    () => {
      ids.forEach((id) =>
        api
          .get<PveTask[]>(`/proxmox/${id}/tasks?limit=100`)
          .then((r) => setTasks((x) => ({ ...x, [id]: r })))
          .catch((e) => setTasks((x) => ({ ...x, [id]: errMsg(e) }))),
      );
    },
    5000,
    [ids.join(",")],
  );

  return (
    <div className="stack">
      {data.map((c) => {
        const r = tasks[c.id];
        return (
          <div key={c.id} className="glass panel scroll-x">
            <div className="panel-head">
              <h3>{c.name}</h3>
              {Array.isArray(r) && <span className="pill">{r.filter((t) => taskState(t).label === "running").length} running</span>}
            </div>
            {r === undefined && <Skeleton lines={3} />}
            {typeof r === "string" && <div className="error-text">{r}</div>}
            {Array.isArray(r) &&
              (r.length === 0 ? (
                <EmptyState icon={<ListChecks />}>No recent tasks.</EmptyState>
              ) : (
                <table className="list">
                  <thead>
                    <tr>
                      <th className="w-20" />
                      <th>Task</th>
                      <th>Target</th>
                      <th>Node</th>
                      <th>User</th>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.map((t) => {
                      const st = taskState(t);
                      return (
                        <tr key={t.upid} className="clickable" onClick={() => setOpen({ connId: c.id, task: t })}>
                          <td>
                            <Dot status={st.dot} />
                          </td>
                          <td className="strong">{TASK_LABELS[t.type] ?? t.type}</td>
                          <td className="num">{t.id}</td>
                          <td className="subtle">{t.node}</td>
                          <td className="subtle">{t.user}</td>
                          <td className="subtle">
                            <TimeAgo iso={fromEpoch(t.starttime)} />
                          </td>
                          <td className="subtle">{taskDuration(t)}</td>
                          <td className={`${st.dot === "down" ? "error-text" : "subtle"} truncate max-w-260`}>{st.label}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ))}
          </div>
        );
      })}
      {open && <TaskLog connId={open.connId} task={open.task} onClose={() => setOpen(null)} />}
    </div>
  );
}
