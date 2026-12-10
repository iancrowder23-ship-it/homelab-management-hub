import { useEffect, useMemo, useState } from "react";
import { api, type FieldDef, type WidgetT, type WidgetType } from "../lib/api";
import { Modal, errMsg } from "./common";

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

  useEffect(() => { loadWidgetTypes().then(setTypes); }, []);

  // Service widgets: integrations. Header widgets: everything.
  const available = useMemo(
    () => types.filter((t) => (serviceId ? t.kind !== "frontend" || t.key === "markdown" : true)),
    [types, serviceId],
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

  const remove = async () => {
    if (!widget || !confirm("Remove this widget?")) return;
    await api.del(`/widgets/${widget.id}`);
    onSaved();
  };

  const renderField = (f: FieldDef) => {
    const raw = config[f.name];
    const isSet = widget?.secrets_set.includes(f.name);
    const common = { placeholder: f.secret && isSet ? "•••••• (stored — leave blank to keep)" : f.placeholder ?? undefined };
    let input;
    if (f.kind === "bool") {
      return (
        <label key={f.name} className="check full">
          <input type="checkbox" checked={Boolean(raw)} onChange={(e) => setField(f.name, e.target.checked)} /> {f.label}
        </label>
      );
    } else if (f.kind === "textarea" || f.kind === "stats" || (f.kind === "json" && !f.secret)) {
      const text = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw, null, 2);
      input = <textarea className={f.kind === "textarea" ? "" : "code"} rows={f.kind === "textarea" ? 6 : 5} value={text}
        {...common} placeholder={f.kind === "stats" ? STATS_EXAMPLE : common.placeholder} onChange={(e) => setField(f.name, e.target.value)} />;
    } else {
      input = <input type={f.secret ? "password" : f.kind === "number" ? "number" : "text"} autoComplete="off"
        value={f.secret ? String(raw ?? "") : String(raw ?? "")} {...common}
        onChange={(e) => setField(f.name, f.kind === "number" ? (e.target.value === "" ? null : Number(e.target.value)) : e.target.value)} />;
    }
    return (
      <label key={f.name} className={`field ${["textarea", "stats", "json"].includes(f.kind) ? "full" : ""}`}>
        {f.label}{f.required && !f.secret ? "" : f.secret ? "" : " (optional)"}
        {input}
        {f.help && <span className="field-help">{f.help}</span>}
      </label>
    );
  };

  return (
    <Modal title={widget ? "Edit widget" : "Add widget"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Type
            <select value={type} onChange={(e) => { setType(e.target.value); if (!widget) setConfig({}); }}>
              <option value="" disabled>Choose…</option>
              {categories.map((cat) => (
                <optgroup key={cat} label={cat}>
                  {available.filter((t) => t.category === cat).map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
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
        {def && def.stats.length > 0 && (
          <div className="faint" style={{ fontSize: 12 }}>Shows: {def.stats.map((s) => s.label).join(" · ")}</div>
        )}
        {def && <div className="form-grid">{def.fields.map(renderField)}</div>}
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {widget && <button className="danger" onClick={remove}>Remove</button>}
          <div style={{ flex: 1 }} />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!type || busy} onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
