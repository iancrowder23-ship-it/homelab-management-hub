import { useState } from "react";
import { api, type Service } from "../../lib/api";
import { errMsg } from "../common";
import { Dialog } from "../../ui";

/** A `datetime-local` value (local time, no zone) for a Date. */
function localInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const PRESETS: { label: string; hours: number }[] = [
  { label: "1 hour", hours: 1 },
  { label: "4 hours", hours: 4 },
  { label: "24 hours", hours: 24 },
];

/** Start, change or end maintenance. While it's on, monitors run but don't alert. */
export default function MaintenanceDialog({ service, onClose, onSaved }: { service: Service; onClose: () => void; onSaved: () => void }) {
  const m = service.maintenance;
  const [reason, setReason] = useState(m?.reason ?? "");
  const [until, setUntil] = useState(m?.until ? localInput(new Date(m.until)) : "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/services/${service.id}/maintenance`, {
        enabled,
        reason: reason.trim() || null,
        // The browser reads datetime-local as local time; send it as an absolute time.
        until: enabled && until ? new Date(until).toISOString() : null,
      });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <Dialog title={m ? `Maintenance on ${service.name}` : `Start maintenance on ${service.name}`} onClose={onClose}>
      <div className="stack">
        <div className="subtle">
          Monitors keep running but don't send alerts. The card shows a maintenance badge, and the start and end are recorded in Activity.
          If it's still down when maintenance ends, you'll be alerted then.
        </div>
        <label className="field">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Upgrading to v5" autoFocus />
        </label>
        <label className="field">
          Ends
          <input type="datetime-local" value={until} min={localInput(new Date())} onChange={(e) => setUntil(e.target.value)} />
          <span className="field-help">Leave empty to end it yourself.</span>
        </label>
        <div className="row">
          {PRESETS.map((p) => (
            <button key={p.label} className="ghost" onClick={() => setUntil(localInput(new Date(Date.now() + p.hours * 3600_000)))}>
              {p.label}
            </button>
          ))}
          {until && (
            <button className="ghost" onClick={() => setUntil("")}>
              No end time
            </button>
          )}
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {m && (
            <button className="danger" disabled={busy} onClick={() => send(false)}>
              End maintenance
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy} onClick={() => send(true)}>
            {m ? "Save" : "Start maintenance"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
