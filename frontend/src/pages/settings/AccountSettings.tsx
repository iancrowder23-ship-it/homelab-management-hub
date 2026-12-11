import { useEffect, useState } from "react";
import { api, isAdmin } from "../../lib/api";
import { timeAgo } from "../../lib/format";
import { useAuth } from "../../auth";
import { errMsg } from "../../components/common";
import { downloadRecoveryKey } from "../AuthScreen";

export default function AccountSettings() {
  const { user, refresh } = useAuth();
  const [pw, setPw] = useState({ current_password: "", new_password: "" });
  const [reset, setReset] = useState({ password: "", code: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const changePassword = async () => {
    setError(null);
    try { await api.post("/auth/password", pw); setPw({ current_password: "", new_password: "" }); setMsg("Password changed. Other sessions were signed out."); }
    catch (e) { setError(errMsg(e)); }
  };
  const resetTotp = async () => {
    setError(null);
    try { await api.post("/auth/totp/reset", reset); await refresh(); }
    catch (e) { setError(errMsg(e)); }
  };

  return (
    <div className="glass panel">
      <h3 style={{ marginBottom: 12 }}>Signed in as {user?.username}</h3>
      <div className="form-grid">
        <div className="stack">
          <h3>Change password</h3>
          <label className="field">Current password<input type="password" autoComplete="current-password" value={pw.current_password} onChange={(e) => setPw({ ...pw, current_password: e.target.value })} /></label>
          <label className="field">New password (10+)<input type="password" autoComplete="new-password" value={pw.new_password} onChange={(e) => setPw({ ...pw, new_password: e.target.value })} /></label>
          <div><button className="primary" onClick={changePassword} disabled={!pw.current_password || pw.new_password.length < 10}>Change password</button></div>
        </div>
        <div className="stack">
          <h3>Move 2FA to a new phone</h3>
          <div className="subtle" style={{ fontSize: 13 }}>Confirm with your password and a current code; you'll scan a new QR code next.</div>
          <label className="field">Password<input type="password" value={reset.password} onChange={(e) => setReset({ ...reset, password: e.target.value })} /></label>
          <label className="field">Current code<input inputMode="numeric" maxLength={6} value={reset.code} onChange={(e) => setReset({ ...reset, code: e.target.value.replace(/\D/g, "") })} /></label>
          <div><button onClick={resetTotp} disabled={!reset.password || reset.code.length !== 6}>Re-enrol 2FA</button></div>
        </div>
      </div>
      {msg && <div className="subtle" style={{ marginTop: 12 }}>{msg}</div>}
      {error && <div className="error-text" style={{ marginTop: 12 }}>{error}</div>}
      <SessionsSection />
      {isAdmin(user) && <RecoveryKeySection />}
    </div>
  );
}

/** Recent sign-ins (time and IP) and "sign out everywhere else". */
function SessionsSection() {
  const [rows, setRows] = useState<{ at: string; ip: string | null }[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api.get<{ at: string; ip: string | null }[]>("/auth/sign-ins?limit=5").then(setRows).catch((e) => setError(errMsg(e)));
  useEffect(() => { load(); }, []);
  const revoke = async () => {
    setError(null);
    try {
      await api.post("/auth/sessions/revoke");
      setMsg("Every other browser and device is signed out. This one stays signed in.");
    } catch (e) { setError(errMsg(e)); }
  };
  // The newest entry is usually this session; the one before it is the "last sign-in" people look for.
  const previous = rows && rows.length > 1 ? rows[1] : null;
  return (
    <div className="stack" style={{ marginTop: 24, paddingTop: 16, borderTop: "1px solid var(--hairline)" }}>
      <h3>Sessions</h3>
      {rows && rows.length > 0 && (
        <div className="subtle" style={{ fontSize: 13 }}>
          Signed in {timeAgo(rows[0].at)}{rows[0].ip ? ` from ${rows[0].ip}` : ""}.
          {previous && <> Previous sign-in {new Date(previous.at).toLocaleString()}{previous.ip ? ` from ${previous.ip}` : ""}.</>}
        </div>
      )}
      {rows && rows.length > 2 && (
        <table className="list" style={{ maxWidth: 480 }}>
          <thead><tr><th>Sign-in</th><th>IP</th></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}><td title={new Date(r.at).toLocaleString()}>{new Date(r.at).toLocaleString()}</td><td className="subtle">{r.ip ?? "—"}</td></tr>)}</tbody>
        </table>
      )}
      <div className="row">
        <button onClick={revoke}>Sign out everywhere else</button>
        <span className="faint" style={{ fontSize: 12 }}>Ends every session except this one, for example after using a shared computer.</span>
      </div>
      {msg && <div className="subtle">{msg}</div>}
      {error && <div className="error-text">{error}</div>}
    </div>
  );
}

function RecoveryKeySection() {
  const [f, setF] = useState({ password: "", code: "" });
  const [key, setKey] = useState<{ value: string; rotated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (rotate: boolean) => {
    if (rotate && !confirm("Rotate the recovery key? Every secret is re-encrypted with a new key and the old key stops working for this hub. Backups made before now still need the old key.")) return;
    setError(null);
    setBusy(true);
    try {
      const r = await api.post<{ recovery_key: string }>(rotate ? "/auth/recovery-key/rotate" : "/auth/recovery-key", f);
      setKey({ value: r.recovery_key, rotated: rotate });
      setF({ password: "", code: "" });
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const ok = !!f.password && f.code.length === 6 && !busy;
  return (
    <div className="stack" style={{ marginTop: 24, paddingTop: 16, borderTop: "1px solid var(--hairline)" }}>
      <h3>Recovery key</h3>
      <div className="subtle" style={{ fontSize: 13 }}>Decrypts the vault, 2FA secrets, API keys and Proxmox credentials. Showing or rotating it is recorded in the audit log.</div>
      {key ? (
        <div className="stack">
          {key.rotated && <div style={{ fontWeight: 600 }}>New recovery key. Save it now; the previous key no longer works for this hub.</div>}
          <code style={{ display: "block", padding: 12, borderRadius: 10, background: "var(--fill)", wordBreak: "break-all" }}>{key.value}</code>
          <div className="row">
            <button onClick={() => downloadRecoveryKey(key.value)}>Download .txt</button>
            <button onClick={() => setKey(null)}>Hide</button>
          </div>
        </div>
      ) : (
        <div className="form-grid">
          <label className="field">Password<input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
          <label className="field">Current 2FA code<input inputMode="numeric" maxLength={6} value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, "") })} /></label>
          <div className="row full">
            <button onClick={() => run(false)} disabled={!ok}>Show recovery key</button>
            <button onClick={() => run(true)} disabled={!ok}>Rotate key…</button>
          </div>
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
    </div>
  );
}

