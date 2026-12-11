import { useState } from "react";
import { api, type Group } from "../lib/api";
import { ServiceIcon, errMsg } from "./common";
import { Dialog } from "../ui";

/** Add or edit a service group: name, icon, columns and whether it starts collapsed. */
export default function GroupEditor({ group, onClose, onSaved }: { group?: Group; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: group?.name ?? "",
    icon: group?.icon ?? "",
    columns: group?.columns ?? 4,
    collapsed: group?.collapsed ?? false,
  });
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setError(null);
    const body = { ...form, name: form.name.trim(), icon: form.icon.trim() || null };
    try {
      if (group) await api.patch(`/groups/${group.id}`, { ...group, ...body });
      else await api.post("/groups", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title={group ? `Edit ${group.name}` : "Add group"} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim()) save();
        }}
      >
        <div className="form-grid">
          <label className="field">
            Name
            <input value={form.name} onChange={(e) => set("name", e.target.value)} autoFocus maxLength={128} />
          </label>
          <label className="field">
            Columns
            <select value={form.columns} onChange={(e) => set("columns", Number(e.target.value))}>
              {[2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field full">
            Icon
            <div className="row">
              <ServiceIcon icon={form.icon || null} name={form.name || "?"} />
              <input value={form.icon} onChange={(e) => set("icon", e.target.value)} placeholder="jellyfin — or an image URL (optional)" />
            </div>
            <span className="field-help">Names come from dashboard-icons, the same as service icons.</span>
          </label>
          <label className="check full">
            <input type="checkbox" checked={form.collapsed} onChange={(e) => set("collapsed", e.target.checked)} />
            Collapsed by default (each person can still expand or collapse it for themselves)
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!form.name.trim()}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
