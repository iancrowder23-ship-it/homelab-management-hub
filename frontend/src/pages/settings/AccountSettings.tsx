import { useEffect, useState } from "react";
import { KeyRound, Trash2 } from "lucide-react";
import { api, isAdmin, type Passkey } from "../../lib/api";
import { createPasskey, passkeysAvailable } from "../../lib/webauthn";
import { useAuth } from "../../auth";
import { errMsg } from "../../components/common";
import { downloadRecoveryKey } from "../AuthScreen";
import { MyNotifications } from "./NotificationSettings";
import { ConfirmDialog, useConfirm, TimeAgo, DateTime } from "../../ui";

export default function AccountSettings() {
  const { user, refresh } = useAuth();
  const [pw, setPw] = useState({ current_password: "", new_password: "" });
  const [reset, setReset] = useState({ password: "", code: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const changePassword = async () => {
    setError(null);
    try {
      await api.post("/auth/password", pw);
      setPw({ current_password: "", new_password: "" });
      setMsg("Password changed. Other sessions were signed out.");
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const resetTotp = async () => {
    setError(null);
    try {
      await api.post("/auth/totp/reset", reset);
      await refresh();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <div className="stack">
      <div className="glass panel">
        <h3 className="mb-12">Signed in as {user?.username}</h3>
        <div className="form-grid">
          <div className="stack">
            <h3>Change password</h3>
            <label className="field">
              Current password
              <input
                type="password"
                autoComplete="current-password"
                value={pw.current_password}
                onChange={(e) => setPw({ ...pw, current_password: e.target.value })}
              />
            </label>
            <label className="field">
              New password (10+)
              <input
                type="password"
                autoComplete="new-password"
                value={pw.new_password}
                onChange={(e) => setPw({ ...pw, new_password: e.target.value })}
              />
            </label>
            <div>
              <button className="primary" onClick={changePassword} disabled={!pw.current_password || pw.new_password.length < 10}>
                Change password
              </button>
            </div>
          </div>
          {user && !user.totp_enabled ? (
            <div className="stack">
              <h3>Two-factor authentication</h3>
              <div className="subtle fs-ui">
                An admin turned off the 2FA requirement for your account, so you sign in with just your password. Ask them to turn it back
                on if you want the extra protection.
              </div>
            </div>
          ) : (
            <div className="stack">
              <h3>Move 2FA to a new phone</h3>
              <div className="subtle fs-ui">Confirm with your password and a current code; you'll scan a new QR code next.</div>
              <label className="field">
                Password
                <input type="password" value={reset.password} onChange={(e) => setReset({ ...reset, password: e.target.value })} />
              </label>
              <label className="field">
                Current code
                <input
                  inputMode="numeric"
                  maxLength={6}
                  value={reset.code}
                  onChange={(e) => setReset({ ...reset, code: e.target.value.replace(/\D/g, "") })}
                />
              </label>
              <div>
                <button onClick={resetTotp} disabled={!reset.password || reset.code.length !== 6}>
                  Re-enrol 2FA
                </button>
              </div>
            </div>
          )}
        </div>
        {msg && <div className="subtle mt-12">{msg}</div>}
        {error && <div className="error-text mt-12">{error}</div>}
        {/* Adding a passkey needs a current 2FA code, and it only ever replaces that code. */}
        {user?.totp_enabled && <PasskeysSection />}
        <SessionsSection />
        {isAdmin(user) && <RecoveryKeySection />}
      </div>
      <MyNotifications />
    </div>
  );
}

interface DeviceSession {
  id: string;
  device: string;
  user_agent: string | null;
  ip: string | null;
  created_at: string;
  last_seen_at: string;
  current: boolean;
}

/** Signed-in browsers and devices; sign one out, or every one but this. */
function SessionsSection() {
  const confirm = useConfirm();
  const [rows, setRows] = useState<DeviceSession[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api
      .get<DeviceSession[]>("/auth/sessions")
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  useEffect(() => {
    load();
  }, []);
  const revokeOthers = async () => {
    setError(null);
    try {
      await api.post("/auth/sessions/revoke");
      setMsg("Every other browser and device is signed out. This one stays signed in.");
      load();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const signOut = async (s: DeviceSession) => {
    if (
      !(await confirm({
        title: `Sign out ${s.device}?`,
        message: "It has to sign in again with your password and code.",
        confirmLabel: "Sign out",
      }))
    )
      return;
    setError(null);
    try {
      await api.del(`/auth/sessions/${s.id}`);
      load();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div className="stack section-divider">
      <h3>Signed-in devices</h3>
      {rows && rows.length > 0 && (
        <div className="scroll-x">
          <table className="list">
            <thead>
              <tr>
                <th>Device</th>
                <th>IP</th>
                <th>Signed in</th>
                <th>Last active</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td title={s.user_agent ?? undefined}>
                    <span className="strong">{s.device}</span>
                    {s.current && <span className="pill ml-6">this device</span>}
                  </td>
                  <td className="subtle">{s.ip ?? "—"}</td>
                  <td className="subtle">
                    <DateTime iso={s.created_at} />
                  </td>
                  <td className="subtle">
                    <TimeAgo iso={s.last_seen_at} />
                  </td>
                  <td className="text-right">
                    {!s.current && (
                      <button className="ghost" onClick={() => signOut(s)}>
                        Sign out
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row">
        <button onClick={revokeOthers}>Sign out everywhere else</button>
        <span className="faint fs-sm">Ends every session except this one, for example after using a shared computer.</span>
      </div>
      {msg && <div className="subtle">{msg}</div>}
      {error && <div className="error-text">{error}</div>}
    </div>
  );
}

function RecoveryKeySection() {
  const confirm = useConfirm();
  const [f, setF] = useState({ password: "", code: "" });
  const [key, setKey] = useState<{ value: string; rotated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (rotate: boolean) => {
    if (
      rotate &&
      !(await confirm({
        title: "Rotate the recovery key?",
        message:
          "Every secret is re-encrypted with a new key and the old key stops working for this hub. Backups made before now still need the old key.",
        confirmLabel: "Rotate",
      }))
    )
      return;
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
    <div className="stack section-divider">
      <h3>Recovery key</h3>
      <div className="subtle fs-ui">
        Decrypts the vault, 2FA secrets, API keys and Proxmox credentials. Showing or rotating it is recorded in the audit log.
      </div>
      {key ? (
        <div className="stack">
          {key.rotated && <div className="strong">New recovery key. Save it now; the previous key no longer works for this hub.</div>}
          <code className="key-box">{key.value}</code>
          <div className="row">
            <button onClick={() => downloadRecoveryKey(key.value)}>Download .txt</button>
            <button onClick={() => setKey(null)}>Hide</button>
          </div>
        </div>
      ) : (
        <div className="form-grid">
          <label className="field">
            Password
            <input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          </label>
          <label className="field">
            Current 2FA code
            <input
              inputMode="numeric"
              maxLength={6}
              value={f.code}
              onChange={(e) => setF({ ...f, code: e.target.value.replace(/\D/g, "") })}
            />
          </label>
          <div className="row full">
            <button onClick={() => run(false)} disabled={!ok}>
              Show recovery key
            </button>
            <button onClick={() => run(true)} disabled={!ok}>
              Rotate key…
            </button>
          </div>
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
    </div>
  );
}

/** Passkeys: a faster second step at sign-in. TOTP stays required and keeps working. */
function PasskeysSection() {
  const [rows, setRows] = useState<Passkey[] | null>(null);
  const [adding, setAdding] = useState<{ name: string; code: string } | null>(null);
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const available = passkeysAvailable();
  const load = () =>
    api
      .get<Passkey[]>("/auth/passkeys")
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  useEffect(() => {
    load();
  }, []);

  const add = async () => {
    if (!adding) return;
    setError(null);
    setBusy(true);
    try {
      const options = await api.post<Record<string, unknown>>("/auth/passkeys/options");
      const credential = await createPasskey(options);
      await api.post("/auth/passkeys", { name: adding.name.trim(), code: adding.code, credential });
      setAdding(null);
      load();
    } catch (e) {
      setError(e instanceof DOMException && e.name === "NotAllowedError" ? "The passkey prompt was cancelled." : errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack section-divider">
      <h3>Passkeys</h3>
      <div className="subtle fs-ui">
        After your password, a passkey (Touch ID, Face ID, Windows Hello, a security key) can stand in for the 6-digit code. Your
        authenticator app stays set up and keeps working.
        {!available &&
          " Passkeys need the hub on HTTPS (for example through tailscale serve) or on localhost, in a browser that supports them."}
      </div>
      {rows && rows.length > 0 && (
        <table className="list">
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>
                  <KeyRound size={14} /> {p.name}
                </td>
                <td className="subtle fs-md">
                  added <TimeAgo iso={p.created_at} />
                  {p.last_used_at ? (
                    <>
                      {" "}
                      · last used <TimeAgo iso={p.last_used_at} />
                    </>
                  ) : (
                    " · not used yet"
                  )}
                </td>
                <td className="text-right">
                  <button
                    className="ghost icon danger"
                    aria-label="Remove passkey"
                    data-tip="Remove passkey"
                    onClick={() => setRemoving(p)}
                  >
                    <Trash2 />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {available && !adding && (
        <div>
          <button onClick={() => setAdding({ name: "", code: "" })}>
            <KeyRound /> Add a passkey
          </button>
        </div>
      )}
      {adding && (
        <div className="form-grid">
          <label className="field">
            Name
            <input
              value={adding.name}
              onChange={(e) => setAdding({ ...adding, name: e.target.value })}
              placeholder="MacBook Touch ID"
              maxLength={64}
              autoFocus
            />
          </label>
          <label className="field">
            Current 2FA code
            <input
              inputMode="numeric"
              maxLength={6}
              value={adding.code}
              onChange={(e) => setAdding({ ...adding, code: e.target.value.replace(/\D/g, "") })}
            />
          </label>
          <div className="row full">
            <button onClick={() => setAdding(null)}>Cancel</button>
            <button className="primary" disabled={busy || !adding.name.trim() || adding.code.length !== 6} onClick={add}>
              Continue
            </button>
          </div>
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          confirmLabel="Remove passkey"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await api.del(`/auth/passkeys/${removing.id}`);
            setRemoving(null);
            load();
          }}
        >
          You can still sign in with your 2FA code.
        </ConfirmDialog>
      )}
    </div>
  );
}
