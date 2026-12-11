import { useState } from "react";
import { api, type Monitor, type Service } from "../lib/api";
import { errMsg } from "./common";
import { Dialog, useConfirm } from "../ui";

const HINTS: Record<string, string> = {
  http: "Full URL. Up when the status is below 400 (or equals the expected status).",
  tcp: "host:port, e.g. 10.0.0.5:22",
  tls: "host or host:port. Warns before the certificate expires.",
  domain: "Domain name. Checks DNS and registration expiry (via rdap.org).",
  ping: "Host name or IP. Sends ICMP echo requests; warns on packet loss.",
  promql:
    'A PromQL query, e.g. up{job="{{slug}}"}. {{ip}}, {{host}}, {{slug}} and {{name}} come from the service. Needs Grafana connected.',
  cf_tunnel: "The tunnel's name or id, as Cloudflare shows it. Up when healthy, warning when degraded. Needs Cloudflare connected.",
  push: "Nothing to fill in: your job calls the check-in URL instead. Down when it reports a failure or goes quiet for too long.",
};

/** A heartbeat monitor's check-in URL with copy and "new URL", and how to call it. */
function PushUrl({ monitor, onChanged }: { monitor: Monitor; onChanged: (m: Monitor) => void }) {
  const confirm = useConfirm();
  const url = monitor.push_path ? `${window.location.origin}${monitor.push_path}` : null;
  const [copied, setCopied] = useState(false);
  const rotate = async () => {
    if (!(await confirm({ title: "Make a new check-in URL?", message: "The old URL stops working right away.", confirmLabel: "New URL" })))
      return;
    onChanged(await api.post<Monitor>(`/monitors/${monitor.id}/push-url`));
  };
  if (!url) return null;
  return (
    <div className="field full">
      Check-in URL
      <div className="row gap-6">
        <input readOnly value={url} className="grow mono" onFocus={(e) => e.target.select()} aria-label="Check-in URL" />
        <button
          type="button"
          onClick={() =>
            navigator.clipboard?.writeText(url).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className="ghost" onClick={rotate}>
          New URL
        </button>
      </div>
      <span className="field-help">
        Call it when the job finishes, e.g. <code>curl -fsS {url}</code>. Add <code>?status=down&amp;msg=…</code> to report a failure.
        Anyone with the URL can check in, so keep it like a password.
      </span>
    </div>
  );
}

interface Props {
  monitor?: Monitor;
  service?: Pick<Service, "id" | "url" | "name">;
  services?: Pick<Service, "id" | "name">[];
  onClose: () => void;
  onSaved: () => void;
}

export default function MonitorEditor({ monitor, service, services, onClose, onSaved }: Props) {
  const confirm = useConfirm();
  const [f, setF] = useState({
    name: monitor?.name ?? (service ? `${service.name}` : ""),
    type: monitor?.type ?? "http",
    target: monitor?.target ?? service?.url ?? "",
    service_id: monitor?.service_id ?? service?.id ?? null,
    interval_seconds: monitor?.interval_seconds ?? 60,
    timeout_seconds: monitor?.timeout_seconds ?? 10,
    expected_status: monitor?.expected_status ?? null,
    enabled: monitor?.enabled ?? true,
    keyword: String(monitor?.config.keyword ?? ""),
    verify_tls: monitor?.config.verify_tls !== false,
    warn_days: Number(monitor?.config.warn_days ?? (monitor?.type === "domain" ? 30 : 14)),
    notify: monitor?.config.notify !== false,
    alert_after: Number(monitor?.config.alert_after ?? 2),
    count: Number(monitor?.config.count ?? 3),
    warn_ms: monitor?.config.warn_ms == null ? null : Number(monitor.config.warn_ms),
    above: Number(monitor?.config.above ?? 0),
    grace_seconds: Number(monitor?.config.grace_seconds ?? 300),
  });
  const [created, setCreated] = useState<Monitor | null>(null);
  const [current, setCurrent] = useState(monitor);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    const config: Record<string, unknown> = {};
    if (f.type === "http") {
      if (f.keyword) config.keyword = f.keyword;
      if (!f.verify_tls) config.verify_tls = false;
    }
    if (f.type === "tls" || f.type === "domain") config.warn_days = f.warn_days;
    if (f.type === "ping") {
      config.count = f.count;
      if (f.warn_ms) config.warn_ms = f.warn_ms;
    }
    if (f.type === "promql") config.above = f.above;
    if (f.type === "push") config.grace_seconds = Math.max(0, f.grace_seconds);
    if (!f.notify) config.notify = false;
    if (f.alert_after !== 2) config.alert_after = Math.max(1, f.alert_after);
    const body = {
      name: f.name,
      type: f.type,
      target: f.type === "push" ? "push" : f.target,
      service_id: f.service_id,
      interval_seconds: f.interval_seconds,
      timeout_seconds: f.timeout_seconds,
      expected_status: f.type === "http" ? f.expected_status : null,
      enabled: f.enabled,
      config,
    };
    try {
      if (monitor) await api.put(`/monitors/${monitor.id}`, body);
      else {
        const m = await api.post<Monitor>("/monitors", body);
        if (m.type === "push") return setCreated(m); // show the new URL before closing
      }
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (!monitor || !(await confirm({ title: `Delete monitor ${monitor.name}?`, message: "Its history goes too." }))) return;
    try {
      await api.del(`/monitors/${monitor.id}`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  if (created)
    return (
      <Dialog title="Heartbeat monitor added" onClose={onSaved}>
        <div className="stack">
          <PushUrl monitor={created} onChanged={setCreated} />
          <div className="row end">
            <button className="primary" onClick={onSaved}>
              Done
            </button>
          </div>
        </div>
      </Dialog>
    );

  return (
    <Dialog title={monitor ? "Edit monitor" : "Add monitor"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Name
            <input value={f.name} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label className="field">
            Type
            <select value={f.type} onChange={(e) => set("type", e.target.value)}>
              <option value="http">HTTP(S)</option>
              <option value="tcp">TCP port</option>
              <option value="ping">Ping (ICMP)</option>
              <option value="tls">TLS certificate</option>
              <option value="domain">Domain</option>
              <option value="promql">Prometheus query</option>
              <option value="cf_tunnel">Cloudflare Tunnel</option>
              <option value="push">Heartbeat (check-in URL)</option>
            </select>
          </label>
          {f.type === "push" ? (
            monitor?.type === "push" ? (
              <PushUrl monitor={current ?? monitor} onChanged={setCurrent} />
            ) : (
              <div className="field-help full">{HINTS.push} The URL appears when you save.</div>
            )
          ) : (
            <label className="field full">
              Target
              <input value={f.target} onChange={(e) => set("target", e.target.value)} />
              <span className="field-help">{HINTS[f.type]}</span>
            </label>
          )}
          {services && (
            <label className="field full">
              Service
              <select value={f.service_id ?? ""} onChange={(e) => set("service_id", e.target.value ? Number(e.target.value) : null)}>
                <option value="">None (standalone)</option>
                {services.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            {f.type === "push" ? "Expect a check-in every (s)" : "Interval (s)"}
            <input type="number" min={10} value={f.interval_seconds} onChange={(e) => set("interval_seconds", Number(e.target.value))} />
          </label>
          {f.type === "push" ? (
            <label className="field">
              Grace period (s)
              <input type="number" min={0} value={f.grace_seconds} onChange={(e) => set("grace_seconds", Number(e.target.value))} />
            </label>
          ) : (
            <label className="field">
              Timeout (s)
              <input type="number" min={1} value={f.timeout_seconds} onChange={(e) => set("timeout_seconds", Number(e.target.value))} />
            </label>
          )}
          {f.type === "http" && (
            <>
              <label className="field">
                Expected status (optional)
                <input
                  type="number"
                  value={f.expected_status ?? ""}
                  onChange={(e) => set("expected_status", e.target.value ? Number(e.target.value) : null)}
                />
              </label>
              <label className="field">
                Body must contain (optional)
                <input value={f.keyword} onChange={(e) => set("keyword", e.target.value)} />
              </label>
              <label className="check full">
                <input type="checkbox" checked={f.verify_tls} onChange={(e) => set("verify_tls", e.target.checked)} /> Verify TLS
                certificate
              </label>
            </>
          )}
          {f.type === "ping" && (
            <>
              <label className="field">
                Packets per check
                <input type="number" min={1} max={10} value={f.count} onChange={(e) => set("count", Number(e.target.value))} />
              </label>
              <label className="field">
                Warn above (ms, optional)
                <input
                  type="number"
                  value={f.warn_ms ?? ""}
                  onChange={(e) => set("warn_ms", e.target.value ? Number(e.target.value) : null)}
                />
              </label>
            </>
          )}
          {f.type === "promql" && (
            <label className="field">
              Up when every value is above
              <input type="number" value={f.above} onChange={(e) => set("above", Number(e.target.value))} />
            </label>
          )}
          {(f.type === "tls" || f.type === "domain") && (
            <label className="field">
              Warn when fewer days left
              <input type="number" value={f.warn_days} onChange={(e) => set("warn_days", Number(e.target.value))} />
            </label>
          )}
          <label className="check">
            <input type="checkbox" checked={f.notify} onChange={(e) => set("notify", e.target.checked)} /> Send alerts
          </label>
          {f.notify && (
            <label className="field">
              Alert after (results in a row)
              <input type="number" min={1} max={20} value={f.alert_after} onChange={(e) => set("alert_after", Number(e.target.value))} />
            </label>
          )}
          <label className="check full">
            <input type="checkbox" checked={f.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Enabled
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {monitor && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name || (!f.target && f.type !== "push")} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}
