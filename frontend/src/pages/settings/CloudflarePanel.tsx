import { useEffect, useState } from "react";
import { ExternalLink, Lock } from "lucide-react";
import { api, type CfZone, type CloudflareSettings } from "../../lib/api";
import { useCloudflare } from "../../lib/cloudflare";
import { errMsg } from "../../components/common";
import { ConfirmDialog } from "../../ui";

type Check = { ok: boolean; message: string };

/** Settings → Integrations → Cloudflare: the API token (stored encrypted), an optional account
 *  id, which zones the hub shows, and a connection test that checks every permission. */
export default function CloudflarePanel() {
  const { reload } = useCloudflare();
  const [current, setCurrent] = useState<CloudflareSettings | null>(null);
  const [token, setToken] = useState("");
  const [accountId, setAccountId] = useState("");
  const [zoneIds, setZoneIds] = useState<string[]>([]);
  const [zones, setZones] = useState<CfZone[] | null>(null);
  const [checks, setChecks] = useState<Record<string, Check> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const load = async () => {
    const s = await api.get<CloudflareSettings>("/integrations/cloudflare");
    setCurrent(s);
    setAccountId(s.account_id ?? "");
    setZoneIds(s.zone_ids ?? []);
    if (s.configured) setZones(await api.get<CfZone[]>("/integrations/cloudflare/zones").catch(() => null));
  };
  useEffect(() => {
    load().catch((e) => setError(errMsg(e)));
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    setChecks(null);
    try {
      await api.put("/integrations/cloudflare", { token: token.trim() || null, account_id: accountId.trim() || null, zone_ids: zoneIds });
      setToken("");
      const r = await api.post<{ ok: boolean; checks: Record<string, Check> }>("/integrations/cloudflare/test");
      setChecks(r.checks);
      await load();
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    await api.del("/integrations/cloudflare");
    setConfirmRemove(false);
    setChecks(null);
    setZones(null);
    setToken("");
    await load();
    await reload();
  };

  const toggleZone = (id: string) => setZoneIds((z) => (z.includes(id) ? z.filter((x) => x !== id) : [...z, id]));

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Cloudflare</h3>
        <div className="grow" />
        {current?.configured && <span className="pill">connected</span>}
      </div>
      <p className="subtle mt-0">
        Zone status, traffic and cache, security events, DNS records (checked against your services), edge certificates and Cloudflare
        Tunnel health, on a Cloudflare page and as widgets. The hub only reads from Cloudflare, apart from the Purge cache button. Your hub
        itself stays private: nothing here exposes it to the internet.
      </p>

      <div className="section-title">1. Create an API token</div>
      <p className="subtle mt-0">
        In Cloudflare, go to{" "}
        <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
          My Profile → API Tokens <ExternalLink size={12} />
        </a>{" "}
        → Create Token → Custom token, and give it these permissions (all read-only except the last):
      </p>
      <ul className="cf-perms">
        {(current?.permissions ?? []).map((p) => (
          <li key={p.name}>
            <strong>{p.name}</strong> <span className="subtle">· {p.why}</span>
          </li>
        ))}
      </ul>
      <p className="field-help">
        Under Zone Resources pick All zones, or only the zones you want here. Under Account Resources pick your account.
      </p>

      <div className="section-title spaced">2. Paste it here</div>
      <div className="form-grid">
        <label className="field">
          API token
          <input
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={current?.token_set ? "•••••• (stored — leave blank to keep)" : "paste the token"}
          />
          <span className="field-help">
            <Lock size={11} /> Stored encrypted with the hub's recovery key and only used by the server. It is never sent back to a browser.
          </span>
        </label>
        <label className="field">
          Account ID (optional)
          <input
            value={accountId}
            spellCheck={false}
            onChange={(e) => setAccountId(e.target.value.trim().toLowerCase())}
            placeholder="found from your zones"
          />
          <span className="field-help">Needed for account-owned tokens. It's on any zone's Overview page in Cloudflare.</span>
        </label>
      </div>

      {zones && zones.length > 0 && (
        <>
          <div className="section-title spaced">Zones to show</div>
          <div className="cf-zone-pick">
            <label className="check">
              <input type="checkbox" checked={zoneIds.length === 0} onChange={() => setZoneIds([])} /> All zones the token can read
            </label>
            {zones.map((z) => (
              <label key={z.id} className="check">
                <input type="checkbox" checked={zoneIds.includes(z.id)} onChange={() => toggleZone(z.id)} /> {z.name}
                <span className="faint fs-sm">{z.plan}</span>
              </label>
            ))}
          </div>
        </>
      )}

      {checks && (
        <ul className="check-list">
          {Object.entries(checks).map(([k, c]) => (
            <li key={k} className={c.ok ? "good" : "bad"}>
              <strong>{k}</strong>: {c.message}
            </li>
          ))}
        </ul>
      )}
      {error && <div className="error-text">{error}</div>}
      <div className="row mt-12">
        {current?.configured && (
          <button className="danger" onClick={() => setConfirmRemove(true)}>
            Disconnect
          </button>
        )}
        <div className="grow" />
        <button className="primary" disabled={busy || (!token.trim() && !current?.token_set)} onClick={save}>
          {busy ? "Testing…" : "Save & test"}
        </button>
      </div>

      {confirmRemove && (
        <ConfirmDialog title="Disconnect Cloudflare?" confirmLabel="Disconnect" onClose={() => setConfirmRemove(false)} onConfirm={remove}>
          The stored token is deleted. The Cloudflare page, Cloudflare widgets and tunnel monitors stop working until it's connected again.
        </ConfirmDialog>
      )}
    </div>
  );
}
