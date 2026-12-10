import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { LineChart, Plus, Settings2, X } from "lucide-react";
import { api, isAdmin, type DashboardRef } from "../lib/api";
import { useAuth } from "../auth";
import { useGrafana } from "../lib/grafana";
import { DashboardPicker, GrafanaFrame, VarsEditor } from "../components/Grafana";
import { Empty, Modal, errMsg } from "../components/common";

/** Grafana dashboards picked by an admin (Proxmox overview, Network, Power…), one per tab. */
export default function MetricsPage() {
  const { user } = useAuth();
  const admin = isAdmin(user);
  const { embed, reload } = useGrafana();
  const [params, setParams] = useSearchParams();
  const [managing, setManaging] = useState(false);
  const dashboards = embed.metrics_dashboards ?? [];
  const current = dashboards.find((d) => d.uid === params.get("d")) ?? dashboards[0];

  if (!embed.connected) {
    return (
      <div>
        <div className="page-head"><h1>Metrics</h1></div>
        <div className="glass panel"><Empty icon={<LineChart />}>Grafana isn't connected. An admin can connect it in Settings → Integrations.</Empty></div>
      </div>
    );
  }

  return (
    <div>
      <div className="page-head">
        <h1>Metrics</h1>
        <div className="grow" />
        {admin && <button onClick={() => setManaging(true)}><Settings2 /> Dashboards</button>}
      </div>
      {dashboards.length > 1 && (
        <div className="tabs" role="tablist">
          <div className="segmented">
            {dashboards.map((d) => (
              <button key={d.uid} role="tab" aria-selected={current?.uid === d.uid} className={current?.uid === d.uid ? "on" : ""}
                onClick={() => setParams({ d: d.uid })}>{d.title}</button>
            ))}
          </div>
        </div>
      )}
      <div className="glass panel">
        {current ? (
          <GrafanaFrame key={current.uid} uid={current.uid} vars={current.vars} title={current.title} height={Math.max(560, window.innerHeight - 260)} />
        ) : (
          <Empty icon={<LineChart />}>
            No dashboards on this page yet.{admin ? " Add the ones you look at most, such as a Proxmox overview." : " An admin can add some."}
          </Empty>
        )}
      </div>
      {managing && (
        <ManageDialog dashboards={dashboards} onClose={() => setManaging(false)} onSaved={async () => { setManaging(false); await reload(); }} />
      )}
    </div>
  );
}

function ManageDialog({ dashboards, onClose, onSaved }: { dashboards: DashboardRef[]; onClose: () => void; onSaved: () => void }) {
  const [list, setList] = useState<DashboardRef[]>(dashboards);
  const [adding, setAdding] = useState<DashboardRef | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    try {
      await api.put("/integrations/grafana/metrics-dashboards", { dashboards: list });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  return (
    <Modal title="Metrics dashboards" onClose={onClose} wide>
      <div className="stack">
        <table className="list"><tbody>
          {list.map((d, i) => (
            <tr key={d.uid}>
              <td style={{ fontWeight: 600 }}>{d.title}</td>
              <td className="subtle">{Object.entries(d.vars).map(([k, v]) => `${k}=${v}`).join(", ")}</td>
              <td style={{ textAlign: "right" }}>
                <button className="ghost icon" aria-label={`Remove ${d.title}`} onClick={() => setList(list.filter((_, j) => j !== i))}><X /></button>
              </td>
            </tr>
          ))}
        </tbody></table>
        {list.length === 0 && <div className="subtle">No dashboards yet.</div>}
        {adding ? (
          <div className="glass panel stack">
            <label className="field">
              Dashboard
              <DashboardPicker value={adding.uid || null} onChange={(d) => setAdding({ uid: d?.uid ?? "", title: d?.title ?? "", vars: {} })} />
            </label>
            {adding.uid && (
              <>
                <label className="field">Tab name<input value={adding.title} onChange={(e) => setAdding({ ...adding, title: e.target.value })} /></label>
                <div className="field">Variables (optional)<VarsEditor key={adding.uid} uid={adding.uid} value={adding.vars} onChange={(vars) => setAdding({ ...adding, vars })} /></div>
              </>
            )}
            <div className="row end">
              <button onClick={() => setAdding(null)}>Cancel</button>
              <button className="primary" disabled={!adding.uid || !adding.title || list.some((d) => d.uid === adding.uid)}
                onClick={() => { setList([...list, adding]); setAdding(null); }}>Add</button>
            </div>
          </div>
        ) : (
          <div><button className="ghost" onClick={() => setAdding({ uid: "", title: "", vars: {} })}><Plus /> Add a dashboard</button></div>
        )}
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
