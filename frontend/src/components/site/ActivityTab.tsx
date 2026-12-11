import { useState } from "react";
import { History } from "lucide-react";
import { api, type ActivityEntry, type Service } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { Dot, errMsg, usePoll } from "../common";
import { EmptyState, TimeAgo } from "../../ui";
import { IncidentList } from "../Incidents";

const FILTERS: { key: ActivityEntry["category"] | "all"; label: string; editorOnly?: boolean }[] = [
  { key: "all", label: "All" },
  { key: "monitors", label: "Outages" },
  { key: "proxmox", label: "Proxmox" },
  { key: "changes", label: "Changes" },
  { key: "docs", label: "Docs" },
  { key: "vault", label: "Vault", editorOnly: true },
  { key: "maintenance", label: "Maintenance" },
];

const DOT: Record<ActivityEntry["severity"], string | undefined> = { good: "up", bad: "down", warn: "warn", info: undefined };

function describe(e: ActivityEntry): string | null {
  const d = e.detail as Record<string, string | boolean | null | undefined>;
  switch (e.category) {
    case "monitors":
      return [e.target, d.message].filter(Boolean).join(": ");
    case "maintenance":
      return (
        [d.reason, d.until ? `until ${formatDateTime(String(d.until))}` : null, d.automatic ? "ended at its end time" : null]
          .filter(Boolean)
          .join(" · ") || null
      );
    case "proxmox":
      if (e.source === "proxmox") return [d.node, d.running ? "running" : d.status].filter(Boolean).join(" · ");
      return e.target;
    case "vault":
    case "docs":
      return e.target?.replace(/^\d+\//, "") ?? null;
    default:
      return null;
  }
}

/** One timeline for the service: edits, vault and doc changes, power actions, outages, Proxmox tasks, maintenance. */
export default function ActivityTab({ service, editor }: { service: Service; editor: boolean }) {
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [pveError, setPveError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["key"]>("all");

  usePoll(
    () => {
      api
        .get<{ entries: ActivityEntry[]; proxmox_error: string | null }>(`/services/${service.id}/activity?limit=200`)
        .then((r) => {
          setEntries(r.entries);
          setPveError(r.proxmox_error);
          setError(null);
        })
        .catch((e) => setError(errMsg(e)));
    },
    30000,
    [service.id],
  );

  const shown = (entries ?? []).filter((e) => filter === "all" || e.category === filter);
  return (
    <div className="stack">
      <IncidentList serviceId={service.id} limit={20} />
      <div className="glass panel">
        <div className="panel-head">
          <h3>Activity</h3>
          <div className="grow" />
          <div className="segmented">
            {FILTERS.filter((f) => editor || !f.editorOnly).map((f) => (
              <button key={f.key} className={filter === f.key ? "on" : ""} onClick={() => setFilter(f.key)}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
        {error && <div className="error-text">{error}</div>}
        {pveError && <div className="banner warn">Couldn't load Proxmox tasks: {pveError}</div>}
        {entries && shown.length === 0 && <EmptyState icon={<History />}>Nothing here yet.</EmptyState>}
        <ul className="timeline">
          {shown.map((e, i) => {
            const more = describe(e);
            return (
              <li key={`${e.at}-${i}`}>
                <Dot status={DOT[e.severity]} />
                <div>
                  <div className="what">
                    {e.title}
                    {e.user && <span className="faint"> · {e.user}</span>}
                  </div>
                  {more && <div className="meta">{more}</div>}
                </div>
                <div className="when">
                  <TimeAgo iso={e.at} />
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
