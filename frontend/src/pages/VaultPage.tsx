import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Eye, EyeOff, KeyRound, Pencil, Plus, ShieldCheck, StickyNote } from "lucide-react";
import { api, canEdit, servicePath, type VaultRow } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { Empty, ServiceIcon, errMsg } from "../components/common";
import { TotpCode, VaultEditor, copyText, useFlash } from "../components/VaultPanel";

type TypeFilter = "" | "password" | "totp" | "note";
const TYPE_LABEL = { password: "Password", totp: "One-time code", note: "Note" } as const;
const icon = (t: string) => (t === "password" ? <KeyRound size={17} /> : t === "totp" ? <ShieldCheck size={17} /> : <StickyNote size={17} />);

/**
 * Every credential in one place: each service's items plus "shared" ones that belong to no
 * service (Wi-Fi, router, ISP, domain registrar). Same rules as a service's Vault tab: the list
 * never holds secrets, and every reveal or copy is audited.
 */
export default function VaultPage() {
  const { user } = useAuth();
  const { data } = useServices();
  const [rows, setRows] = useState<VaultRow[] | null>(null);
  const [q, setQ] = useState("");
  const [type, setType] = useState<TypeFilter>("");
  const [owner, setOwner] = useState(""); // "" all, "shared", or a service id
  const [revealed, setRevealed] = useState<Record<number, string>>({});
  const [modal, setModal] = useState<{ item?: VaultRow } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useFlash();

  const load = () => api.get<VaultRow[]>("/vault").then((r) => { setRows(r); setError(null); }).catch((e) => setError(errMsg(e)));
  useEffect(() => { if (canEdit(user)) load(); }, [user]);

  const services = useMemo(() => [...(data?.services ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [data]);

  if (!canEdit(user)) {
    return <div className="glass panel"><Empty icon={<KeyRound />}>The vault is only available to editors and admins.</Empty></div>;
  }

  // Filtering is client-side: the list is metadata only and small.
  const needle = q.trim().toLowerCase();
  const shown = (rows ?? []).filter((r) =>
    (!type || r.type === type) &&
    (!owner || (owner === "shared" ? r.service === null : String(r.service?.id) === owner)) &&
    (!needle || `${r.name} ${r.username ?? ""} ${r.url ?? ""} ${r.service?.name ?? "shared"}`.toLowerCase().includes(needle)),
  );
  const sharedCount = (rows ?? []).filter((r) => !r.service).length;

  const reveal = async (it: VaultRow) => {
    if (revealed[it.id] !== undefined) return setRevealed(({ [it.id]: _, ...rest }) => rest);
    try {
      const r = await api.post<{ secret: string }>(`/vault/${it.id}/reveal`);
      setRevealed((x) => ({ ...x, [it.id]: r.secret }));
    } catch (e) { setFlash(errMsg(e)); }
  };
  const copySecret = async (it: VaultRow) => {
    try {
      const secret = revealed[it.id] ?? (await api.post<{ secret: string }>(`/vault/${it.id}/reveal?copy=true`)).secret;
      await copyText(secret);
      setFlash("Copied — clipboard is not cleared automatically");
    } catch (e) { setFlash(errMsg(e)); }
  };

  return (
    <div>
      <div className="page-head">
        <h1>Vault</h1>
        {rows && <span className="pill">{rows.length} items · {sharedCount} shared</span>}
        <div className="grow" />
        <input placeholder="Filter by name, username, URL…" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
        <select value={type} onChange={(e) => setType(e.target.value as TypeFilter)} aria-label="Type" style={{ width: "auto" }}>
          <option value="">Every type</option>
          <option value="password">Passwords</option>
          <option value="totp">One-time codes</option>
          <option value="note">Notes</option>
        </select>
        <select value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Service" style={{ width: "auto" }}>
          <option value="">Every service</option>
          <option value="shared">Shared</option>
          {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <button className="primary" onClick={() => setModal({})}><Plus /> Add</button>
      </div>

      <div className="glass panel" style={{ overflowX: "auto" }}>
        <div className="faint" style={{ fontSize: 12, marginBottom: 8 }}>Encrypted at rest · reveals and copies are audited</div>
        {error && <div className="error-text">{error}</div>}
        {rows && rows.length === 0 && (
          <Empty icon={<KeyRound />}>
            Nothing in the vault yet. Add shared items here (Wi-Fi, router, ISP, domain registrar), or a service's logins on its Vault tab.
          </Empty>
        )}
        {rows && rows.length > 0 && shown.length === 0 && <div className="subtle">Nothing matches these filters.</div>}
        {shown.length > 0 && (
          <table className="list">
            <thead><tr><th style={{ width: 28 }} /><th>Name</th><th>Type</th><th>Service</th><th /></tr></thead>
            <tbody>
              {shown.map((it) => (
                <tr key={it.id}>
                  <td className="subtle">{icon(it.type)}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{it.name}</div>
                    <div className="faint" style={{ fontSize: 12 }}>
                      {it.username && <>
                        {it.username}{" "}
                        <a href="#" onClick={async (e) => { e.preventDefault(); await copyText(it.username!); setFlash("Username copied"); }}>copy</a>
                      </>}
                      {it.url && <>{it.username ? " · " : ""}<a href={it.url} target="_blank" rel="noopener noreferrer">{it.url.replace(/^https?:\/\//, "")}</a></>}
                    </div>
                    {revealed[it.id] !== undefined && <code style={{ display: "block", marginTop: 4, whiteSpace: "pre-wrap" }}>{revealed[it.id]}</code>}
                  </td>
                  <td className="subtle">{TYPE_LABEL[it.type]}</td>
                  <td>
                    {it.service ? (
                      <Link className="row" style={{ gap: 6 }} to={servicePath(it.service.slug, "vault")}>
                        <ServiceIcon icon={it.service.icon} name={it.service.name} />{it.service.name}
                      </Link>
                    ) : <span className="pill">Shared</span>}
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {it.type === "totp" ? (
                      <TotpCode item={it} onCopy={setFlash} />
                    ) : (
                      <>
                        <button className="ghost icon" title={revealed[it.id] !== undefined ? "Hide" : "Reveal"} onClick={() => reveal(it)}>
                          {revealed[it.id] !== undefined ? <EyeOff /> : <Eye />}
                        </button>
                        <button className="ghost icon" title="Copy" onClick={() => copySecret(it)}><Copy /></button>
                      </>
                    )}
                    <button className="ghost icon" title="Edit" onClick={() => setModal({ item: it })}><Pencil /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {modal && (
        <VaultEditor
          serviceId={owner && owner !== "shared" ? Number(owner) : null}
          item={modal.item}
          services={services}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); setRevealed({}); load(); }}
        />
      )}
      {flash && <div className="toast glass">{flash}</div>}
    </div>
  );
}
