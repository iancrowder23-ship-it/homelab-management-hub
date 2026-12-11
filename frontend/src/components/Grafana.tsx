import { useEffect, useState } from "react";
import { ExternalLink, Plus, X } from "lucide-react";
import { api, type GrafanaDashboard, type GrafanaDashboardDetail } from "../lib/api";
import { RANGES, grafanaUrl, useGrafana, useThemeKey } from "../lib/grafana";
import { errMsg } from "./common";

// --- embeds ----------------------------------------------------------------------------------

interface FrameProps {
  uid: string;
  panelId?: number | null;
  vars?: Record<string, string>;
  /** The service's values for {{ip}}-style placeholders in variables. */
  values?: Record<string, string>;
  range?: string;
  height?: number;
  title?: string;
  /** Show the time-range switch and the "Open in Grafana" link. */
  controls?: boolean;
}

/** One Grafana panel (d-solo) or a whole dashboard in kiosk mode. Follows the hub's theme. */
export function GrafanaFrame({ uid, panelId, vars, values, range: initialRange, height, title, controls = true }: FrameProps) {
  const { embed } = useGrafana();
  const theme = useThemeKey();
  const [range, setRange] = useState(initialRange || "6h");
  useEffect(() => {
    if (initialRange) setRange(initialRange);
  }, [initialRange]);
  if (!embed.connected || !embed.base) return <div className="subtle">Grafana is not connected (Settings → Integrations).</div>;

  const opts = { uid, panelId, range, vars, values };
  const src = grafanaUrl(embed.base, opts);
  return (
    <div className="grafana-frame">
      {controls && (
        <div className="row mb-8">
          <div className="segmented" role="group" aria-label="Time range">
            {RANGES.map((r) => (
              <button type="button" key={r} className={range === r ? "on" : ""} onClick={() => setRange(r)}>
                {r}
              </button>
            ))}
          </div>
          <div className="grow" />
          <a className="btn ghost" href={grafanaUrl(embed.base, { ...opts, full: true })} target="_blank" rel="noopener noreferrer">
            <ExternalLink /> Open in Grafana
          </a>
        </div>
      )}
      <iframe
        key={theme}
        src={src}
        title={title ?? "Grafana"}
        loading="lazy"
        className="embed-frame"
        style={{ height: height || (panelId != null ? 260 : 720) }}
      />
    </div>
  );
}

// --- pickers ---------------------------------------------------------------------------------

let dashCache: Promise<GrafanaDashboard[]> | null = null;
const loadDashboards = (fresh = false) => {
  if (fresh || !dashCache) dashCache = api.get<GrafanaDashboard[]>("/integrations/grafana/dashboards");
  dashCache.catch(() => {
    dashCache = null;
  });
  return dashCache;
};
const detailCache = new Map<string, Promise<GrafanaDashboardDetail>>();
export const loadDashboard = (uid: string) => {
  if (!detailCache.has(uid)) {
    const p = api.get<GrafanaDashboardDetail>(`/integrations/grafana/dashboards/${encodeURIComponent(uid)}`);
    p.catch(() => detailCache.delete(uid));
    detailCache.set(uid, p);
  }
  return detailCache.get(uid)!;
};

/** Lists your Grafana dashboards (server-side, with the hub's token) to pick one. */
export function DashboardPicker({ value, onChange }: { value: string | null; onChange: (d: GrafanaDashboard | null) => void }) {
  const [dashboards, setDashboards] = useState<GrafanaDashboard[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    loadDashboards()
      .then(setDashboards)
      .catch((e) => setError(errMsg(e)));
  }, []);
  if (error) return <div className="error-text">Couldn't list dashboards: {error}</div>;
  return (
    <select
      value={value ?? ""}
      onChange={(e) => onChange(dashboards?.find((d) => d.uid === e.target.value) ?? null)}
      disabled={!dashboards}
    >
      <option value="">{dashboards ? "Choose a dashboard…" : "Loading dashboards…"}</option>
      {dashboards?.map((d) => (
        <option key={d.uid} value={d.uid}>
          {d.folder ? `${d.folder} / ` : ""}
          {d.title}
        </option>
      ))}
    </select>
  );
}

/** The panels of one dashboard. */
export function PanelPicker({
  uid,
  value,
  onChange,
}: {
  uid: string;
  value: number | null;
  onChange: (id: number | null, title?: string) => void;
}) {
  const [detail, setDetail] = useState<GrafanaDashboardDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDetail(null);
    setError(null);
    loadDashboard(uid)
      .then(setDetail)
      .catch((e) => setError(errMsg(e)));
  }, [uid]);
  if (error) return <div className="error-text">{error}</div>;
  return (
    <select
      value={value ?? ""}
      disabled={!detail}
      onChange={(e) => {
        const p = detail?.panels.find((x) => String(x.id) === e.target.value);
        onChange(p ? p.id : null, p?.title);
      }}
    >
      <option value="">{detail ? "Choose a panel…" : "Loading panels…"}</option>
      {detail?.panels.map((p) => (
        <option key={p.id} value={p.id}>
          {p.title}
          {p.type ? ` (${p.type})` : ""}
        </option>
      ))}
    </select>
  );
}

/** Dashboard variable → value rows. Values may use {{ip}}, {{host}}, {{slug}}, {{name}}, {{vmid}}, {{node}}. */
export function VarsEditor({
  uid,
  value,
  onChange,
}: {
  uid: string | null;
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
}) {
  const [known, setKnown] = useState<string[]>([]);
  const [rows, setRows] = useState<[string, string][]>(() => Object.entries(value));
  useEffect(() => {
    if (uid)
      loadDashboard(uid)
        .then((d) => setKnown(d.variables))
        .catch(() => setKnown([]));
  }, [uid]);
  const update = (next: [string, string][]) => {
    setRows(next);
    onChange(Object.fromEntries(next.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v])));
  };
  return (
    <div className="stack gap-6">
      {rows.map(([k, v], i) => (
        <div key={i} className="row">
          <input
            className="grow"
            list="grafana-vars"
            placeholder="variable, e.g. instance"
            value={k}
            onChange={(e) => update(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))}
          />
          <input
            placeholder="value, e.g. {{ip}}:9100"
            value={v}
            className="grow-2"
            onChange={(e) => update(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
          />
          <button type="button" className="ghost icon" aria-label="Remove variable" onClick={() => update(rows.filter((_, j) => j !== i))}>
            <X />
          </button>
        </div>
      ))}
      <datalist id="grafana-vars">
        {known.map((n) => (
          <option key={n} value={n} />
        ))}
      </datalist>
      <div className="row">
        <button
          type="button"
          className="ghost"
          onClick={() => update([...rows, [known.find((n) => !rows.some(([k]) => k === n)) ?? "", ""]])}
        >
          <Plus /> Add variable
        </button>
        <span className="field-help">
          {known.length ? `This dashboard has: ${known.join(", ")}. ` : ""}Values can use {"{{ip}}"}, {"{{host}}"}, {"{{slug}}"},{" "}
          {"{{name}}"}, {"{{vmid}}"} and {"{{node}}"}.
        </span>
      </div>
    </div>
  );
}
