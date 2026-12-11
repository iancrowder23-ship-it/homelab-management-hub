import { useEffect, useState } from "react";
import { api, type Group, type Service, type ServiceTemplate } from "../lib/api";
import { useAuth } from "../auth";
import { ServiceIcon, errMsg } from "./common";
import ServiceForm from "./ServiceForm";
import { Dialog, ConfirmDialog, ErrorState, Skeleton } from "../ui";

interface Props {
  service?: Service;
  groups: Group[];
  defaultGroupId?: number | null;
  onClose: () => void;
  /** `fromTemplate` is true for a service made from a template (its widget still needs an API key). */
  onSaved: (s: Service, opts?: { fromTemplate?: boolean }) => void;
  onDeleted?: () => void;
}

/** "Add service → from template": the template fills in the icon, a widget, a monitor and a runbook. */
function FromTemplate({
  groups,
  defaultGroupId,
  onCreated,
  onCancel,
}: {
  groups: Group[];
  defaultGroupId?: number | null;
  onCreated: (s: Service) => void;
  onCancel: () => void;
}) {
  const [templates, setTemplates] = useState<ServiceTemplate[]>([]);
  const [picked, setPicked] = useState<ServiceTemplate | null>(null);
  const [filter, setFilter] = useState("");
  const [f, setF] = useState<{ name: string; host: string; url: string; group_id: number | null }>({
    name: "",
    host: "",
    url: "",
    group_id: defaultGroupId ?? groups[0]?.id ?? null,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<ServiceTemplate[]>("/service-templates")
      .then(setTemplates)
      .catch((e) => setError(errMsg(e)));
  }, []);

  const shown = templates.filter((t) => `${t.name} ${t.category} ${t.tags.join(" ")}`.toLowerCase().includes(filter.toLowerCase()));
  const create = async () => {
    if (!picked) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(
        await api.post<Service>("/services/from-template", {
          template: picked.key,
          name: f.name || null,
          host: f.host || null,
          url: f.url || null,
          group_id: f.group_id,
        }),
      );
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <input placeholder="Filter templates…" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus />
      <div className="template-grid">
        {shown.map((t) => (
          <button key={t.key} className={picked?.key === t.key ? "on" : ""} onClick={() => setPicked(t)}>
            <ServiceIcon icon={t.icon} name={t.name} />
            <span>
              {t.name}
              <div className="faint fs-xs">{t.description}</div>
            </span>
          </button>
        ))}
      </div>
      {picked && (
        <div className="form-grid">
          <label className="field">
            Name
            <input value={f.name} placeholder={picked.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          </label>
          <label className="field">
            Group
            <select value={f.group_id ?? ""} onChange={(e) => setF({ ...f, group_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Ungrouped</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Host or IP
            <input value={f.host} placeholder="10.0.0.20" onChange={(e) => setF({ ...f, host: e.target.value })} />
            <span className="field-help">
              Uses the usual port: {picked.scheme}://host:{picked.port}
            </span>
          </label>
          <label className="field">
            …or the full URL
            <input
              value={f.url}
              placeholder={`${picked.scheme}://${f.host || "10.0.0.20"}:${picked.port}`}
              onChange={(e) => setF({ ...f, url: e.target.value })}
            />
          </label>
          <div className="field-help full">
            Adds {picked.widget ? "a " + picked.name + " widget (add its API key afterwards), " : ""}an HTTP monitor on {picked.health_path}{" "}
            and a runbook doc.
          </div>
        </div>
      )}
      {error && <div className="error-text">{error}</div>}
      <div className="row end">
        <button onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={!picked || busy} onClick={create}>
          Add {picked?.name ?? "service"}
        </button>
      </div>
    </div>
  );
}

/** Dialog for adding a service (blank or from a template) or editing one from the Services page. */
export default function ServiceEditor({ service, groups, defaultGroupId, onClose, onSaved, onDeleted }: Props) {
  const { prefs, savePrefs } = useAuth();
  const [mode, setMode] = useState<"blank" | "template">("blank");
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The Services page only has the summary of a service; load the full record so saving the
  // form doesn't blank fields it didn't have (notes, ports, commands, owner, MAC...).
  const [full, setFull] = useState<Service | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    if (service)
      api
        .get<Service>(`/services/${service.id}`)
        .then(setFull)
        .catch((e) => setLoadError(errMsg(e)));
  }, [service]);

  const remove = async () => {
    if (!service) return;
    await api.del(`/services/${service.id}`);
    if ((prefs.pinned ?? []).includes(service.id))
      await savePrefs({ pinned: (prefs.pinned ?? []).filter((id) => id !== service.id) }).catch(() => {});
    onDeleted?.();
  };

  return (
    <Dialog title={service ? `Edit ${service.name}` : "Add service"} onClose={onClose} wide>
      {!service && (
        <div className="tabs">
          <div className="segmented">
            <button className={mode === "blank" ? "on" : ""} onClick={() => setMode("blank")}>
              Blank
            </button>
            <button className={mode === "template" ? "on" : ""} onClick={() => setMode("template")}>
              From template
            </button>
          </div>
        </div>
      )}
      {mode === "template" && !service ? (
        <FromTemplate
          groups={groups}
          defaultGroupId={defaultGroupId}
          onCancel={onClose}
          onCreated={(s) => onSaved(s, { fromTemplate: true })}
        />
      ) : service && !full ? (
        loadError ? (
          <ErrorState inline error={loadError} />
        ) : (
          <Skeleton lines={6} />
        )
      ) : (
        <ServiceForm
          service={full ?? undefined}
          groups={groups}
          defaultGroupId={defaultGroupId}
          onSaved={(s) => onSaved(s)}
          onCancel={onClose}
        />
      )}
      {service && (
        <div className="row mt-12">
          <button className="danger" onClick={() => setConfirmDelete(true)}>
            Delete service
          </button>
        </div>
      )}
      {confirmDelete && service && (
        <ConfirmDialog
          title={`Delete ${service.name}?`}
          confirmLabel="Delete service"
          onClose={() => setConfirmDelete(false)}
          onConfirm={remove}
        >
          Its docs, vault items, widgets and monitors are deleted too. This can't be undone.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
