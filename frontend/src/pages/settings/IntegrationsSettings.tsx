import { useEffect, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { api, type GrafanaSettings } from "../../lib/api";
import { useGrafana } from "../../lib/grafana";
import { errMsg } from "../../components/common";
import { ConfirmDialog } from "../../ui";
import CloudflarePanel from "./CloudflarePanel";

type Check = { ok: boolean; message: string };

function CodeBlock({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-block">
      <pre>
        <code>{children}</code>
      </pre>
      <button
        type="button"
        className="ghost icon"
        aria-label="Copy"
        title="Copy"
        onClick={() => {
          navigator.clipboard?.writeText(children);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? "✓" : <Copy />}
      </button>
    </div>
  );
}

function grafanaIni(mode: "proxy" | "direct", hub: string): string {
  if (mode === "proxy") {
    return `[server]
root_url = ${hub}/grafana/
serve_from_sub_path = true

[auth.proxy]
enabled = true
header_name = X-WEBAUTH-USER
header_property = username
auto_sign_up = true
headers = Name:X-WEBAUTH-NAME Role:X-WEBAUTH-ROLE
# Only trust the header from the hub. Use the IP of the hub's LXC.
whitelist = <hub LXC IP>`;
  }
  return `[security]
allow_embedding = true

[auth.anonymous]
enabled = true
org_role = Viewer`;
}

/** Settings → Integrations: Grafana, Cloudflare, and the hub's own metrics and webhook tokens. */
export default function IntegrationsSettings() {
  const { reload: reloadEmbed } = useGrafana();
  const [current, setCurrent] = useState<GrafanaSettings | null>(null);
  const [f, setF] = useState({
    url: "",
    mode: "proxy" as "proxy" | "direct",
    browser_url: "",
    prometheus_url: "",
    verify_tls: true,
    admin_as_editor: false,
    token: "",
  });
  const [checks, setChecks] = useState<Record<string, Check> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const hub = window.location.origin;

  const load = async () => {
    const g = await api.get<GrafanaSettings>("/integrations/grafana");
    setCurrent(g);
    if (g.configured) {
      setF({
        url: g.url ?? "",
        mode: g.mode ?? "proxy",
        browser_url: g.browser_url ?? "",
        prometheus_url: g.prometheus_url ?? "",
        verify_tls: g.verify_tls ?? true,
        admin_as_editor: g.admin_as_editor ?? false,
        token: "",
      });
    }
  };
  useEffect(() => {
    load().catch((e) => setError(errMsg(e)));
  }, []);

  const save = async () => {
    setBusy(true);
    setError(null);
    setChecks(null);
    try {
      await api.put("/integrations/grafana", {
        ...f,
        browser_url: f.browser_url || null,
        prometheus_url: f.prometheus_url || null,
        token: f.token || null,
      });
      const r = await api.post<{ ok: boolean; checks: Record<string, Check> }>("/integrations/grafana/test");
      setChecks(r.checks);
      await load();
      await reloadEmbed();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    await api.del("/integrations/grafana");
    setConfirmRemove(false);
    setChecks(null);
    setF({ url: "", mode: "proxy", browser_url: "", prometheus_url: "", verify_tls: true, admin_as_editor: false, token: "" });
    await load();
    await reloadEmbed();
  };

  return (
    <div className="stack">
      <div className="glass panel">
        <div className="panel-head">
          <h3>Grafana</h3>
          <div className="grow" />
          {current?.configured && <span className="pill">connected</span>}
        </div>
        <p className="subtle mt-0">
          Grafana draws the graphs: panels on services, a Metrics tab on each site and a Metrics page. The hub's own monitors still decide
          up and down. Create a service account in Grafana (Administration → Service accounts) with the <strong>Viewer</strong> role and
          paste its token here.
        </p>
        <div className="form-grid">
          <label className="field full">
            How browsers load Grafana
            <div className="segmented">
              <button type="button" className={f.mode === "proxy" ? "on" : ""} onClick={() => set("mode", "proxy")}>
                Through the hub (recommended)
              </button>
              <button type="button" className={f.mode === "direct" ? "on" : ""} onClick={() => set("mode", "direct")}>
                Direct, anonymous viewer
              </button>
            </div>
            <span className="field-help">
              {f.mode === "proxy"
                ? "The hub serves Grafana at /grafana/ after checking your hub session, and signs you in to Grafana with its auth proxy. One login, with the hub's 2FA."
                : "Panels load from Grafana's own address. Grafana must allow anonymous viewers, so anyone who can reach it can view dashboards."}
            </span>
          </label>
          <label className="field">
            Grafana URL
            <input value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="http://10.0.0.30:3000" />
            <span className="field-help">How the hub reaches Grafana.</span>
          </label>
          {f.mode === "direct" ? (
            <label className="field">
              Address for browsers (optional)
              <input value={f.browser_url} onChange={(e) => set("browser_url", e.target.value)} placeholder="defaults to the Grafana URL" />
            </label>
          ) : (
            <div />
          )}
          <label className="field">
            Service-account token
            <input
              type="password"
              autoComplete="new-password"
              value={f.token}
              onChange={(e) => set("token", e.target.value)}
              placeholder={current?.token_set ? "•••••• (stored — leave blank to keep)" : "glsa_…"}
            />
          </label>
          <label className="field">
            Prometheus URL (optional)
            <input
              value={f.prometheus_url}
              onChange={(e) => set("prometheus_url", e.target.value)}
              placeholder="through Grafana's Prometheus data source"
            />
            <span className="field-help">For PromQL widgets and monitors. Blank: queries go through Grafana.</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={f.verify_tls} onChange={(e) => set("verify_tls", e.target.checked)} /> Verify TLS certificates
          </label>
          {f.mode === "proxy" && (
            <label className="check">
              <input type="checkbox" checked={f.admin_as_editor} onChange={(e) => set("admin_as_editor", e.target.checked)} /> Hub admins
              are Grafana editors (others are viewers)
            </label>
          )}
        </div>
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
          <button className="primary" disabled={busy || !f.url} onClick={save}>
            {busy ? "Testing…" : "Save & test"}
          </button>
        </div>

        <div className="section-title spaced">Grafana settings for this mode (grafana.ini)</div>
        <CodeBlock>{grafanaIni(f.mode, hub)}</CodeBlock>
        {f.mode === "proxy" && (
          <p className="field-help">
            The whitelist matters: Grafana must only accept the sign-in header from the hub, or anyone who can reach Grafana could claim to
            be any user.
          </p>
        )}
      </div>

      <CloudflarePanel />

      <HubTokens hub={hub} />

      {confirmRemove && (
        <ConfirmDialog title="Disconnect Grafana?" confirmLabel="Disconnect" onClose={() => setConfirmRemove(false)} onConfirm={remove}>
          Panels, Metrics tabs and PromQL widgets and monitors stop working until it's connected again. Their settings are kept.
        </ConfirmDialog>
      )}
    </div>
  );
}

function HubTokens({ hub }: { hub: string }) {
  const [tokens, setTokens] = useState<{ scrape_token: string; webhook_token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState<"scrape_token" | "webhook_token" | null>(null);

  const reveal = async () => {
    try {
      setTokens(await api.post("/integrations/hub-tokens"));
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const rotate = async () => {
    if (!rotating) return;
    setTokens(await api.post("/integrations/hub-tokens/rotate", { token: rotating }));
    setRotating(null);
  };

  const scrape =
    tokens &&
    `scrape_configs:
  - job_name: homelab-hub
    metrics_path: /api/metrics
    authorization:
      credentials: ${tokens.scrape_token}
    static_configs:
      - targets: ["${window.location.host}"]`;

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Hub data in Prometheus and Grafana</h3>
      </div>
      <p className="subtle mt-0">
        Prometheus can scrape the hub's monitors (up/down, latency, certificate expiry, maintenance) from <code>/api/metrics</code>, and a
        Grafana webhook contact point can post alerts to the hub. Alerts with a <code>service="&lt;hub slug&gt;"</code> label show on that
        service.
      </p>
      {!tokens ? (
        <button onClick={reveal}>Show scrape token and webhook URL</button>
      ) : (
        <div className="stack">
          <div className="section-title">Prometheus scrape job</div>
          <CodeBlock>{scrape!}</CodeBlock>
          <div className="section-title">Grafana webhook contact point URL</div>
          <CodeBlock>{`${hub}/api/hooks/grafana/${tokens.webhook_token}`}</CodeBlock>
          <div className="row">
            <button className="ghost" onClick={() => setRotating("scrape_token")}>
              <RefreshCw /> New scrape token
            </button>
            <button className="ghost" onClick={() => setRotating("webhook_token")}>
              <RefreshCw /> New webhook URL
            </button>
          </div>
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      {rotating && (
        <ConfirmDialog
          title={rotating === "scrape_token" ? "Make a new scrape token?" : "Make a new webhook URL?"}
          confirmLabel="Replace"
          danger={false}
          onClose={() => setRotating(null)}
          onConfirm={rotate}
        >
          The old one stops working at once. Update {rotating === "scrape_token" ? "Prometheus' scrape job" : "Grafana's contact point"}{" "}
          afterwards.
        </ConfirmDialog>
      )}
    </div>
  );
}
