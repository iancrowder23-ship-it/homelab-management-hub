// A guest's notes and tags (Proxmox's description and tags) and its config history.
import { useEffect, useState } from "react";
import { History, Pencil } from "lucide-react";
import { api, type ProxmoxLink } from "../lib/api";
import { diffLines } from "../lib/diff";
import { Markdown, errMsg } from "./common";
import { Dialog, DateTime, Skeleton } from "../ui";

const base = (l: ProxmoxLink) => `/proxmox/${l.connection_id}/${encodeURIComponent(l.node)}/${l.kind}/${l.vmid}`;

/** Notes (Markdown, shown in Proxmox's Summary too) and tags, editable by editors. */
export function GuestNotes({
  link,
  config,
  editor,
  onSaved,
}: {
  link: ProxmoxLink;
  config: Record<string, string | number>;
  editor: boolean;
  onSaved: () => void;
}) {
  const notes = String(config.description ?? "");
  const tags = String(config.tags ?? "")
    .split(/[;, ]/)
    .filter(Boolean);
  const [edit, setEdit] = useState<{ notes: string; tags: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const save = async () => {
    if (!edit) return;
    setError(null);
    try {
      await api.patch(`${base(link)}/meta`, {
        description: edit.notes,
        tags: edit.tags
          .split(/[;, ]+/)
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
      });
      setEdit(null);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Notes and tags</h3>
        <div className="grow" />
        <button className="ghost icon" aria-label="Config history" data-tip="Config history" onClick={() => setHistory(true)}>
          <History />
        </button>
        {editor && !edit && (
          <button
            className="ghost icon"
            aria-label="Edit notes and tags"
            data-tip="Edit"
            onClick={() => setEdit({ notes, tags: tags.join(", ") })}
          >
            <Pencil />
          </button>
        )}
      </div>
      {!edit && (
        <div className="stack gap-6">
          {tags.length > 0 && (
            <div className="row wrap gap-6">
              {tags.map((t) => (
                <span key={t} className="pill">
                  {t}
                </span>
              ))}
            </div>
          )}
          {notes ? <Markdown>{notes}</Markdown> : <div className="faint fs-md">No notes.</div>}
        </div>
      )}
      {edit && (
        <div className="stack">
          <label className="field">
            Tags
            <input value={edit.tags} placeholder="docker, media" onChange={(e) => setEdit({ ...edit, tags: e.target.value })} />
            <span className="field-help">Lowercase letters, numbers, - _ . + ; separate with commas.</span>
          </label>
          <label className="field">
            Notes (Markdown)
            <textarea rows={8} value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} />
          </label>
          {error && <div className="error-text">{error}</div>}
          <div className="row end">
            <button onClick={() => setEdit(null)}>Cancel</button>
            <button className="primary" onClick={save}>
              Save to Proxmox
            </button>
          </div>
        </div>
      )}
      {history && <ConfigHistory link={link} onClose={() => setHistory(false)} />}
    </div>
  );
}

interface Version {
  id: number;
  captured_at: string;
  node: string;
  config: Record<string, string | number>;
}

const asText = (c: Record<string, string | number>) =>
  Object.keys(c)
    .filter((k) => k !== "digest")
    .sort()
    .map((k) => `${k}: ${String(c[k]).replace(/\n/g, "\\n")}`)
    .join("\n");

/** Each recorded version of the config, with what changed from the one before. */
function ConfigHistory({ link, onClose }: { link: ProxmoxLink; onClose: () => void }) {
  const [rows, setRows] = useState<Version[] | string | null>(null);
  const [pick, setPick] = useState(0);
  const path = `${base(link)}/config-history`;
  useEffect(() => {
    api
      .get<Version[]>(path)
      .then(setRows)
      .catch((e) => setRows(errMsg(e)));
  }, [path]);
  const list = Array.isArray(rows) ? rows : [];
  const current = list[pick];
  const previous = list[pick + 1];
  const lines = current ? diffLines(previous ? asText(previous.config) : "", asText(current.config)) : [];
  const changed = lines.filter((l) => l.kind !== "same");
  return (
    <Dialog title="Config history" onClose={onClose} wide>
      {rows === null && <Skeleton lines={4} />}
      {typeof rows === "string" && <div className="error-text">{rows}</div>}
      {list.length > 0 && (
        <div className="stack">
          <div className="subtle fs-md">
            The hub records the config every half hour and when you change it here, and keeps the last 50 versions.
          </div>
          <label className="field">
            Version
            <select value={pick} onChange={(e) => setPick(Number(e.target.value))}>
              {list.map((v, i) => (
                <option key={v.id} value={i}>
                  {new Date(v.captured_at).toLocaleString()}
                  {i === 0 ? " (latest)" : ""}
                </option>
              ))}
            </select>
          </label>
          {current && (
            <div className="faint fs-sm">
              Recorded <DateTime iso={current.captured_at} /> on {current.node}
              {previous
                ? `; ${changed.length} line${changed.length === 1 ? "" : "s"} changed from the version before`
                : "; the oldest kept"}
              .
            </div>
          )}
          <div className="diff-view">
            {(previous ? changed : lines).map((l, i) => (
              <div key={i} className={l.kind}>
                {l.kind === "add" ? "+ " : l.kind === "del" ? "− " : "  "}
                {l.text}
              </div>
            ))}
            {previous && changed.length === 0 && <div className="faint">No changes.</div>}
          </div>
        </div>
      )}
    </Dialog>
  );
}
