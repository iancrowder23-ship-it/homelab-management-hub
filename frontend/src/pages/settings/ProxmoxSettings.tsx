import { useState } from "react";
import { Pencil, Plus, Server, Terminal } from "lucide-react";
import { api, type PveConnection } from "../../lib/api";
import { errMsg } from "../../components/common";
import { Dialog, useConfirm, ErrorState, Skeleton, EmptyState, useToast } from "../../ui";
import { useApi } from "../../lib/hooks";
import { CommandAccessDialog } from "../../components/CommandAccess";

function ConnectionEditor({ conn, onClose, onSaved }: { conn?: PveConnection; onClose: () => void; onSaved: () => void }) {
  const confirm = useConfirm();
  const [f, setF] = useState({
    name: conn?.name ?? "pve",
    base_url: conn?.base_url ?? "https://",
    auth_mode: conn?.auth_mode ?? "token",
    token_id: conn?.token_id ?? "",
    username: conn?.username ?? "",
    secret: "",
    verify_tls: conn?.verify_tls ?? false,
  });
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    try {
      const body = { ...f, secret: f.secret || null, token_id: f.token_id || null, username: f.username || null };
      const saved = conn
        ? await api.put<PveConnection>(`/proxmox/connections/${conn.id}`, body)
        : await api.post<PveConnection>("/proxmox/connections", body);
      const r = await api.post<{ ok: boolean; error?: string; version?: { version: string } }>(`/proxmox/connections/${saved.id}/test`);
      if (r.ok) onSaved();
      else {
        setTest(`Saved, but the connection test failed: ${r.error}`);
      }
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (
      !conn ||
      !(await confirm({ title: `Remove ${conn.name}?`, message: "Services linked to its guests lose the link.", confirmLabel: "Remove" }))
    )
      return;
    try {
      await api.del(`/proxmox/connections/${conn.id}`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={conn ? `Edit ${conn.name}` : "Add Proxmox connection"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Name
            <input value={f.name} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label className="field">
            API URL
            <input value={f.base_url} onChange={(e) => set("base_url", e.target.value)} placeholder="https://10.0.0.2:8006" />
          </label>
          <label className="field full">
            Authentication
            <div className="segmented">
              <button type="button" className={f.auth_mode === "token" ? "on" : ""} onClick={() => set("auth_mode", "token")}>
                API token
              </button>
              <button type="button" className={f.auth_mode === "password" ? "on" : ""} onClick={() => set("auth_mode", "password")}>
                User + password
              </button>
            </div>
            <span className="field-help">
              {f.auth_mode === "token"
                ? "Recommended. Datacenter → Permissions → API Tokens. Give the token PVEVMAdmin (or PVEAuditor for read-only) on /. Console access may need password auth on some PVE versions."
                : "Uses a login ticket. Needed for the web console on PVE versions that reject API tokens for it. Use a dedicated user, e.g. hub@pve."}
            </span>
          </label>
          {f.auth_mode === "token" ? (
            <label className="field full">
              Token ID
              <input value={f.token_id} onChange={(e) => set("token_id", e.target.value)} placeholder="root@pam!hub" />
            </label>
          ) : (
            <label className="field full">
              Username
              <input value={f.username} onChange={(e) => set("username", e.target.value)} placeholder="hub@pve" />
            </label>
          )}
          <label className="field full">
            {f.auth_mode === "token" ? "Token secret" : "Password"}
            <input
              type="password"
              autoComplete="new-password"
              value={f.secret}
              onChange={(e) => set("secret", e.target.value)}
              placeholder={conn ? "Leave blank to keep the stored secret" : ""}
            />
          </label>
          <label className="check full">
            <input type="checkbox" checked={f.verify_tls} onChange={(e) => set("verify_tls", e.target.checked)} /> Verify TLS certificate
            (leave off for Proxmox's default self-signed cert)
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        {test && <div className="error-text">{test}</div>}
        <div className="row">
          {conn && (
            <button className="danger" onClick={remove}>
              Remove
            </button>
          )}
          <div className="grow" />
          <button onClick={test ? onSaved : onClose}>{test ? "Close" : "Cancel"}</button>
          <button className="primary" onClick={save}>
            Save & test
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export default function ProxmoxSettings() {
  const { data: conns, error, reload: load } = useApi<PveConnection[]>("/proxmox/connections");
  const [modal, setModal] = useState<{ conn?: PveConnection } | null>(null);
  const [access, setAccess] = useState<PveConnection | null>(null);
  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>Proxmox connections</h3>
          <div className="grow" />
          <button onClick={() => setModal({})}>
            <Plus /> Add
          </button>
        </div>
        {error && <ErrorState inline error={error} onRetry={load} />}
        {!conns && !error && <Skeleton lines={2} />}
        {conns?.length === 0 && (
          <EmptyState
            icon={<Server />}
            title="No connections yet"
            action={
              <button className="primary" onClick={() => setModal({})}>
                <Plus /> Add a connection
              </button>
            }
          >
            Add your Proxmox host to see containers and VMs, power them and open consoles.
          </EmptyState>
        )}
        <table className="list">
          <tbody>
            {(conns ?? []).map((c) => (
              <tr key={c.id}>
                <td className="strong">{c.name}</td>
                <td className="subtle">{c.base_url}</td>
                <td className="subtle">{c.auth_mode === "token" ? c.token_id : c.username}</td>
                <td className="text-right nowrap">
                  <button className={c.ssh_enabled ? "ghost" : ""} onClick={() => setAccess(c)}>
                    <Terminal /> {c.ssh_enabled ? "Command access on" : "Set up command access"}
                  </button>
                  <button className="ghost icon" aria-label={`Edit ${c.name}`} data-tip="Edit" onClick={() => setModal({ conn: c })}>
                    <Pencil />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {access && (
          <CommandAccessDialog
            conn={access}
            onClose={() => {
              setAccess(null);
              load();
            }}
          />
        )}
        {modal && (
          <ConnectionEditor
            conn={modal.conn}
            onClose={() => setModal(null)}
            onSaved={() => {
              setModal(null);
              load();
            }}
          />
        )}
      </div>
      <HealthSettingsPanel />
    </div>
  );
}

interface HealthSettings {
  backup_stale_days: number;
  pool_warn_percent: number;
  notify: boolean;
}

/** When backups count as too old, when pools count as too full, and whether to send alerts. */
function HealthSettingsPanel() {
  const toast = useToast();
  const { data } = useApi<HealthSettings>("/proxmox/health-settings");
  const [f, setF] = useState<HealthSettings | null>(null);
  const v = f ?? data;
  if (!v) return null;
  const save = async () => {
    try {
      setF(await api.put<HealthSettings>("/proxmox/health-settings", v));
      toast.success("Saved");
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <div className="glass panel">
      <h3 className="mb-8">Health checks</h3>
      <div className="subtle fs-ui mb-10">
        Every 15 minutes the hub looks at backups, disks and ZFS pools on each connection, and every 12 hours at container image updates. It
        only reads; nothing on the host is changed.
      </div>
      <div className="form-grid">
        <label className="field">
          Backup is too old after (days)
          <input
            type="number"
            min={1}
            max={365}
            value={v.backup_stale_days}
            onChange={(e) => setF({ ...v, backup_stale_days: Number(e.target.value) })}
          />
        </label>
        <label className="field">
          Warn when a ZFS pool is fuller than (%)
          <input
            type="number"
            min={50}
            max={99}
            value={v.pool_warn_percent}
            onChange={(e) => setF({ ...v, pool_warn_percent: Number(e.target.value) })}
          />
        </label>
        <label className="check full">
          <input type="checkbox" checked={v.notify} onChange={(e) => setF({ ...v, notify: e.target.checked })} /> Send a
          &ldquo;Health&rdquo; notification when something new needs a look (failed backup, disk problem, pool filling up, new image or
          warranty ending)
        </label>
      </div>
      <div className="row end mt-12">
        <button className="primary" disabled={!f} onClick={save}>
          Save
        </button>
      </div>
    </div>
  );
}
