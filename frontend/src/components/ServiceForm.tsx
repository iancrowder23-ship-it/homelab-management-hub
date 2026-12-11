import { useEffect, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import {
  api,
  type DependencyKind,
  type DirectoryUser,
  type Group,
  type PveConnectionResources,
  type Service,
  type ServiceCommand,
  type ServiceLink,
  type ServicePort,
} from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { errMsg } from "./common";
import LogoField from "./LogoField";

interface Props {
  service?: Service;
  groups: Group[];
  defaultGroupId?: number | null;
  onSaved: (s: Service) => void;
  onCancel?: () => void;
}

type Dep = { id: number; kind: DependencyKind };

/** Editable list of rows with add/remove buttons. */
function Rows<T>({
  rows,
  setRows,
  blank,
  render,
  addLabel,
}: {
  rows: T[];
  setRows: (rows: T[]) => void;
  blank: T;
  render: (row: T, update: (patch: Partial<T>) => void) => ReactNode;
  addLabel: string;
}) {
  return (
    <div className="rows-editor">
      {rows.map((row, i) => (
        <div className="r" key={i}>
          {render(row, (patch) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r))))}
          <button type="button" className="ghost icon" aria-label="Remove" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
            <X />
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="ghost" onClick={() => setRows([...rows, { ...blank }])}>
          <Plus /> {addLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * The service's settings: used inline on the site's Settings tab and inside the
 * "Add service" / "Edit service" dialog on the Services page.
 */
export default function ServiceForm({ service, groups, defaultGroupId, onSaved, onCancel }: Props) {
  const { data: shared } = useServices();
  const [form, setForm] = useState({
    name: service?.name ?? "",
    group_id: service ? service.group_id : (defaultGroupId ?? groups[0]?.id ?? null),
    icon: service?.icon ?? "",
    icon_auto: service ? service.icon_auto : true,
    description: service?.description ?? "",
    ip: service?.ip ?? "",
    host: service?.host ?? "",
    notes: service?.notes ?? "",
    tags: (service?.tags ?? []).join(", "),
    show_on_dashboard: service?.show_on_dashboard ?? true,
    owner_id: service?.owner_id ?? (null as number | null),
    version: service?.version ?? "",
    last_updated_on: service?.last_updated_on ?? "",
    update_notes: service?.update_notes ?? "",
    mac: service?.mac ?? "",
    wol_broadcast: service?.wol_broadcast ?? "",
  });
  const [links, setLinks] = useState<ServiceLink[]>(
    service?.links?.length ? service.links : service?.url ? [{ label: "Web UI", url: service.url, icon: null }] : [],
  );
  const [ports, setPorts] = useState<ServicePort[]>(service?.ports ?? []);
  const [commands, setCommands] = useState<ServiceCommand[]>(service?.commands ?? []);
  const [deps, setDeps] = useState<Dep[]>((service?.dependencies ?? []).map((d) => ({ id: d.id, kind: d.kind })));
  const { prefs, savePrefs } = useAuth();
  const wasPinned = !!service && (prefs.pinned ?? []).includes(service.id);
  const [pin, setPin] = useState(wasPinned);
  const [guestKey, setGuestKey] = useState(
    service?.proxmox ? `${service.proxmox.connection_id}|${service.proxmox.node}|${service.proxmox.kind}|${service.proxmox.vmid}` : "",
  );
  const [inventory, setInventory] = useState<PveConnectionResources[]>([]);
  const [people, setPeople] = useState<DirectoryUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<{ connections: PveConnectionResources[] }>("/proxmox/resources")
      .then((r) => setInventory(r.connections))
      .catch(() => {});
    api
      .get<DirectoryUser[]>("/users/directory")
      .then(setPeople)
      .catch(() => {});
  }, []);

  const set = (k: keyof typeof form, v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const others = (shared?.services ?? []).filter((s) => s.id !== service?.id).sort((a, b) => a.name.localeCompare(b.name));

  const save = async () => {
    setError(null);
    setBusy(true);
    const [cid, node, kind, vmid] = guestKey.split("|");
    const body = {
      ...form,
      icon: form.icon || null,
      description: form.description || null,
      ip: form.ip || null,
      host: form.host || null,
      notes: form.notes || null,
      version: form.version || null,
      last_updated_on: form.last_updated_on || null,
      update_notes: form.update_notes || null,
      mac: form.mac.trim() || null,
      wol_broadcast: form.wol_broadcast.trim() || null,
      tags: form.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      links: links.filter((l) => l.url.trim()).map((l) => ({ ...l, label: l.label.trim() || "Link", url: l.url.trim() })),
      ports: ports.filter((p) => p.port),
      commands: commands.filter((c) => c.command.trim()).map((c) => ({ ...c, label: c.label.trim() || "Command" })),
      dependencies: deps.filter((d) => d.id),
      proxmox: guestKey ? { connection_id: Number(cid), node, kind, vmid: Number(vmid) } : null,
    };
    try {
      const saved = service ? await api.put<Service>(`/services/${service.id}`, body) : await api.post<Service>("/services", body);
      if (pin !== wasPinned) {
        const list = (prefs.pinned ?? []).filter((id) => id !== saved.id);
        await savePrefs({ pinned: pin ? [...list, saved.id] : list }).catch(() => {});
      }
      onSaved(saved);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="form-grid">
        <label className="field">
          Name
          <input value={form.name} onChange={(e) => set("name", e.target.value)} autoFocus={!service} />
        </label>
        <label className="field">
          Group
          <select value={form.group_id ?? ""} onChange={(e) => set("group_id", e.target.value ? Number(e.target.value) : null)}>
            <option value="">Ungrouped</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        <LogoField
          icon={form.icon}
          auto={form.icon_auto}
          hints={{
            name: form.name,
            urls: links.map((l) => l.url.trim()).filter(Boolean),
            host: form.host || null,
            ports: ports.map((p) => p.port).filter(Boolean),
            widget_types: (service?.widgets ?? []).map((w) => w.type),
            description: form.description || null,
          }}
          onChange={(icon, auto) => setForm((f) => ({ ...f, icon, icon_auto: auto }))}
        />
        <label className="field">
          Tags
          <input value={form.tags} onChange={(e) => set("tags", e.target.value)} placeholder="media, arr" />
        </label>
        <label className="field full">
          Description
          <input value={form.description} onChange={(e) => set("description", e.target.value)} />
        </label>

        <div className="field full">
          <div className="section-title">Links</div>
          <span className="field-help">The first link is what the card's ↗ button opens.</span>
          <Rows
            rows={links}
            setRows={setLinks}
            blank={{ label: "", url: "", icon: null }}
            addLabel="Add link"
            render={(l, up) => (
              <>
                <input
                  className="narrow basis-130"
                  value={l.label}
                  onChange={(e) => up({ label: e.target.value })}
                  placeholder="Web UI"
                  aria-label="Label"
                />
                <input value={l.url} onChange={(e) => up({ url: e.target.value })} placeholder="http://10.0.0.20:8989" aria-label="URL" />
              </>
            )}
          />
        </div>

        <div className="section-title full">Connection</div>
        <label className="field">
          Host
          <input value={form.host} onChange={(e) => set("host", e.target.value)} placeholder="sonarr.lan" />
        </label>
        <label className="field">
          IP
          <input value={form.ip} onChange={(e) => set("ip", e.target.value)} placeholder="10.0.0.20" />
        </label>
        <label className="field">
          MAC address
          <input value={form.mac} onChange={(e) => set("mac", e.target.value)} placeholder="AA:BB:CC:DD:EE:FF" maxLength={17} />
          <span className="field-help">For Wake-on-LAN (optional)</span>
        </label>
        <label className="field">
          Wake-on-LAN broadcast
          <input value={form.wol_broadcast} onChange={(e) => set("wol_broadcast", e.target.value)} placeholder="192.168.1.255" />
          <span className="field-help">Your LAN's broadcast address; blank sends to 255.255.255.255</span>
        </label>
        <div className="field">
          Ports
          <Rows
            rows={ports}
            setRows={setPorts}
            blank={{ port: 0, protocol: "tcp", label: "" }}
            addLabel="Add port"
            render={(p, up) => (
              <>
                <input
                  className="narrow"
                  type="number"
                  min={1}
                  max={65535}
                  value={p.port || ""}
                  onChange={(e) => up({ port: Number(e.target.value) })}
                  placeholder="8989"
                  aria-label="Port"
                />
                <select
                  className="narrow basis-70"
                  value={p.protocol}
                  onChange={(e) => up({ protocol: e.target.value as "tcp" | "udp" })}
                  aria-label="Protocol"
                >
                  <option value="tcp">TCP</option>
                  <option value="udp">UDP</option>
                </select>
                <input value={p.label ?? ""} onChange={(e) => up({ label: e.target.value })} placeholder="Web UI" aria-label="Label" />
              </>
            )}
          />
        </div>
        <div className="field">
          Commands
          <Rows
            rows={commands}
            setRows={setCommands}
            blank={{ label: "", command: "" }}
            addLabel="Add command"
            render={(c, up) => (
              <>
                <input
                  className="narrow basis-90"
                  value={c.label}
                  onChange={(e) => up({ label: e.target.value })}
                  placeholder="SSH"
                  aria-label="Label"
                />
                <input
                  className="mono"
                  value={c.command}
                  onChange={(e) => up({ command: e.target.value })}
                  placeholder="ssh root@10.0.0.20"
                  aria-label="Command"
                />
              </>
            )}
          />
        </div>
        <label className="field full">
          Proxmox guest
          <select value={guestKey} onChange={(e) => setGuestKey(e.target.value)}>
            <option value="">Not linked</option>
            {inventory.map((c) => (
              <optgroup key={c.id} label={c.name}>
                {c.guests.map((g) => (
                  <option key={g.id} value={`${c.id}|${g.node}|${g.type}|${g.vmid}`}>
                    {g.vmid} · {g.name} ({g.type} on {g.node})
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <span className="field-help">Shows the container/VM's status, power controls, backups and Proxmox tasks on the site.</span>
        </label>

        <div className="field full">
          <div className="section-title">Dependencies</div>
          <span className="field-help">If one of these is down, this service shows as degraded instead of a plain status dot.</span>
          <Rows
            rows={deps}
            setRows={setDeps}
            blank={{ id: 0, kind: "depends_on" }}
            addLabel="Add dependency"
            render={(d, up) => (
              <>
                <select
                  className="narrow basis-130"
                  value={d.kind}
                  onChange={(e) => up({ kind: e.target.value as DependencyKind })}
                  aria-label="Kind"
                >
                  <option value="depends_on">Depends on</option>
                  <option value="runs_on">Runs on</option>
                </select>
                <select value={d.id || ""} onChange={(e) => up({ id: Number(e.target.value) })} aria-label="Service">
                  <option value="">Choose a service…</option>
                  {others.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          />
        </div>

        <div className="section-title full">Owner and lifecycle</div>
        <label className="field">
          Owner
          <select value={form.owner_id ?? ""} onChange={(e) => set("owner_id", e.target.value ? Number(e.target.value) : null)}>
            <option value="">Nobody</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name || p.username}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Version
          <input value={form.version} onChange={(e) => set("version", e.target.value)} placeholder="4.0.11" />
        </label>
        <label className="field">
          Last updated
          <input type="date" value={form.last_updated_on} onChange={(e) => set("last_updated_on", e.target.value)} />
        </label>
        <div />
        <label className="field full">
          How to update
          <textarea
            rows={2}
            value={form.update_notes}
            onChange={(e) => set("update_notes", e.target.value)}
            placeholder="docker compose pull && docker compose up -d"
          />
        </label>

        <label className="field full">
          Notes
          <textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={3} />
        </label>
        <label className="check">
          <input type="checkbox" checked={pin} onChange={(e) => setPin(e.target.checked)} />
          Pin to my sidebar
        </label>
        <label className="check">
          <input type="checkbox" checked={!form.show_on_dashboard} onChange={(e) => set("show_on_dashboard", !e.target.checked)} />
          Hide from Services list
        </label>
      </div>
      {error && <div className="error-text">{error}</div>}
      <div className="row end">
        {onCancel && <button onClick={onCancel}>Cancel</button>}
        <button className="primary" disabled={!form.name.trim() || busy} onClick={save}>
          {service ? "Save changes" : "Add service"}
        </button>
      </div>
    </div>
  );
}
