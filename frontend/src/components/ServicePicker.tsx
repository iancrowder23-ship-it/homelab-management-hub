import { useState } from "react";
import { useServices } from "../lib/services";

/** Pick some services (none picked = every service), with a filter box for long lists. */
export default function ServicePicker({
  value,
  onChange,
  allLabel = "Every service",
}: {
  value: number[];
  onChange: (ids: number[]) => void;
  allLabel?: string;
}) {
  const { data } = useServices();
  const [q, setQ] = useState("");
  const services = (data?.services ?? []).filter((s) => !q || s.name.toLowerCase().includes(q.toLowerCase()));
  const names = (data?.services ?? []).filter((s) => value.includes(s.id)).map((s) => s.name);
  const toggle = (id: number) => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
  return (
    <details className="service-picker">
      <summary>{value.length === 0 ? allLabel : names.length > 3 ? `${names.length} services` : names.join(", ")}</summary>
      <div className="service-picker-body stack gap-6">
        <div className="row gap-6">
          <input className="grow" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter services" />
          {value.length > 0 && (
            <button type="button" className="ghost" onClick={() => onChange([])}>
              {allLabel}
            </button>
          )}
        </div>
        <div className="service-picker-list">
          {services.map((s) => (
            <label key={s.id} className="check">
              <input type="checkbox" checked={value.includes(s.id)} onChange={() => toggle(s.id)} /> {s.name}
            </label>
          ))}
          {services.length === 0 && <div className="faint fs-sm">No services match.</div>}
        </div>
      </div>
    </details>
  );
}
