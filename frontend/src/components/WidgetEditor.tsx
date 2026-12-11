import { useEffect, useMemo, useState } from "react";
import { api, type WidgetT, type WidgetType } from "../lib/api";
import { errMsg } from "./common";
import ConfigFields from "./ConfigFields";
import { DashboardPicker, PanelPicker, VarsEditor } from "./Grafana";
import { RANGES, useGrafana } from "../lib/grafana";
import { Dialog, ConfirmDialog } from "../ui";

let typesCache: Promise<WidgetType[]> | null = null;
export const loadWidgetTypes = () => (typesCache ??= api.get<WidgetType[]>("/widgets/types"));

const STATS_EXAMPLE = `[
  {"label": "Users", "path": "data.users", "fn": "count"},
  {"label": "Version", "path": "version", "fmt": "text"}
]`;

interface Props {
  serviceId: number | null; // null = dashboard header widget
  widget?: WidgetT;
  onClose: () => void;
  onSaved: () => void;
}

export default function WidgetEditor({ serviceId, widget, onClose, onSaved }: Props) {
  const [types, setTypes] = useState<WidgetType[]>([]);
  const [type, setType] = useState(widget?.type ?? "");
  const [title, setTitle] = useState(widget?.title ?? "");
  const [config, setConfig] = useState<Record<string, unknown>>(widget?.config ?? {});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { embed } = useGrafana();
  useEffect(() => {
    loadWidgetTypes().then(setTypes);
  }, []);

  // Service widgets: integrations. Header widgets: everything. Grafana types need a connection.
  const available = useMemo(
    () =>
      types
        .filter((t) => (serviceId ? t.kind !== "frontend" || t.key === "markdown" || t.key === "grafana_panel" : true))
        .filter((t) => t.category !== "metrics" || embed.connected || t.key === widget?.type),
    [types, serviceId, embed.connected, widget?.type],
  );
  const def = types.find((t) => t.key === type);
  const categories = [...new Set(available.map((t) => t.category))];

  const setField = (name: string, value: unknown) => setConfig((c) => ({ ...c, [name]: value }));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = { ...config };
      for (const f of def?.fields ?? []) {
        if ((f.kind === "json" || f.kind === "stats") && typeof cfg[f.name] === "string" && !f.secret) {
          cfg[f.name] = cfg[f.name] ? JSON.parse(cfg[f.name] as string) : f.kind === "stats" ? [] : {};
        }
      }
      const body = { type, title: title || null, service_id: serviceId, area: serviceId ? "card" : "header", config: cfg };
      if (widget) await api.put(`/widgets/${widget.id}`, body);
      else await api.post("/widgets", body);
      onSaved();
    } catch (e) {
      setError(e instanceof SyntaxError ? `Invalid JSON: ${e.message}` : errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = async () => {
    if (!widget) return;
    await api.del(`/widgets/${widget.id}`);
    onSaved();
  };

  return (
    <Dialog title={widget ? "Edit widget" : "Add widget"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Type
            <select
              value={type}
              onChange={(e) => {
                setType(e.target.value);
                if (!widget) setConfig({});
              }}
            >
              <option value="" disabled>
                Choose…
              </option>
              {categories.map((cat) => (
                <optgroup key={cat} label={cat}>
                  {available
                    .filter((t) => t.category === cat)
                    .map((t) => (
                      <option key={t.key} value={t.key}>
                        {t.name}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="field">
            Title (optional)
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={def?.name} />
          </label>
        </div>
        {def?.description && <div className="subtle">{def.description}</div>}
        {def && def.stats.length > 0 && <div className="faint fs-sm">Shows: {def.stats.map((s) => s.label).join(" · ")}</div>}
        {def?.key === "grafana_panel" && <GrafanaPanelFields config={config} setField={setField} />}
        {def && def.key !== "grafana_panel" && (
          <div className="form-grid">
            <ConfigFields
              fields={def.fields}
              config={config}
              setField={setField}
              secretsSet={widget?.secrets_set}
              kindPlaceholders={{ stats: STATS_EXAMPLE }}
            />
          </div>
        )}
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {widget && (
            <button className="danger" onClick={() => setConfirmRemove(true)}>
              Remove
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!type || busy} onClick={save}>
            Save
          </button>
        </div>
      </div>
      {confirmRemove && (
        <ConfirmDialog title="Remove this widget?" confirmLabel="Remove" onClose={() => setConfirmRemove(false)} onConfirm={remove}>
          Its settings, including any saved API keys, are deleted.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}

/** The Grafana panel widget's settings: pickers instead of pasted URLs. */
function GrafanaPanelFields({ config, setField }: { config: Record<string, unknown>; setField: (name: string, value: unknown) => void }) {
  const uid = (config.dashboard_uid as string) || null;
  return (
    <div className="form-grid">
      <label className="field">
        Dashboard
        <DashboardPicker
          value={uid}
          onChange={(d) => {
            setField("dashboard_uid", d?.uid ?? null);
            setField("panel_id", null);
          }}
        />
      </label>
      <label className="field">
        Panel
        {uid ? (
          <PanelPicker
            uid={uid}
            value={config.panel_id == null ? null : Number(config.panel_id)}
            onChange={(id) => setField("panel_id", id)}
          />
        ) : (
          <select disabled>
            <option>Choose a dashboard first</option>
          </select>
        )}
      </label>
      <label className="field">
        Default time range
        <select value={(config.range as string) || "6h"} onChange={(e) => setField("range", e.target.value)}>
          {RANGES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Height (px, optional)
        <input
          type="number"
          value={String(config.height ?? "")}
          placeholder="260"
          onChange={(e) => setField("height", e.target.value === "" ? null : Number(e.target.value))}
        />
      </label>
      <div className="field full">
        Dashboard variables (optional)
        <VarsEditor key={uid ?? ""} uid={uid} value={(config.vars ?? {}) as Record<string, string>} onChange={(v) => setField("vars", v)} />
      </div>
    </div>
  );
}
