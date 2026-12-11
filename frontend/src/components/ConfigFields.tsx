import type { FieldDef } from "../lib/api";

interface Props {
  fields: FieldDef[];
  config: Record<string, unknown>;
  setField: (name: string, value: unknown) => void;
  /** Secret fields that already have a stored value (left blank = keep). */
  secretsSet?: string[];
  /** Placeholder override per field kind, e.g. an example for "stats". */
  kindPlaceholders?: Partial<Record<FieldDef["kind"], string>>;
}

/** Form inputs generated from backend field definitions (widgets, notification channels). */
export default function ConfigFields({ fields, config, setField, secretsSet = [], kindPlaceholders = {} }: Props) {
  return (
    <>
      {fields.map((f) => {
        const raw = config[f.name];
        const isSet = secretsSet.includes(f.name);
        const placeholder =
          f.secret && isSet ? "•••••• (stored — leave blank to keep)" : (f.placeholder ?? kindPlaceholders[f.kind] ?? undefined);
        if (f.kind === "bool") {
          return (
            <label key={f.name} className="check full">
              <input type="checkbox" checked={Boolean(raw)} onChange={(e) => setField(f.name, e.target.checked)} /> {f.label}
            </label>
          );
        }
        let input;
        if (f.kind === "textarea" || f.kind === "stats" || (f.kind === "json" && !f.secret)) {
          const text = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw, null, 2);
          input = (
            <textarea
              className={f.kind === "textarea" ? "" : "code"}
              rows={f.kind === "textarea" ? 6 : 5}
              value={text}
              placeholder={placeholder}
              onChange={(e) => setField(f.name, e.target.value)}
            />
          );
        } else {
          input = (
            <input
              type={f.secret ? "password" : f.kind === "number" ? "number" : "text"}
              autoComplete="off"
              value={String(raw ?? "")}
              placeholder={placeholder}
              onChange={(e) =>
                setField(f.name, f.kind === "number" ? (e.target.value === "" ? null : Number(e.target.value)) : e.target.value)
              }
            />
          );
        }
        return (
          <label key={f.name} className={`field ${["textarea", "stats", "json"].includes(f.kind) ? "full" : ""}`}>
            {f.label}
            {f.required || f.secret ? "" : " (optional)"}
            {input}
            {f.help && <span className="field-help">{f.help}</span>}
          </label>
        );
      })}
    </>
  );
}
