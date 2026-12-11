import { useState } from "react";
import { Camera, History, Trash2 } from "lucide-react";
import { api, canEdit, type ProxmoxLink, type PveSnapshot } from "../lib/api";
import { useAuth } from "../auth";
import { errMsg, usePoll } from "./common";
import { Dialog, ConfirmDialog, TimeAgo } from "../ui";

/** A guest's snapshots: list, take, roll back, delete (editor; audited; needs VM.Snapshot). */
/** ``running`` hides the "include RAM" option for a stopped VM; leave it out when unknown. */
export default function Snapshots({ link, running }: { link: ProxmoxLink; running?: boolean }) {
  const { user } = useAuth();
  const editor = canEdit(user);
  const [rows, setRows] = useState<PveSnapshot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<{ snap: PveSnapshot; action: "rollback" | "delete" } | null>(null);
  const base = `/proxmox/${link.connection_id}/${encodeURIComponent(link.node)}/${link.kind}/${link.vmid}/snapshots`;
  const load = () =>
    api
      .get<PveSnapshot[]>(base)
      .then((r) => {
        setRows(r);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));
  usePoll(load, 15000, [base]);
  // Snapshot tasks run in Proxmox; look again shortly after starting one.
  const later = () => {
    setTimeout(load, 2000);
    setTimeout(load, 8000);
  };

  const run = async () => {
    if (!confirm) return;
    const { snap, action } = confirm;
    if (action === "rollback") await api.post(`${base}/${encodeURIComponent(snap.name)}/rollback`);
    else await api.del(`${base}/${encodeURIComponent(snap.name)}`);
    setConfirm(null);
    later();
  };

  return (
    <div className="glass panel scroll-x">
      <div className="panel-head">
        <h3>Snapshots</h3>
        <div className="grow" />
        {editor && (
          <button onClick={() => setCreating(true)}>
            <Camera /> Take snapshot
          </button>
        )}
      </div>
      {error && <div className="error-text">{error}</div>}
      {rows && rows.length === 0 && <div className="subtle">No snapshots of this guest.</div>}
      {rows && rows.length > 0 && (
        <table className="list">
          <thead>
            <tr>
              <th>Name</th>
              <th>Taken</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.name}>
                <td>
                  <div className="strong">
                    {s.name}
                    {s.current && <span className="pill ml-6">current</span>}
                    {s.vmstate ? <span className="pill ml-6">with RAM</span> : null}
                  </div>
                  {s.description && <div className="faint fs-sm">{s.description}</div>}
                </td>
                <td className="subtle nowrap">{s.snaptime ? <TimeAgo iso={new Date(s.snaptime * 1000).toISOString()} /> : ""}</td>
                <td className="text-right nowrap">
                  {editor && (
                    <>
                      <button className="ghost" onClick={() => setConfirm({ snap: s, action: "rollback" })}>
                        <History /> Roll back
                      </button>
                      <button
                        className="ghost icon"
                        title="Delete"
                        aria-label={`Delete snapshot ${s.name}`}
                        onClick={() => setConfirm({ snap: s, action: "delete" })}
                      >
                        <Trash2 />
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && (
        <SnapshotDialog
          base={base}
          kind={link.kind}
          running={running}
          onClose={() => setCreating(false)}
          onStarted={() => {
            setCreating(false);
            later();
          }}
        />
      )}
      {confirm && (
        <ConfirmDialog
          title={confirm.action === "rollback" ? "Roll back" : "Delete snapshot"}
          confirmLabel={confirm.action === "rollback" ? "Roll back" : "Delete"}
          onClose={() => setConfirm(null)}
          onConfirm={run}
        >
          {confirm.action === "rollback" ? (
            <>
              Roll the guest back to <strong>{confirm.snap.name}</strong>? Everything since that snapshot is lost
              {running && !confirm.snap.vmstate ? ", and the guest stops" : ""}.
            </>
          ) : (
            <>
              Delete the snapshot <strong>{confirm.snap.name}</strong>? The guest keeps running as it is now.
            </>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

function SnapshotDialog({
  base,
  kind,
  running,
  onClose,
  onStarted,
}: {
  base: string;
  kind: string;
  running?: boolean;
  onClose: () => void;
  onStarted: () => void;
}) {
  const stamp = new Date()
    .toISOString()
    .slice(0, 16)
    .replace(/[-:T]/g, "")
    .replace(/^(\d{8})(\d{4})$/, "$1_$2");
  const [f, setF] = useState({ name: `hub_${stamp}`, description: "", vmstate: false });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(f.name);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(base, { ...f, description: f.description || null });
      onStarted();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Take snapshot" onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field full">
            Name
            <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus />
            <span className="field-help">Starts with a letter; letters, digits, - and _ only.</span>
          </label>
          <label className="field full">
            Description
            <input
              value={f.description}
              placeholder="Before upgrading to 2.0"
              onChange={(e) => setF({ ...f, description: e.target.value })}
            />
          </label>
          {kind === "qemu" && running !== false && (
            <label className="check full">
              <input type="checkbox" checked={f.vmstate} onChange={(e) => setF({ ...f, vmstate: e.target.checked })} /> Include RAM, so
              rolling back resumes the running VM
            </label>
          )}
        </div>
        <div className="faint fs-sm">
          The guest's storage must support snapshots (ZFS, LVM-thin, Ceph, qcow2). The API token needs VM.Snapshot.
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || busy} onClick={go}>
            Take snapshot
          </button>
        </div>
      </div>
    </Dialog>
  );
}
