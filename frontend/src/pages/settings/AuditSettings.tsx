import { Fragment, useEffect, useState } from "react";
import { Download } from "lucide-react";
import { api, type AuditEntry } from "../../lib/api";
import { errMsg } from "../../components/common";
import { TimeAgo, DateTime } from "../../ui";

interface Filters {
  user: string;
  action: string;
  since: string;
  until: string;
}

/** Local dates from the date inputs → the API's ISO times ("until" includes the whole day). */
function query(f: Filters): string {
  const p = new URLSearchParams();
  if (f.user) p.set("user", f.user);
  if (f.action) p.set("action", f.action);
  if (f.since) p.set("since", new Date(`${f.since}T00:00:00`).toISOString());
  if (f.until) {
    const end = new Date(`${f.until}T00:00:00`);
    end.setDate(end.getDate() + 1);
    p.set("until", end.toISOString());
  }
  return p.toString();
}

/** Action groups for the filter: "vault." matches every vault action. */
const groupsOf = (actions: string[]) => [...new Set(actions.map((a) => a.split(".")[0]))].sort();

export default function AuditSettings() {
  const [f, setF] = useState<Filters>({ user: "", action: "", since: "", until: "" });
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [facets, setFacets] = useState<{ users: string[]; actions: string[] }>({ users: [], actions: [] });
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    api
      .get<typeof facets>("/audit/facets")
      .then(setFacets)
      .catch(() => {});
  }, []);

  const load = async (before?: number) => {
    setLoading(true);
    setError(null);
    try {
      const qs = query(f);
      const r = await api.get<{ entries: AuditEntry[]; next_before: number | null }>(
        `/audit?limit=100${qs ? `&${qs}` : ""}${before ? `&before=${before}` : ""}`,
      );
      setRows((x) => (before ? [...x, ...r.entries] : r.entries));
      setNext(r.next_before);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, [f]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k: keyof Filters, v: string) => setF((x) => ({ ...x, [k]: v }));
  const filtered = Object.values(f).some(Boolean);
  const qs = query(f);

  return (
    <div className="glass panel scroll-x">
      <div className="panel-head">
        <h3>Audit log</h3>
        <div className="grow" />
        <a className="btn" href={`/api/audit.csv${qs ? `?${qs}` : ""}`} download>
          <Download /> Export CSV
        </a>
      </div>
      <div className="row wrap mb-12">
        <select className="w-auto" value={f.user} onChange={(e) => set("user", e.target.value)} aria-label="User">
          <option value="">Every user</option>
          <option value="(system)">The hub itself</option>
          {facets.users.map((u) => (
            <option key={u} value={u}>
              {u}
            </option>
          ))}
        </select>
        <select className="w-auto" value={f.action} onChange={(e) => set("action", e.target.value)} aria-label="Action">
          <option value="">Every action</option>
          {groupsOf(facets.actions).map((g) => (
            <optgroup key={g} label={g}>
              <option value={`${g}.`}>All {g} actions</option>
              {facets.actions
                .filter((a) => a.startsWith(`${g}.`))
                .map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        <label className="row subtle gap-6">
          From <input type="date" value={f.since} onChange={(e) => set("since", e.target.value)} />
        </label>
        <label className="row subtle gap-6">
          to <input type="date" value={f.until} onChange={(e) => set("until", e.target.value)} />
        </label>
        {filtered && (
          <button className="ghost" onClick={() => setF({ user: "", action: "", since: "", until: "" })}>
            Clear
          </button>
        )}
      </div>
      {error && <div className="error-text">{error}</div>}
      <table className="list">
        <thead>
          <tr>
            <th>When</th>
            <th>User</th>
            <th>Action</th>
            <th>Target</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.id}>
              <tr className="clickable" onClick={() => setOpen(open === r.id ? null : r.id)}>
                <td className="subtle">
                  <TimeAgo iso={r.created_at} />
                </td>
                <td>{r.user ?? <span className="faint">hub</span>}</td>
                <td>
                  <code>{r.action}</code>
                </td>
                <td className="subtle">{r.target}</td>
                <td className="faint">{r.ip}</td>
              </tr>
              {open === r.id && (
                <tr>
                  <td colSpan={5}>
                    <div className="faint fs-sm">
                      <DateTime iso={r.created_at} />
                    </div>
                    <pre className="task-log max-h-220">{JSON.stringify(r.detail ?? {}, null, 2)}</pre>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={5} className="subtle">
                {filtered ? "Nothing matches these filters." : "Nothing recorded yet."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="row mt-12">
        <span className="faint fs-sm">{rows.length} shown</span>
        <div className="grow" />
        {next && (
          <button disabled={loading} onClick={() => load(next)}>
            {loading ? "Loading…" : "Load older"}
          </button>
        )}
      </div>
    </div>
  );
}
