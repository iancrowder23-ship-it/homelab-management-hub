import { useState } from "react";
import { Link } from "react-router-dom";
import { Pause, Play, Power, RotateCcw, Square, SquareTerminal } from "lucide-react";
import { api, canEdit, guestPath, isAdmin, type ProxmoxLink } from "../lib/api";
import { formatBytes, formatDuration, pct } from "../lib/format";
import { useAuth } from "../auth";
import { Dot, Meter, errMsg, usePoll } from "./common";
import { BackupButton } from "./ProxmoxViews";
import { useConfirm, useToast, type ConfirmOptions } from "../ui";

interface GuestStatus {
  status: string;
  name: string;
  cpu: number;
  cpus: number;
  mem: number;
  maxmem: number;
  disk: number;
  maxdisk: number;
  uptime: number;
  qmpstatus?: string;
}

export const ACTION_LABELS: Record<string, string> = {
  start: "Start",
  shutdown: "Shut down",
  stop: "Force stop",
  reboot: "Reboot",
  suspend: "Suspend",
  resume: "Resume",
};

/** Runs a power action; asks first (with `ask`, from useConfirm) for the ones that interrupt the guest. */
export async function guestAction(
  link: ProxmoxLink,
  action: string,
  name: string,
  ask: (o: ConfirmOptions) => Promise<boolean>,
): Promise<boolean> {
  const destructive = action === "stop" || action === "shutdown" || action === "reboot";
  if (
    destructive &&
    !(await ask({
      title: `${ACTION_LABELS[action]} ${name} (${link.vmid})?`,
      confirmLabel: ACTION_LABELS[action],
      message: action === "stop" ? "Force stop cuts the power: unsaved work in the guest is lost." : "Anyone using it is interrupted.",
    }))
  )
    return false;
  await api.post(`/proxmox/${link.connection_id}/${link.node}/${link.kind}/${link.vmid}/action`, { action });
  return true;
}

export function GuestActions({
  link,
  status,
  name,
  onDone,
  withBackup,
}: {
  link: ProxmoxLink;
  status: string;
  name: string;
  onDone: () => void;
  withBackup?: boolean;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  if (!canEdit(user)) return null;
  const run = async (action: string) => {
    setBusy(true);
    try {
      if (await guestAction(link, action, name, confirm)) setTimeout(onDone, 1500);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const running = status === "running";
  return (
    <div className="row wrap">
      {!running && (
        <button disabled={busy} onClick={() => run("start")}>
          <Play /> Start
        </button>
      )}
      {running && (
        <button disabled={busy} onClick={() => run("shutdown")}>
          <Power /> Shut down
        </button>
      )}
      {running && (
        <button disabled={busy} onClick={() => run("reboot")}>
          <RotateCcw /> Reboot
        </button>
      )}
      {running && link.kind === "qemu" && (
        <button disabled={busy} onClick={() => run("suspend")}>
          <Pause /> Suspend
        </button>
      )}
      {status === "paused" && (
        <button disabled={busy} onClick={() => run("resume")}>
          <Play /> Resume
        </button>
      )}
      {running && (
        <button className="danger" disabled={busy} onClick={() => run("stop")}>
          <Square /> Stop
        </button>
      )}
      {isAdmin(user) && running && (
        <Link className="btn" to={`/console/${link.connection_id}/${link.node}/${link.kind}/${link.vmid}`}>
          <SquareTerminal /> Console
        </Link>
      )}
      {withBackup && <BackupButton link={link} name={name} compact />}
    </div>
  );
}

export default function GuestPanel({ link }: { link: ProxmoxLink }) {
  const [st, setSt] = useState<GuestStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api
      .get<{ status: GuestStatus }>(`/proxmox/${link.connection_id}/${link.node}/${link.kind}/${link.vmid}`)
      .then((d) => {
        setSt(d.status);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));

  usePoll(load, 10000, [link.connection_id, link.node, link.vmid]);

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>
          Proxmox · {link.kind === "lxc" ? "Container" : "VM"} {link.vmid}
        </h3>
        <div className="grow" />
        <Link to={guestPath(link)}>Guest page</Link>
        {st && (
          <span className="row subtle">
            <Dot status={st.status} /> {st.status}
          </span>
        )}
      </div>
      {error && <div className="error-text">{error}</div>}
      {st && (
        <div className="stack">
          <dl className="kv">
            <dt>Node</dt>
            <dd>{link.node}</dd>
            <dt>Uptime</dt>
            <dd>{formatDuration(st.uptime)}</dd>
            <dt>CPU</dt>
            <dd>
              <Meter value={(st.cpu ?? 0) * 100} label={`${((st.cpu ?? 0) * 100).toFixed(1)}% of ${st.cpus}`} />
            </dd>
            <dt>Memory</dt>
            <dd>
              <Meter value={pct(st.mem, st.maxmem)} label={`${formatBytes(st.mem)} / ${formatBytes(st.maxmem)}`} />
            </dd>
            {st.maxdisk > 0 && link.kind === "lxc" && (
              <>
                <dt>Disk</dt>
                <dd>
                  <Meter value={pct(st.disk, st.maxdisk)} label={`${formatBytes(st.disk)} / ${formatBytes(st.maxdisk)}`} />
                </dd>
              </>
            )}
          </dl>
          <GuestActions link={link} status={st.qmpstatus === "paused" ? "paused" : st.status} name={st.name} onDone={load} />
        </div>
      )}
    </div>
  );
}
