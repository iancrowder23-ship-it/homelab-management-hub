import { useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { Pencil, Plus } from "lucide-react";
import { api, isAdmin, type Appearance, type PveConnection, type Role, type User } from "../lib/api";
import { timeAgo } from "../lib/format";
import { useAuth } from "../auth";
import { WALLPAPERS, useTheme } from "../theme";
import { Modal, errMsg } from "../components/common";
import { downloadRecoveryKey } from "./AuthScreen";
import NotificationSettings from "../components/NotificationSettings";
import BackupSettings from "../components/BackupSettings";
import IntegrationsSettings from "../components/IntegrationsSettings";

// --- appearance ----------------------------------------------------------------

function AppearanceSettings() {
  const { user } = useAuth();
  const { appearance, preview, reload } = useTheme();
  const [saved, setSaved] = useState(false);
  const admin = isAdmin(user);
  const set = <K extends keyof Appearance>(k: K, v: Appearance[K]) => preview({ [k]: v } as Partial<Appearance>);

  const save = async () => {
    await api.put("/settings/appearance", appearance);
    await reload();
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  const presetWallpaper = WALLPAPERS.includes(appearance.wallpaper);

  return (
    <div className="glass panel">
      <div className="panel-head"><h3>Appearance</h3><span className="faint" style={{ fontSize: 12 }}>Applies to everyone{admin ? "" : " · admins only"}</span></div>
      <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <label className="field">Title<input value={appearance.title} onChange={(e) => set("title", e.target.value)} /></label>
          <label className="field">
            Theme
            <div className="segmented">
              {(["auto", "light", "dark"] as const).map((t) => (
                <button type="button" key={t} className={appearance.theme === t ? "on" : ""} onClick={() => set("theme", t)}>{t[0].toUpperCase() + t.slice(1)}</button>
              ))}
            </div>
          </label>
          <label className="field">
            Accent
            <div className="row">
              <input type="color" value={appearance.accent} onChange={(e) => set("accent", e.target.value)} />
              {["#0a84ff", "#5e5ce6", "#bf5af2", "#ff375f", "#ff9f0a", "#30d158", "#64d2ff"].map((c) => (
                <button type="button" key={c} onClick={() => set("accent", c)} style={{ width: 22, height: 22, padding: 0, borderRadius: 99, background: c }} aria-label={c} />
              ))}
            </div>
          </label>
          <label className="field">
            Wallpaper
            <select value={presetWallpaper ? appearance.wallpaper : "custom"} onChange={(e) => set("wallpaper", e.target.value === "custom" ? "" : e.target.value)}>
              {WALLPAPERS.map((w) => <option key={w} value={w}>{w[0].toUpperCase() + w.slice(1)}</option>)}
              <option value="custom">Image URL…</option>
            </select>
            {!presetWallpaper && <input value={appearance.wallpaper} placeholder="https://…/wallpaper.jpg" onChange={(e) => set("wallpaper", e.target.value)} />}
          </label>
          <label className="field">
            Glass blur · {appearance.glass_blur}px
            <input type="range" min={0} max={60} value={appearance.glass_blur} onChange={(e) => set("glass_blur", Number(e.target.value))} />
          </label>
          <label className="field">
            Glass opacity · {Math.round(appearance.glass_opacity * 100)}%
            <input type="range" min={0.1} max={0.95} step={0.05} value={appearance.glass_opacity} onChange={(e) => set("glass_opacity", Number(e.target.value))} />
          </label>
          <label className="field">
            Card density
            <div className="segmented">
              {(["comfortable", "compact"] as const).map((t) => (
                <button type="button" key={t} className={appearance.card_style === t ? "on" : ""} onClick={() => set("card_style", t)}>{t[0].toUpperCase() + t.slice(1)}</button>
              ))}
            </div>
          </label>
          <label className="check" style={{ alignSelf: "end" }}>
            <input type="checkbox" checked={appearance.show_descriptions} onChange={(e) => set("show_descriptions", e.target.checked)} /> Show descriptions on cards
          </label>
        </div>
        {admin && (
          <div className="row end" style={{ marginTop: 16 }}>
            {saved && <span className="subtle">Saved</span>}
            <button onClick={reload}>Revert</button>
            <button className="primary" onClick={save}>Save</button>
          </div>
        )}
      </fieldset>
    </div>
  );
}

// --- proxmox connections ------------------------------------------------------------

function ConnectionEditor({ conn, onClose, onSaved }: { conn?: PveConnection; onClose: () => void; onSaved: () => void }) {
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
      const saved = conn ? await api.put<PveConnection>(`/proxmox/connections/${conn.id}`, body) : await api.post<PveConnection>("/proxmox/connections", body);
      const r = await api.post<{ ok: boolean; error?: string; version?: { version: string } }>(`/proxmox/connections/${saved.id}/test`);
      if (r.ok) onSaved();
      else { setTest(`Saved, but the connection test failed: ${r.error}`); }
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (!conn || !confirm(`Remove connection ${conn.name}? Services linked to its guests lose the link.`)) return;
    await api.del(`/proxmox/connections/${conn.id}`);
    onSaved();
  };

  return (
    <Modal title={conn ? `Edit ${conn.name}` : "Add Proxmox connection"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">Name<input value={f.name} onChange={(e) => set("name", e.target.value)} /></label>
          <label className="field">API URL<input value={f.base_url} onChange={(e) => set("base_url", e.target.value)} placeholder="https://10.0.0.2:8006" /></label>
          <label className="field full">
            Authentication
            <div className="segmented">
              <button type="button" className={f.auth_mode === "token" ? "on" : ""} onClick={() => set("auth_mode", "token")}>API token</button>
              <button type="button" className={f.auth_mode === "password" ? "on" : ""} onClick={() => set("auth_mode", "password")}>User + password</button>
            </div>
            <span className="field-help">
              {f.auth_mode === "token"
                ? "Recommended. Datacenter → Permissions → API Tokens. Give the token PVEVMAdmin (or PVEAuditor for read-only) on /. Console access may need password auth on some PVE versions."
                : "Uses a login ticket. Needed for the web console on PVE versions that reject API tokens for it. Use a dedicated user, e.g. hub@pve."}
            </span>
          </label>
          {f.auth_mode === "token" ? (
            <label className="field full">Token ID<input value={f.token_id} onChange={(e) => set("token_id", e.target.value)} placeholder="root@pam!hub" /></label>
          ) : (
            <label className="field full">Username<input value={f.username} onChange={(e) => set("username", e.target.value)} placeholder="hub@pve" /></label>
          )}
          <label className="field full">
            {f.auth_mode === "token" ? "Token secret" : "Password"}
            <input type="password" autoComplete="new-password" value={f.secret} onChange={(e) => set("secret", e.target.value)} placeholder={conn ? "Leave blank to keep the stored secret" : ""} />
          </label>
          <label className="check full"><input type="checkbox" checked={f.verify_tls} onChange={(e) => set("verify_tls", e.target.checked)} /> Verify TLS certificate (leave off for Proxmox's default self-signed cert)</label>
        </div>
        {error && <div className="error-text">{error}</div>}
        {test && <div className="error-text">{test}</div>}
        <div className="row">
          {conn && <button className="danger" onClick={remove}>Remove</button>}
          <div style={{ flex: 1 }} />
          <button onClick={test ? onSaved : onClose}>{test ? "Close" : "Cancel"}</button>
          <button className="primary" onClick={save}>Save & test</button>
        </div>
      </div>
    </Modal>
  );
}

function ProxmoxSettings() {
  const [conns, setConns] = useState<PveConnection[]>([]);
  const [modal, setModal] = useState<{ conn?: PveConnection } | null>(null);
  const load = () => api.get<PveConnection[]>("/proxmox/connections").then(setConns);
  useEffect(() => { load(); }, []);
  return (
    <div className="glass panel">
      <div className="panel-head"><h3>Proxmox connections</h3><div className="grow" /><button onClick={() => setModal({})}><Plus /> Add</button></div>
      {conns.length === 0 && <div className="subtle">Add your Proxmox host to see containers and VMs, power them and open consoles.</div>}
      <table className="list"><tbody>
        {conns.map((c) => (
          <tr key={c.id}>
            <td style={{ fontWeight: 600 }}>{c.name}</td>
            <td className="subtle">{c.base_url}</td>
            <td className="subtle">{c.auth_mode === "token" ? c.token_id : c.username}</td>
            <td style={{ textAlign: "right" }}><button className="ghost icon" onClick={() => setModal({ conn: c })}><Pencil /></button></td>
          </tr>
        ))}
      </tbody></table>
      {modal && <ConnectionEditor conn={modal.conn} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />}
    </div>
  );
}

// --- users ----------------------------------------------------------------------

function UserEditor({ user, onClose, onSaved }: { user?: User; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ username: user?.username ?? "", display_name: user?.display_name ?? "", role: (user?.role ?? "viewer") as Role, password: "", is_active: user?.is_active ?? true });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    try {
      if (user) await api.patch(`/users/${user.id}`, { display_name: f.display_name || null, role: f.role, is_active: f.is_active, password: f.password || null });
      else await api.post("/users", { username: f.username, display_name: f.display_name || null, role: f.role, password: f.password });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const resetTotp = async () => {
    if (!user || !confirm(`Reset 2FA for ${user.username}? They will set it up again at next sign-in.`)) return;
    await api.patch(`/users/${user.id}`, { reset_totp: true });
    onSaved();
  };
  const remove = async () => {
    if (!user || !confirm(`Delete ${user.username}?`)) return;
    await api.del(`/users/${user.id}`);
    onSaved();
  };

  return (
    <Modal title={user ? `Edit ${user.username}` : "Add user"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">Username<input value={f.username} disabled={!!user} onChange={(e) => set("username", e.target.value)} /></label>
          <label className="field">Display name<input value={f.display_name} onChange={(e) => set("display_name", e.target.value)} /></label>
          <label className="field">
            Role
            <select value={f.role} onChange={(e) => set("role", e.target.value)}>
              <option value="viewer">Viewer — dashboard, docs, status</option>
              <option value="editor">Editor — + edit services, vault, power actions</option>
              <option value="admin">Admin — + users, Proxmox, consoles, settings</option>
            </select>
          </label>
          <label className="field">{user ? "New password (optional)" : "Initial password"}<input type="password" autoComplete="new-password" value={f.password} onChange={(e) => set("password", e.target.value)} /></label>
          {user && <label className="check full"><input type="checkbox" checked={f.is_active} onChange={(e) => set("is_active", e.target.checked)} /> Active</label>}
        </div>
        <div className="faint" style={{ fontSize: 12 }}>New users set up their authenticator app at first sign-in.</div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {user && <button className="danger" onClick={remove}>Delete</button>}
          {user?.totp_enabled && <button onClick={resetTotp}>Reset 2FA</button>}
          <div style={{ flex: 1 }} />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function UsersSettings() {
  const [users, setUsers] = useState<User[]>([]);
  const [modal, setModal] = useState<{ user?: User } | null>(null);
  const load = () => api.get<User[]>("/users").then(setUsers);
  useEffect(() => { load(); }, []);
  return (
    <div className="glass panel">
      <div className="panel-head"><h3>Users</h3><div className="grow" /><button onClick={() => setModal({})}><Plus /> Add user</button></div>
      <table className="list">
        <thead><tr><th>User</th><th>Role</th><th>2FA</th><th>Last sign-in</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} style={{ opacity: u.is_active ? 1 : 0.5 }}>
              <td><div style={{ fontWeight: 600 }}>{u.display_name || u.username}</div><div className="faint" style={{ fontSize: 12 }}>{u.username}</div></td>
              <td><span className="pill">{u.role}</span></td>
              <td>{u.totp_enabled ? "On" : <span className="faint">Pending</span>}</td>
              <td className="subtle">{timeAgo(u.last_login_at)}</td>
              <td style={{ textAlign: "right" }}><button className="ghost icon" onClick={() => setModal({ user: u })}><Pencil /></button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {modal && <UserEditor user={modal.user} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />}
    </div>
  );
}

// --- account ----------------------------------------------------------------------

function AccountSettings() {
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
      {isAdmin(user) && <RecoveryKeySection />}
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

// --- audit ------------------------------------------------------------------------

interface AuditRow { id: number; user: string | null; action: string; target: string | null; ip: string | null; created_at: string }

function AuditSettings() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  useEffect(() => { api.get<AuditRow[]>("/audit").then(setRows); }, []);
  return (
    <div className="glass panel" style={{ overflowX: "auto" }}>
      <h3 style={{ marginBottom: 12 }}>Audit log</h3>
      <table className="list">
        <thead><tr><th>When</th><th>User</th><th>Action</th><th>Target</th><th>IP</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="subtle" title={new Date(r.created_at).toLocaleString()}>{timeAgo(r.created_at)}</td>
              <td>{r.user ?? "—"}</td>
              <td><code>{r.action}</code></td>
              <td className="subtle">{r.target}</td>
              <td className="faint">{r.ip}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SettingsPage() {
  const { user } = useAuth();
  const admin = isAdmin(user);
  const tab = (to: string, label: string) => (
    <NavLink to={to} className={({ isActive }) => `btn ${isActive ? "primary" : "ghost"}`}>{label}</NavLink>
  );
  return (
    <div>
      <div className="page-head"><h1>Settings</h1></div>
      <div className="row" style={{ marginBottom: 16, flexWrap: "wrap" }}>
        {tab("appearance", "Appearance")}
        {tab("account", "Account")}
        {admin && tab("proxmox", "Proxmox")}
        {admin && tab("integrations", "Integrations")}
        {admin && tab("notifications", "Notifications")}
        {admin && tab("users", "Users")}
        {admin && tab("backup", "Backup")}
        {admin && tab("audit", "Audit log")}
      </div>
      <Routes>
        <Route index element={<Navigate to="appearance" replace />} />
        <Route path="appearance" element={<AppearanceSettings />} />
        <Route path="account" element={<AccountSettings />} />
        {admin && <Route path="proxmox" element={<ProxmoxSettings />} />}
        {admin && <Route path="integrations" element={<IntegrationsSettings />} />}
        {admin && <Route path="notifications" element={<NotificationSettings />} />}
        {admin && <Route path="users" element={<UsersSettings />} />}
        {admin && <Route path="backup" element={<BackupSettings />} />}
        {admin && <Route path="audit" element={<AuditSettings />} />}
      </Routes>
    </div>
  );
}
