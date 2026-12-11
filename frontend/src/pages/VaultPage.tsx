import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Eye, EyeOff, KeyRound, Pencil, Plus, ShieldAlert, ShieldCheck, StickyNote, Upload } from "lucide-react";
import { api, canEdit, servicePath, type VaultRow } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { ServiceIcon, errMsg } from "../components/common";
import { TotpCode, VaultEditor, copyText } from "../components/VaultPanel";
import { HygieneDialog, ImportDialog } from "../components/VaultTools";
import { EmptyState, useToast, ErrorState, Skeleton } from "../ui";
import { usePageTitle } from "../lib/title";

type TypeFilter = "" | "password" | "totp" | "note";
const TYPE_LABEL = { password: "Password", totp: "One-time code", note: "Note" } as const;
const icon = (t: string) =>
  t === "password" ? <KeyRound size={17} /> : t === "totp" ? <ShieldCheck size={17} /> : <StickyNote size={17} />;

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
  const [tool, setTool] = useState<"hygiene" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  const load = () =>
    api
      .get<VaultRow[]>("/vault")
      .then((r) => {
        setRows(r);
        setError(null);
      })
      .catch((e) => setError(errMsg(e)));
  useEffect(() => {
    if (canEdit(user)) load();
  }, [user]);
  usePageTitle("Vault");

  const services = useMemo(() => [...(data?.services ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [data]);

  if (!canEdit(user)) {
    return (
      <div className="glass panel">
        <EmptyState icon={<KeyRound />}>The vault is only available to editors and admins.</EmptyState>
      </div>
    );
  }

  // Filtering is client-side: the list is metadata only and small.
  const needle = q.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (r) =>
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
    } catch (e) {
      toast.error(e);
    }
  };
  const copySecret = async (it: VaultRow) => {
    try {
      const secret = revealed[it.id] ?? (await api.post<{ secret: string }>(`/vault/${it.id}/reveal?copy=true`)).secret;
      await copyText(secret);
      toast.success("Copied — clipboard is not cleared automatically");
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <div>
      <div className="page-head">
        <h1>Vault</h1>
        {rows && (
          <span className="pill">
            {rows.length} items · {sharedCount} shared
          </span>
        )}
        <div className="grow" />
        <button onClick={() => setTool("hygiene")}>
          <ShieldAlert /> Check passwords
        </button>
        <button onClick={() => setTool("import")}>
          <Upload /> Import
        </button>
        <button className="primary" onClick={() => setModal({})}>
          <Plus /> Add
        </button>
      </div>
      {tool === "hygiene" && <HygieneDialog onClose={() => setTool(null)} />}
      {tool === "import" && <ImportDialog onClose={() => setTool(null)} onDone={load} />}
      <div className="toolbar">
        <input
          type="search"
          className="w-240"
          placeholder="Search the vault…"
          aria-label="Filter the vault"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select className="w-auto" value={type} onChange={(e) => setType(e.target.value as TypeFilter)} aria-label="Type">
          <option value="">Every type</option>
          <option value="password">Passwords</option>
          <option value="totp">One-time codes</option>
          <option value="note">Notes</option>
        </select>
        <select className="w-auto" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Service">
          <option value="">Every service</option>
          <option value="shared">Shared</option>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      <div className="glass panel scroll-x">
        <div className="faint fs-sm mb-8">Encrypted at rest · reveals and copies are audited</div>
        {error && <ErrorState inline error={error} onRetry={load} />}
        {!rows && !error && <Skeleton lines={5} />}
        {rows && rows.length === 0 && (
          <EmptyState icon={<KeyRound />}>
            Nothing in the vault yet. Add shared items here (Wi-Fi, router, ISP, domain registrar), or a service's logins on its Vault tab.
          </EmptyState>
        )}
        {rows && rows.length > 0 && shown.length === 0 && (
          <EmptyState
            title="Nothing matches"
            action={
              <button
                onClick={() => {
                  setQ("");
                  setType("");
                  setOwner("");
                }}
              >
                Clear filters
              </button>
            }
          >
            No vault items match these filters.
          </EmptyState>
        )}
        {shown.length > 0 && (
          <table className="list">
            <thead>
              <tr>
                <th className="w-28" />
                <th>Name</th>
                <th>Type</th>
                <th>Service</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((it) => (
                <tr key={it.id}>
                  <td>
                    <span className="type-chip" aria-hidden>
                      {icon(it.type)}
                    </span>
                  </td>
                  <td>
                    <div className="strong">{it.name}</div>
                    <div className="faint fs-sm">
                      {it.username && (
                        <>
                          {it.username}
                          <button
                            className="ghost icon xs inline-copy"
                            aria-label={`Copy username ${it.username}`}
                            data-tip="Copy username"
                            onClick={async () => {
                              await copyText(it.username!);
                              toast.success("Username copied");
                            }}
                          >
                            <Copy />
                          </button>
                        </>
                      )}
                      {it.url && (
                        <>
                          {it.username ? " · " : ""}
                          <a href={it.url} target="_blank" rel="noopener noreferrer">
                            {it.url.replace(/^https?:\/\//, "")}
                          </a>
                        </>
                      )}
                    </div>
                    {revealed[it.id] !== undefined && <code className="block mt-4 pre-wrap">{revealed[it.id]}</code>}
                  </td>
                  <td className="subtle">{TYPE_LABEL[it.type]}</td>
                  <td>
                    {it.service ? (
                      <Link className="row gap-6" to={servicePath(it.service.slug, "vault")}>
                        <ServiceIcon icon={it.service.icon} name={it.service.name} />
                        {it.service.name}
                      </Link>
                    ) : (
                      <span className="pill">Shared</span>
                    )}
                  </td>
                  <td className="text-right nowrap">
                    {it.type === "totp" ? (
                      <TotpCode item={it} onCopy={toast.success} />
                    ) : (
                      <>
                        <button
                          className="ghost icon"
                          aria-label={revealed[it.id] !== undefined ? "Hide" : "Reveal"}
                          data-tip={revealed[it.id] !== undefined ? "Hide" : "Reveal"}
                          onClick={() => reveal(it)}
                        >
                          {revealed[it.id] !== undefined ? <EyeOff /> : <Eye />}
                        </button>
                        <button className="ghost icon" aria-label="Copy" data-tip="Copy" onClick={() => copySecret(it)}>
                          <Copy />
                        </button>
                      </>
                    )}
                    <button className="ghost icon" aria-label="Edit" data-tip="Edit" onClick={() => setModal({ item: it })}>
                      <Pencil />
                    </button>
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
          onSaved={() => {
            setModal(null);
            setRevealed({});
            load();
          }}
        />
      )}
    </div>
  );
}
