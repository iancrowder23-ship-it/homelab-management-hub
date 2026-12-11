import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { QRCodeSVG } from "qrcode.react";
import { KeyRound } from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../auth";
import { usePageTitle } from "../lib/title";
import { errMsg } from "../components/common";
import { copyText } from "../components/VaultPanel";
import { passkeysAvailable, getPasskey } from "../lib/webauthn";

function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  const { expired } = useAuth();
  usePageTitle(title);
  return (
    <div className="auth-wrap">
      <main className="auth-card glass">
        <img className="logo" src="/favicon.svg" alt="" />
        <h1>{title}</h1>
        {subtitle && <p className="subtle mt-6">{subtitle}</p>}
        {expired && (
          <div className="banner warn mt-12" role="status">
            Your session ended. Sign in again to pick up where you left off.
          </div>
        )}
        <div className="mt-18">{children}</div>
      </main>
    </div>
  );
}

function useSubmit(fn: () => Promise<void>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, onSubmit };
}

export function downloadRecoveryKey(key: string) {
  const text = `Homelab Hub recovery key\n\n${key}\n\nThis key decrypts the vault, 2FA secrets, API keys and Proxmox credentials.\nKeep it somewhere safe outside the hub (a password manager).\n`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = "homelab-hub-recovery-key.txt";
  a.click();
  URL.revokeObjectURL(a.href);
}

/** First-visit step 1: show the generated vault key and make the admin save it. */
function RecoveryKeyStep({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api
      .get<{ recovery_key: string }>("/auth/setup/recovery-key")
      .then((r) => setKey(r.recovery_key))
      .catch((e) => setError(errMsg(e)));
  }, []);

  return (
    <Card
      title="Welcome"
      subtitle="Step 1 of 3 · Your hub generated its own database password and encryption keys. Save this recovery key: it is the only way to restore vault secrets if you rebuild the server."
    >
      {error && <div className="error-text">{error}</div>}
      {key && (
        <div className="stack text-left">
          <code className="key-box fs-base">{key}</code>
          <div className="row">
            <button
              type="button"
              onClick={async () => {
                await copyText(key);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button type="button" onClick={() => downloadRecoveryKey(key)}>
              Download .txt
            </button>
          </div>
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved the recovery key somewhere safe
          </label>
          <button className="primary" disabled={!saved} onClick={onDone}>
            Continue
          </button>
          <div className="faint fs-sm">Admins can show it again later in Settings → Account.</div>
        </div>
      )}
    </Card>
  );
}

function Setup() {
  const [keyDone, setKeyDone] = useState(false);
  return keyDone ? <AdminStep /> : <RecoveryKeyStep onDone={() => setKeyDone(true)} />;
}

function AdminStep() {
  const { status, refresh } = useAuth();
  const [f, setF] = useState({ username: "", display_name: "", password: "", confirm: "", setup_token: "" });
  const { error, busy, onSubmit } = useSubmit(async () => {
    if (f.password !== f.confirm) throw new Error("passwords do not match");
    await api.post("/auth/setup", {
      username: f.username,
      display_name: f.display_name || null,
      password: f.password,
      setup_token: f.setup_token || null,
    });
    await refresh();
  });
  return (
    <Card title="Create your admin account" subtitle="Step 2 of 3 · Next you will set up two-factor authentication.">
      <form className="stack" onSubmit={onSubmit}>
        <label className="field">
          Username
          <input value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoFocus autoComplete="username" />
        </label>
        <label className="field">
          Display name
          <input value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} />
        </label>
        <label className="field">
          Password (10+ characters)
          <input
            type="password"
            value={f.password}
            onChange={(e) => setF({ ...f, password: e.target.value })}
            autoComplete="new-password"
          />
        </label>
        <label className="field">
          Confirm password
          <input type="password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} autoComplete="new-password" />
        </label>
        {status?.setup_token_required && (
          <label className="field">
            Setup token
            <input value={f.setup_token} onChange={(e) => setF({ ...f, setup_token: e.target.value })} />
          </label>
        )}
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy}>
          Create admin
        </button>
      </form>
    </Card>
  );
}

