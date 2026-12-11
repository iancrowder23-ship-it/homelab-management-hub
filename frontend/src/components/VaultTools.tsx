// Vault → Check passwords (reused, weak, old) and Import from Bitwarden / Vaultwarden.
import { useState } from "react";
import { Link } from "react-router-dom";
import { Upload } from "lucide-react";
import { api, servicePath } from "../lib/api";
import { useServices } from "../lib/services";
import { errMsg } from "./common";
import { Dialog, Skeleton } from "../ui";

interface Ref {
  id: number;
  name: string;
  username: string | null;
  service: { id: number; name: string; slug: string } | null;
}

interface Hygiene {
  passwords: number;
  reused: Ref[][];
  weak: (Ref & { reason: string; bits: number })[];
  old: (Ref & { days: number; known: boolean })[];
  old_days: number;
}

function Where({ r }: { r: Ref }) {
  return (
    <>
      <span className="strong">{r.name}</span>
      {r.username ? <span className="faint"> · {r.username}</span> : null}
      {r.service ? (
        <>
          {" "}
          · <Link to={servicePath(r.service.slug, "vault")}>{r.service.name}</Link>
        </>
      ) : (
        <span className="faint"> · shared</span>
      )}
    </>
  );
}

export function HygieneDialog({ onClose }: { onClose: () => void }) {
  const [r, setR] = useState<Hygiene | string | null>(null);
  const [started, setStarted] = useState(false);
  const run = () => {
    setStarted(true);
    api
      .get<Hygiene>("/vault/hygiene")
      .then(setR)
      .catch((e) => setR(errMsg(e)));
  };
  return (
    <Dialog title="Check passwords" onClose={onClose} wide>
      {!started && (
        <div className="stack">
          <div className="subtle">
            The hub decrypts every password to look for ones used more than once, ones that are short or common, and ones that haven&rsquo;t
            changed in a year. Nothing leaves the hub, and the check is recorded in the audit log.
          </div>
          <div className="row end">
            <button className="primary" onClick={run}>
              Check now
            </button>
          </div>
        </div>
      )}
      {started && r === null && <Skeleton lines={4} />}
      {typeof r === "string" && <div className="error-text">{r}</div>}
      {r && typeof r !== "string" && (
        <div className="stack">
          <div className="stat-row">
            <div className="stat">
              <div className="stat-value">{r.passwords}</div>
              <div className="faint fs-sm">passwords</div>
            </div>
            <div className={`stat ${r.reused.length ? "bad" : ""}`}>
              <div className="stat-value">{r.reused.reduce((n, g) => n + g.length, 0)}</div>
              <div className="faint fs-sm">reused</div>
            </div>
            <div className={`stat ${r.weak.length ? "warn" : ""}`}>
              <div className="stat-value">{r.weak.length}</div>
              <div className="faint fs-sm">weak</div>
            </div>
            <div className={`stat ${r.old.length ? "warn" : ""}`}>
              <div className="stat-value">{r.old.length}</div>
              <div className="faint fs-sm">older than {Math.round(r.old_days / 365) || 1} year</div>
            </div>
          </div>
          {r.reused.length > 0 && (
            <div className="stack gap-6">
              <h4>Same password in more than one place</h4>
              {r.reused.map((g, i) => (
                <div key={i} className="subsection fs-md">
                  {g.map((x) => (
                    <div key={x.id}>
                      <Where r={x} />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {r.weak.length > 0 && (
            <div className="stack gap-6">
              <h4>Weak</h4>
              {r.weak.map((x) => (
                <div key={x.id} className="fs-md">
                  <Where r={x} /> <span className="error-text">· {x.reason}</span>
                </div>
              ))}
            </div>
          )}
          {r.old.length > 0 && (
            <div className="stack gap-6">
              <h4>Not changed in a long time</h4>
              {r.old.map((x) => (
                <div key={x.id} className="fs-md">
                  <Where r={x} />{" "}
                  <span className="faint">
                    · {x.known ? "changed" : "added"} {x.days} days ago
                  </span>
                </div>
              ))}
            </div>
          )}
          {!r.reused.length && !r.weak.length && !r.old.length && <div className="subtle">All good: nothing reused, weak or stale.</div>}
          <div className="faint fs-sm">Use Generate in the editor to make a strong replacement.</div>
        </div>
      )}
    </Dialog>
  );
}

interface PlanRow {
  type: "password" | "totp" | "note";
  name: string;
  username: string | null;
  url: string | null;
  service: { id: number; name: string } | null;
  duplicate: boolean;
}

export function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { data } = useServices();
  const [json, setJson] = useState<Record<string, unknown> | null>(null);
  const [fileName, setFileName] = useState("");
  const [target, setTarget] = useState("match");
  const [plan, setPlan] = useState<{ items: PlanRow[]; new: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const preview = async (data: Record<string, unknown>, t: string) => {
    setError(null);
    setPlan(null);
    try {
      setPlan(await api.post<{ items: PlanRow[]; new: number }>("/vault/import", { data, target: t }));
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const load = async (file: File) => {
    setFileName(file.name);
    try {
      const parsed = JSON.parse(await file.text());
      setJson(parsed);
      preview(parsed, target);
    } catch {
      setError("That file isn't JSON. In Bitwarden or Vaultwarden, choose Tools → Export vault → File format: .json.");
    }
  };
  const apply = async () => {
    if (!json) return;
    setBusy(true);
    try {
      const r = await api.post<{ created: number }>("/vault/import", { data: json, target, apply: true });
      setJson(null); // don't keep the plain-text export in memory
      onDone();
      setError(null);
      setPlan(null);
      setFileName(`${r.created} items imported.`);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Import from Bitwarden or Vaultwarden" onClose={onClose} wide>
      <div className="stack">
        <div className="subtle fs-md">
          Export your vault as <strong>.json</strong> (not the encrypted kind), pick it here, check the preview, then import. Logins become
          passwords (with their TOTP seed as a separate item), secure notes become notes. Items already in the hub are skipped. Delete the
          export file afterwards: it isn&rsquo;t encrypted.
        </div>
        <div className="row wrap gap-10">
          <label className="btn">
            <Upload /> Choose export file
            <input
              type="file"
              accept="application/json,.json"
              className="sr-only"
              onChange={(e) => e.target.files?.[0] && load(e.target.files[0])}
            />
          </label>
          <span className="subtle fs-md">{fileName}</span>
        </div>
        <label className="field max-w-320">
          Put items
          <select
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              if (json) preview(json, e.target.value);
            }}
          >
            <option value="match">With the matching service (by folder name or URL)</option>
            <option value="shared">All in the shared vault</option>
            {(data?.services ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                All with {s.name}
              </option>
            ))}
          </select>
        </label>
        {error && <div className="error-text">{error}</div>}
        {plan && (
          <>
            <div className="subtle">
              {plan.new} new item{plan.new === 1 ? "" : "s"}, {plan.items.length - plan.new} already here.
            </div>
            <div className="scroll-y max-h-320">
              <table className="list">
                <tbody>
                  {plan.items.map((it, i) => (
                    <tr key={i} className={it.duplicate ? "dimmed" : undefined}>
                      <td>{it.name}</td>
                      <td className="subtle">{it.type}</td>
                      <td className="subtle">{it.username ?? ""}</td>
                      <td>
                        {it.duplicate ? (
                          <span className="faint">skip, already here</span>
                        ) : (
                          (it.service?.name ?? <span className="faint">shared</span>)
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="row end">
          <button onClick={onClose}>Close</button>
          <button className="primary" disabled={!plan || plan.new === 0 || busy} onClick={apply}>
            Import {plan?.new ?? ""} items
          </button>
        </div>
      </div>
    </Dialog>
  );
}
