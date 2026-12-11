import { useState } from "react";
import { LineChart, Pencil } from "lucide-react";
import { api, type Service, type ServiceGrafana } from "../../lib/api";
import { serviceValues } from "../../lib/grafana";
import { DashboardPicker, GrafanaFrame, VarsEditor } from "../Grafana";
import { errMsg } from "../common";
import { Dialog, EmptyState } from "../../ui";

/** A whole Grafana dashboard for this service, in kiosk mode, with its variables filled from
 *  the service. One "Node exporter" dashboard can serve every service this way. */
export default function MetricsTab({ service, editor, onSaved }: { service: Service; editor: boolean; onSaved: (s: Service) => void }) {
  const [editing, setEditing] = useState(false);
  const g = service.grafana && "dashboard_uid" in service.grafana ? (service.grafana as ServiceGrafana) : null;

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>{g?.dashboard_title || "Metrics"}</h3>
        <div className="grow" />
        {editor && (
          <button onClick={() => setEditing(true)}>
            <Pencil /> {g ? "Change dashboard" : "Link a dashboard"}
          </button>
        )}
      </div>
      {g ? (
        <GrafanaFrame uid={g.dashboard_uid} vars={g.vars} values={serviceValues(service)} title={`${service.name} metrics`} />
      ) : (
        <EmptyState icon={<LineChart />}>
          No Grafana dashboard is linked to {service.name}.
          {editor ? " Link one and map its variables (for example instance = {{ip}}:9100)." : " An editor can link one."}
        </EmptyState>
      )}
      {editing && (
        <DashboardDialog
          service={service}
          current={g}
          onClose={() => setEditing(false)}
          onSaved={(s) => {
            setEditing(false);
            onSaved(s);
          }}
        />
      )}
    </div>
  );
}

function DashboardDialog({
  service,
  current,
  onClose,
  onSaved,
}: {
  service: Service;
  current: ServiceGrafana | null;
  onClose: () => void;
  onSaved: (s: Service) => void;
}) {
  const [uid, setUid] = useState<string | null>(current?.dashboard_uid ?? null);
  const [title, setTitle] = useState<string | null>(current?.dashboard_title ?? null);
  const [vars, setVars] = useState<Record<string, string>>(current?.vars ?? {});
  const [error, setError] = useState<string | null>(null);

  const save = async (unlink = false) => {
    try {
      const body = unlink || !uid ? { dashboard_uid: null, vars: {} } : { dashboard_uid: uid, dashboard_title: title, vars };
      onSaved(await api.put<Service>(`/services/${service.id}/grafana`, body));
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Dialog title="Metrics dashboard" onClose={onClose} wide>
      <div className="stack">
        <label className="field">
          Grafana dashboard
          <DashboardPicker
            value={uid}
            onChange={(d) => {
              setUid(d?.uid ?? null);
              setTitle(d?.title ?? null);
            }}
          />
        </label>
        <div className="field">
          Variables
          <VarsEditor key={uid ?? ""} uid={uid} value={vars} onChange={setVars} />
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {current && (
            <button className="danger" onClick={() => save(true)}>
              Unlink
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!uid} onClick={() => save()}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}
