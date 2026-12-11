import { useState } from "react";
import { Link } from "react-router-dom";
import { CircleCheck, NotebookPen, Plus } from "lucide-react";
import { api, canEdit, servicePath, type Incident } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { Dot, Markdown, errMsg, usePoll } from "./common";
import { Dialog, EmptyState, ErrorState, Skeleton, TimeAgo, DateTime, useConfirm } from "../ui";

const duration = (min: number) =>
  min < 60
    ? `${min} min`
    : min < 1440
      ? `${Math.floor(min / 60)} h ${min % 60} min`
      : `${Math.floor(min / 1440)} d ${Math.floor((min % 1440) / 60)} h`;

const localInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function IncidentEditor({
  incident,
  serviceId,
  onClose,
  onSaved,
}: {
  incident?: Incident;
  serviceId?: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const confirm = useConfirm();
  const { data } = useServices();
  const [f, setF] = useState({
    title: incident?.title ?? "",
    service_id: incident?.service_id ?? serviceId ?? null,
    severity: incident?.severity ?? "down",
    status: incident?.status ?? "open",
    started_at: localInput(incident?.started_at ?? new Date().toISOString()),
    resolved_at: localInput(incident?.resolved_at ?? null),
    cause: incident?.cause ?? "",
    notes: incident?.notes ?? "",
  });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const save = async (resolve = false) => {
    setError(null);
    const status = resolve ? "resolved" : f.status;
    const body = {
      ...f,
      status,
      cause: f.cause || null,
      notes: f.notes || null,
      started_at: f.started_at ? new Date(f.started_at).toISOString() : null,
      resolved_at: status === "resolved" && f.resolved_at ? new Date(f.resolved_at).toISOString() : null,
    };
    try {
      if (incident) await api.put(`/incidents/${incident.id}`, body);
      else await api.post("/incidents", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async () => {
    if (!incident || !(await confirm({ title: `Delete “${incident.title}”?`, message: "Its notes go too." }))) return;
    await api.del(`/incidents/${incident.id}`);
    onSaved();
  };
  return (
    <Dialog title={incident ? "Incident" : "Log an incident"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          <label className="field full">
            What happened
            <input
              value={f.title}
              placeholder="Jellyfin unreachable after the kernel update"
              onChange={(e) => set("title", e.target.value)}
            />
          </label>
          <label className="field">
            Service
            <select value={f.service_id ?? ""} onChange={(e) => set("service_id", e.target.value ? Number(e.target.value) : null)}>
              <option value="">None</option>
              {(data?.services ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Severity
            <select value={f.severity} onChange={(e) => set("severity", e.target.value)}>
              <option value="down">Outage</option>
              <option value="warn">Degraded</option>
              <option value="info">Note</option>
            </select>
          </label>
          <label className="field">
            Started
            <input type="datetime-local" value={f.started_at} onChange={(e) => set("started_at", e.target.value)} />
          </label>
          {f.status === "resolved" && (
            <label className="field">
              Resolved
              <input type="datetime-local" value={f.resolved_at} onChange={(e) => set("resolved_at", e.target.value)} />
            </label>
          )}
          <label className="field full">
            Cause
            <input value={f.cause} placeholder="One line, for the list" onChange={(e) => set("cause", e.target.value)} />
          </label>
          <label className="field full">
            Notes (Markdown)
            <textarea
              rows={6}
              value={f.notes}
              placeholder="What you checked, what fixed it, what to do next time"
              onChange={(e) => set("notes", e.target.value)}
            />
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {incident && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          {f.status === "open" && incident && (
            <button onClick={() => save(true)}>
              <CircleCheck /> Resolve
            </button>
          )}
          <button className="primary" disabled={!f.title.trim()} onClick={() => save()}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Incidents, newest first: opened and resolved by monitors, or logged by hand, with notes. */
export function IncidentList({ serviceId, limit = 100 }: { serviceId?: number; limit?: number }) {
  const { user } = useAuth();
  const editor = canEdit(user);
  const [rows, setRows] = useState<Incident[] | null>(null);
  const [modal, setModal] = useState<{ incident?: Incident } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const load = () => api.get<Incident[]>(`/incidents?limit=${limit}${serviceId ? `&service_id=${serviceId}` : ""}`).then(setRows);
  const { error, retry } = usePoll(load, 30000, [serviceId]);
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Incidents</h3>
        <div className="grow" />
        {editor && (
          <button onClick={() => setModal({})}>
            <Plus /> Log incident
          </button>
        )}
      </div>
      {error && <ErrorState inline error={error} onRetry={retry} />}
      {!rows && !error && <Skeleton lines={3} />}
      {rows && rows.length === 0 && (
        <EmptyState icon={<NotebookPen />}>
          No incidents yet. When a monitor alerts, an incident opens here, and closes when it recovers.
        </EmptyState>
      )}
      {rows && rows.length > 0 && (
        <table className="list">
          <tbody>
            {rows.map((i) => (
              <tr key={i.id}>
                <td className="w-20">
                  <Dot status={i.status === "resolved" ? "up" : i.severity === "info" ? "unknown" : i.severity} />
                </td>
                <td>
                  <div className="strong">
                    {i.title}
                    {i.status === "open" && <span className="pill ml-6">open</span>}
                  </div>
                  <div className="faint fs-sm">
                    {i.service && !serviceId && (
                      <>
                        <Link to={servicePath(i.service.slug, "activity")}>{i.service.name}</Link> ·{" "}
                      </>
                    )}
                    <DateTime iso={i.started_at} /> · {duration(i.minutes)}
                    {i.status === "open" ? " so far" : ""}
                    {i.automatic ? " · from a monitor" : ""}
                  </div>
                  {i.cause && <div className="subtle fs-md">{i.cause}</div>}
                  {i.notes && (
                    <button className="link fs-sm" aria-expanded={open === i.id} onClick={() => setOpen(open === i.id ? null : i.id)}>
                      {open === i.id ? "Hide notes" : "Notes"}
                    </button>
                  )}
                  {open === i.id && i.notes && (
                    <div className="mt-4">
                      <Markdown>{i.notes}</Markdown>
                    </div>
                  )}
                </td>
                <td className="subtle fs-md nowrap">
                  {i.resolved_at ? (
                    <>
                      resolved <TimeAgo iso={i.resolved_at} />
                    </>
                  ) : (
                    ""
                  )}
                </td>
                <td className="text-right">
                  {editor && (
                    <button className="ghost" onClick={() => setModal({ incident: i })}>
                      {i.cause || i.notes ? "Edit" : "Add notes"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {modal && (
        <IncidentEditor
          incident={modal.incident}
          serviceId={serviceId}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            load();
          }}
        />
      )}
    </div>
  );
}