function Login() {
  const { refresh } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const { error, busy, onSubmit } = useSubmit(async () => {
    const r = await api.post<{ next: string; passkey?: boolean }>("/auth/login", { username, password });
    // Remembered for the next step, which can then offer "Use a passkey".
    sessionStorage.setItem("hub:passkey", r.passkey ? "1" : "");
    await refresh();
  });
  return (
    <Card title="Sign in">
      <form className="stack" onSubmit={onSubmit}>
        <label className="field">
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" />
        </label>
        <label className="field">
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy}>
          Continue
        </button>
      </form>
    </Card>
  );
}

function CodeField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <input
      className="code-input"
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={6}
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, ""))}
      placeholder="000000"
    />
  );
}

function Totp() {
  const { refresh, logout } = useAuth();
  const [code, setCode] = useState("");
  const { error, busy, onSubmit } = useSubmit(async () => {
    await api.post("/auth/login/totp", { code });
    await refresh();
  });
  const offerPasskey = passkeysAvailable() && sessionStorage.getItem("hub:passkey") === "1";
  const [pkError, setPkError] = useState<string | null>(null);
  const withPasskey = async () => {
    setPkError(null);
    try {
      const options = await api.post<Record<string, unknown>>("/auth/login/passkey/options");
      await api.post("/auth/login/passkey", { credential: await getPasskey(options) });
      await refresh();
    } catch (e) {
      setPkError(e instanceof DOMException && e.name === "NotAllowedError" ? "The passkey prompt was cancelled." : errMsg(e));
    }
  };
  return (
    <Card title="Two-factor authentication" subtitle="Enter the 6-digit code from your authenticator app.">
      <form className="stack" onSubmit={onSubmit}>
        <CodeField value={code} onChange={setCode} />
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy || code.length !== 6}>
          Verify
        </button>
        {offerPasskey && (
          <button type="button" onClick={withPasskey} disabled={busy}>
            <KeyRound /> Use a passkey
          </button>
        )}
        {pkError && <div className="error-text">{pkError}</div>}
        <button type="button" className="ghost" onClick={logout}>
          Use a different account
        </button>
      </form>
    </Card>
  );
}

function Enroll() {
  const { refresh, logout } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    // Only once: each call generates a new secret (StrictMode runs effects twice in dev).
    if (started.current) return;
    started.current = true;
    api
      .post<{ secret: string; otpauth_uri: string }>("/auth/totp/setup")
      .then(setSetup)
      .catch((e) => setLoadError(errMsg(e)));
  }, []);

  const { error, busy, onSubmit } = useSubmit(async () => {
    await api.post("/auth/totp/enable", { code });
    await refresh();
  });

  return (
    <Card
      title="Set up two-factor"
      subtitle="Scan with Google Authenticator, Microsoft Authenticator or any TOTP app, then enter the code it shows."
    >
      {loadError && <div className="error-text">{loadError}</div>}
      {setup && (
        <>
          <div className="qr">
            <QRCodeSVG value={setup.otpauth_uri} size={180} />
          </div>
          <details className="mb-14">
            <summary className="subtle pointer">Can't scan? Enter the key manually</summary>
            <code className="block mt-8 break-all">{setup.secret.match(/.{1,4}/g)?.join(" ")}</code>
          </details>
          <form className="stack" onSubmit={onSubmit}>
            <CodeField value={code} onChange={setCode} />
            {error && <div className="error-text">{error}</div>}
            <button className="primary" disabled={busy || code.length !== 6}>
              Enable and continue
            </button>
            <button type="button" className="ghost" onClick={logout}>
              Cancel
            </button>
          </form>
        </>
      )}
    </Card>
  );
}

export default function AuthScreen() {
  const { status } = useAuth();
  if (status?.setup_required) return <Setup />;
  if (status?.stage === "mfa") return <Totp />;
  if (status?.stage === "enroll") return <Enroll />;
  return <Login />;
}
