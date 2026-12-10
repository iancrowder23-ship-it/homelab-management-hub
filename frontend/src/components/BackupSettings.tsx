import { useState } from "react";
import { Download, Upload } from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../auth";
import { errMsg } from "./common";

interface Inspect {
  created_at: string | null;
  schema: string;
  users: number;
  services: number;
  vault_items: number;
  monitors: number;
  needs_recovery_key: boolean;
}

function Reauth({ value, onChange }: { value: { password: string; code: string }; onChange: (v: { password: string; code: string }) => void }) {
  return (
    <>
      <label className="field">Your password<input type="password" autoComplete="current-password" value={value.password} onChange={(e) => onChange({ ...value, password: e.target.value })} /></label>
      <label className="field">Current 2FA code<input inputMode="numeric" maxLength={6} value={value.code} onChange={(e) => onChange({ ...value, code: e.target.value.replace(/\D/g, "") })} /></label>
    </>
  );
}

const ready = (r: { password: string; code: string }) => !!r.password && r.code.length === 6;

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export default function BackupSettings() {
  const { refresh } = useAuth();
  const [dl, setDl] = useState({ password: "", code: "", include_history: false });
  const [dlMsg, setDlMsg] = useState<string | null>(null);
  const [file, setFile] = useState<{ name: string; b64: string; info: Inspect } | null>(null);
  const [rs, setRs] = useState({ password: "", code: "", recovery_key: "" });
  const [rsMsg, setRsMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setDlMsg(null);
    setBusy(true);
    try {
      await api.download("/backup", dl);
      setDl({ ...dl, password: "", code: "" });
      setDlMsg("Backup downloaded.");
    } catch (e) { setDlMsg(errMsg(e)); }
    finally { setBusy(false); }
  };

  const pick = async (f: File | undefined) => {
    setFile(null);
    setRsMsg(null);
    if (!f) return;
    try {
      const b64 = await toBase64(f);
      const info = await api.post<Inspect>("/backup/inspect", { backup: b64 });
      setFile({ name: f.name, b64, info });
    } catch (e) { setRsMsg({ ok: false, text: errMsg(e) }); }
  };

  const restore = async () => {
    if (!file || !confirm("Replace everything in the hub (users, services, docs, vault, widgets, monitors, settings) with this backup?")) return;
    setRsMsg(null);
    setBusy(true);
    try {
      const r = await api.post<{ signed_in: boolean }>("/backup/restore", {
        password: rs.password, code: rs.code, backup: file.b64, recovery_key: rs.recovery_key || null,
      });
      setRs({ password: "", code: "", recovery_key: "" });
      setFile(null);
      setRsMsg({ ok: true, text: r.signed_in ? "Restored. Reloading…" : "Restored. Sign in with an account from the backup." });
      setTimeout(() => (r.signed_in ? location.reload() : refresh()), 1200);
    } catch (e) { setRsMsg({ ok: false, text: errMsg(e) }); }
    finally { setBusy(false); }
  };

  return (
    <div className="stack">
      <div className="glass panel">
        <h3 style={{ marginBottom: 6 }}>Download a backup</h3>
        <div className="subtle" style={{ fontSize: 13, marginBottom: 12 }}>
          Everything in the hub as one file. Secrets stay encrypted: restoring them needs the recovery key that is active now, so keep the two together.
        </div>
        <div className="form-grid">
          <Reauth value={dl} onChange={(v) => setDl({ ...dl, ...v })} />
          <label className="check full"><input type="checkbox" checked={dl.include_history} onChange={(e) => setDl({ ...dl, include_history: e.target.checked })} /> Include monitor history (last 7 days)</label>
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button className="primary" disabled={busy || !ready(dl)} onClick={download}><Download /> Download backup</button>
          {dlMsg && <span className="subtle">{dlMsg}</span>}
        </div>
      </div>

      <div className="glass panel">
        <h3 style={{ marginBottom: 6 }}>Restore</h3>
        <div className="subtle" style={{ fontSize: 13, marginBottom: 12 }}>Replaces all hub data with the backup. Docker volumes and Proxmox are not touched.</div>
        <label className="btn" style={{ alignSelf: "flex-start", display: "inline-flex" }}>
          <Upload /> Choose backup file…
          <input type="file" accept=".gz,.json,application/gzip,application/json" style={{ display: "none" }} onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        {file && (
          <div className="stack" style={{ marginTop: 14 }}>
            <div className="subtle" style={{ fontSize: 13 }}>
              <strong>{file.name}</strong> · made {file.info.created_at ? new Date(file.info.created_at).toLocaleString() : "at an unknown time"} ·{" "}
              {file.info.users} users, {file.info.services} services, {file.info.vault_items} vault items, {file.info.monitors} monitors
            </div>
            <div className="form-grid">
              {file.info.needs_recovery_key && (
                <label className="field full">
                  Recovery key of that backup
                  <input value={rs.recovery_key} onChange={(e) => setRs({ ...rs, recovery_key: e.target.value.trim() })} placeholder="44 characters" />
                  <span className="field-help">It was made with a different recovery key (another server, or before a key rotation). Its secrets are re-encrypted with the current key.</span>
                </label>
              )}
              <Reauth value={rs} onChange={(v) => setRs({ ...rs, ...v })} />
            </div>
            <div><button className="danger" disabled={busy || !ready(rs) || (file.info.needs_recovery_key && !rs.recovery_key)} onClick={restore}>Restore this backup</button></div>
          </div>
        )}
        {rsMsg && <div className={rsMsg.ok ? "subtle" : "error-text"} style={{ marginTop: 12 }}>{rsMsg.text}</div>}
      </div>
    </div>
  );
}
