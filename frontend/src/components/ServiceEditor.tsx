import { useEffect, useState } from "react";
import { api, type Group, type PveConnectionResources, type Service } from "../lib/api";
import { Modal, ServiceIcon, errMsg } from "./common";

interface Props {
  service?: Service;
  groups: Group[];
  defaultGroupId?: number | null;
  onClose: () => void;
  onSaved: (s: Service) => void;
  onDeleted?: () => void;
}

export default function ServiceEditor({ service, groups, defaultGroupId, onClose, onSaved, onDeleted }: Props) {
  const [form, setForm] = useState({
    name: service?.name ?? "",
    group_id: service ? service.group_id : defaultGroupId ?? groups[0]?.id ?? null,
    icon: service?.icon ?? "",
    url: service?.url ?? "",
    description: service?.description ?? "",
    ip: service?.ip ?? "",
    notes: service?.notes ?? "",
    tags: (service?.tags ?? []).join(", "),
    show_on_dashboard: service?.show_on_dashboard ?? true,
  });
  const [guestKey, setGuestKey] = useState(
    service?.proxmox ? `${service.proxmox.connection_id}|${service.proxmox.node}|${service.proxmox.kind}|${service.proxmox.vmid}` : "",
  );
  const [inventory, setInventory] = useState<PveConnectionResources[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ connections: PveConnectionResources[] }>("/proxmox/resources").then((r) => setInventory(r.connections)).catch(() => {});
  }, []);

  const set = (k: keyof typeof form, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setError(null);
    const [cid, node, kind, vmid] = guestKey.split("|");
    const body = {
      ...form,
      icon: form.icon || null,
      url: form.url || null,
      description: form.description || null,
      ip: form.ip || null,
      notes: form.notes || null,
      tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
      proxmox: guestKey ? { connection_id: Number(cid), node, kind, vmid: Number(vmid) } : null,
    };
    try {
      const saved = service ? await api.put<Service>(`/services/${service.id}`, body) : await api.post<Service>("/services", body);
      onSaved(saved);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (!service || !confirm(`Delete ${service.name}? Its docs, vault items, widgets and monitors are deleted too.`)) return;
    await api.del(`/services/${service.id}`);
    onDeleted?.();
  };

  return (
    <Modal title={service ? `Edit ${service.name}` : "Add service"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field">Name<input value={form.name} onChange={(e) => set("name", e.target.value)} autoFocus /></label>
          <label className="field">
            Group
            <select value={form.group_id ?? ""} onChange={(e) => set("group_id", e.target.value ? Number(e.target.value) : null)}>
              <option value="">Ungrouped</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
          <label className="field">URL<input value={form.url} onChange={(e) => set("url", e.target.value)} placeholder="http://10.0.0.20:8989" /></label>
          <label className="field">IP / host<input value={form.ip} onChange={(e) => set("ip", e.target.value)} placeholder="10.0.0.20" /></label>
          <label className="field">
            Icon
            <div className="row">
              <ServiceIcon icon={form.icon} name={form.name || "?"} />
              <input value={form.icon} onChange={(e) => set("icon", e.target.value)} placeholder="sonarr — or an image URL" />
            </div>
            <span className="field-help">Names come from dashboard-icons (e.g. plex, jellyfin, proxmox, pi-hole).</span>
          </label>
          <label className="field">Tags<input value={form.tags} onChange={(e) => set("tags", e.target.value)} placeholder="media, arr" /></label>
          <label className="field full">Description<input value={form.description} onChange={(e) => set("description", e.target.value)} /></label>
          <label className="field full">
            Proxmox guest
            <select value={guestKey} onChange={(e) => setGuestKey(e.target.value)}>
              <option value="">Not linked</option>
              {inventory.map((c) => (
                <optgroup key={c.id} label={c.name}>
                  {c.guests.map((g) => (
                    <option key={g.id} value={`${c.id}|${g.node}|${g.type}|${g.vmid}`}>{g.vmid} · {g.name} ({g.type} on {g.node})</option>
                  ))}
                </optgroup>
              ))}
            </select>
            <span className="field-help">Shows the container/VM's status and power controls on the service page.</span>
          </label>
          <label className="field full">Notes<textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={3} /></label>
          <label className="check full">
            <input type="checkbox" checked={form.show_on_dashboard} onChange={(e) => set("show_on_dashboard", e.target.checked)} />
            Show on dashboard
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {service && <button className="danger" onClick={remove}>Delete service</button>}
          <div style={{ flex: 1 }} />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!form.name.trim()} onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
