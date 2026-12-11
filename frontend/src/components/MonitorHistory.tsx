import { useState } from "react";
import { api } from "../lib/api";
import { usePoll } from "./common";
import { formatDateTime } from "../lib/format";

interface ResultRow {
  checked_at: string;
  status: string;
  latency_ms: number | null;
}

const SLOTS = 40;

/** Bars for the last 40 checks: height is latency, colour is status. Slots with no check yet are
 * drawn empty on the left, so a short history reads as short. */
export default function MonitorHistory({ id, refreshKey }: { id: number; refreshKey?: unknown }) {
  const [rows, setRows] = useState<ResultRow[]>([]);
  usePoll(
    () => {
      api
        .get<ResultRow[]>(`/monitors/${id}/results?limit=40`)
        .then(setRows)
        .catch(() => {});
    },
    60000,
    [id, refreshKey],
  );
  const max = Math.max(1, ...rows.map((r) => r.latency_ms ?? 0));
  return (
    <div
      className="sparkline w-160"
      title={rows.length < SLOTS ? `${rows.length} of the last ${SLOTS} checks so far` : `Last ${SLOTS} checks`}
    >
      {Array.from({ length: Math.max(0, SLOTS - rows.length) }, (_, i) => (
        <span key={`e${i}`} className="no-check" />
      ))}
      {rows.slice(-SLOTS).map((r, i) => (
        <span
          key={i}
          className={r.status}
          style={{ height: `${r.status === "up" ? Math.max(15, ((r.latency_ms ?? 0) / max) * 100) : 100}%` }}
          title={`${formatDateTime(r.checked_at)} · ${r.status}${r.latency_ms != null ? ` · ${r.latency_ms} ms` : ""}`}
        />
      ))}
    </div>
  );
}
