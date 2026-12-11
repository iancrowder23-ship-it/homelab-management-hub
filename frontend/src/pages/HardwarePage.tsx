import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Cpu, Pencil, Plus } from "lucide-react";
import { api, canEdit, servicePath } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { useApi } from "../lib/hooks";
import { errMsg } from "../components/common";
import { Dialog, EmptyState, ErrorState, PageSkeleton, useConfirm } from "../ui";
import { usePageTitle } from "../lib/title";

export interface Asset {
  id: number;
  name: string;
  kind: string;
  status: "in_use" | "spare" | "planned" | "retired";
  make: string | null;
  model: string | null;
  serial: string | null;
  location: string | null;
  parent_id: number | null;
  service_id: number | null;
  service: { id: number; name: string; slug: string; icon: string | null } | null;
  vendor: string | null;
  price: string | null;
  purchased_on: string | null;
  warranty_until: string | null;
  warranty_days_left: number | null;
  specs: string | null;
  notes: string | null;
}

const KINDS: Record<string, string> = {
  server: "Server",
  drive: "Drive",
  nas: "NAS",
  network: "Network gear",
  ups: "UPS",
  computer: "Computer",
  card: "Card / HBA / GPU",
  peripheral: "Peripheral",
  other: "Other",
};
const STATUS: Record<Asset["status"], string> = { in_use: "In use", spare: "Spare", planned: "Planned", retired: "Retired" };
const FIELDS = ["make", "model", "serial", "location", "vendor", "price", "purchased_on", "warranty_until", "specs", "notes"] as const;

function AssetEditor({ asset, all, onClose, onSaved }: { asset?: Asset; all: Asset[]; onClose: () => void; onSaved: () => void }) {
  const confirm = useConfirm();
  const { data } = useServices();
  const [f, setF] = useState(() => {
    const base: Record<string, string> = { name: asset?.name ?? "", kind: asset?.kind ?? "server", status: asset?.status ?? "in_use" };
    for (const k of FIELDS) base[k] = (asset?.[k] as string | null) ?? "";
    base.parent_id = asset?.parent_id ? String(asset.parent_id) : "";
    base.service_id = asset?.service_id ? String(asset.service_id) : "";
    return base;
  });
  const [error, setError] = useState<string | null>(null);
  const set = (k: string, v: string) => setF((x) => ({ ...x, [k]: v }));
  const save = async () => {
    setError(null);
    const body: Record<string, unknown> = { ...f };
    for (const k of FIELDS) body[k] = f[k] || null;
    body.parent_id = f.parent_id ? Number(f.parent_id) : null;
    body.service_id = f.service_id ? Number(f.service_id) : null;
    try {
      if (asset) await api.put(`/assets/${asset.id}`, body);
      else await api.post("/assets", body);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const remove = async () => {
    if (!asset || !(await confirm({ title: `Delete ${asset.name}?`, message: "Anything inside it stays, without a parent." }))) return;
    await api.del(`/assets/${asset.id}`);
    onSaved();
  };
  const text = (k: string, label: string, placeholder = "", type = "text") => (
    <label className="field">
      {label}
      <input type={type} value={f[k]} placeholder={placeholder} onChange={(e) => set(k, e.target.value)} />
    </label>
  );
  return (
    <Dialog title={asset ? `Edit ${asset.name}` : "Add hardware"} onClose={onClose} wide>
      <div className="stack">
        <div className="form-grid">
          {text("name", "Name", "pve1")}
          <label className="field">
            Kind
            <select value={f.kind} onChange={(e) => set("kind", e.target.value)}>
              {Object.entries(KINDS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {text("make", "Make", "Seagate")}
          {text("model", "Model", "Exos X18 2 TB")}
          {text("serial", "Serial number")}
          {text("location", "Location", "Rack, shelf 2")}
          <label className="field">
            Inside
            <select value={f.parent_id} onChange={(e) => set("parent_id", e.target.value)}>
              <option value="">Nothing (stands alone)</option>
              {all
                .filter((a) => a.id !== asset?.id)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="field">
            Service
            <select value={f.service_id} onChange={(e) => set("service_id", e.target.value)}>
              <option value="">None</option>
              {(data?.services ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Status
            <select value={f.status} onChange={(e) => set("status", e.target.value)}>
              {Object.entries(STATUS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {text("vendor", "Bought from")}
          {text("price", "Price", "$89")}
          {text("purchased_on", "Purchased", "", "date")}
          {text("warranty_until", "Warranty until", "", "date")}
          <label className="field full">
            Specs
            <textarea rows={2} value={f.specs} placeholder="i7-9700K, 32 GB DDR4" onChange={(e) => set("specs", e.target.value)} />
          </label>
          <label className="field full">
            Notes
            <textarea rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
          </label>
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {asset && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name.trim()} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Hardware: machines and what's inside them, with serials and warranties. */
export default function HardwarePage() {
  const { user } = useAuth();
  const editor = canEdit(user);
  const { data, error, reload } = useApi<Asset[]>("/assets");
  const [modal, setModal] = useState<{ asset?: Asset } | null>(null);
  usePageTitle("Hardware");
  const rows = data ?? [];
  const children = (id: number) => rows.filter((a) => a.parent_id === id);
  const row = (a: Asset, depth: number): ReactNode => (
    <Fragment key={a.id}>
      <tr className={a.status === "retired" ? "dimmed" : undefined}>
        <td className={depth ? `tree-${Math.min(depth, 3)}` : undefined}>
          <div className="strong">{a.name}</div>
          <div className="faint fs-sm">
            {KINDS[a.kind] ?? a.kind}
            {a.status !== "in_use" ? ` · ${STATUS[a.status]}` : ""}
            {a.location ? ` · ${a.location}` : ""}
          </div>
        </td>
        <td>
          {[a.make, a.model].filter(Boolean).join(" ") || <span className="faint">—</span>}
          {a.specs && <div className="faint fs-sm">{a.specs}</div>}
        </td>
        <td className="mono fs-md">{a.serial ?? ""}</td>
        <td className={a.warranty_days_left != null && a.warranty_days_left < 30 ? "error-text" : "subtle"}>
          {a.warranty_until
            ? a.warranty_days_left! < 0
              ? `ended ${new Date(a.warranty_until).toLocaleDateString()}`
              : `until ${new Date(a.warranty_until).toLocaleDateString()}`
            : ""}
        </td>
        <td>{a.service && <Link to={servicePath(a.service.slug)}>{a.service.name}</Link>}</td>
        <td className="text-right">
          {editor && (
            <button className="ghost icon" aria-label={`Edit ${a.name}`} data-tip="Edit" onClick={() => setModal({ asset: a })}>
              <Pencil />
            </button>
          )}
        </td>
      </tr>
      {children(a.id).map((c) => row(c, depth + 1))}
    </Fragment>
  );
  const top = rows.filter((a) => !a.parent_id || !rows.some((p) => p.id === a.parent_id));
  return (
    <div>
      <div className="page-head">
        <h1>Hardware</h1>
        <div className="grow" />
        {editor && (
          <button onClick={() => setModal({})}>
            <Plus /> Add
          </button>
        )}
      </div>
      {error && !data && <ErrorState error={error} onRetry={reload} />}
      {!data && !error && <PageSkeleton panels={1} />}
      {data && data.length === 0 && (
        <div className="glass panel">
          <EmptyState icon={<Cpu />}>
            Keep track of your machines, drives, switches and UPS: model, serial number, where it is, and when the warranty ends. The hub
            reminds you a month before a warranty runs out.
          </EmptyState>
        </div>
      )}
      {data && data.length > 0 && (
        <div className="glass panel scroll-x">
          <table className="list">
            <thead>
              <tr>
                <th>Name</th>
                <th>Model</th>
                <th>Serial</th>
                <th>Warranty</th>
                <th>Service</th>
                <th />
              </tr>
            </thead>
            <tbody>{top.map((a) => row(a, 0))}</tbody>
          </table>
        </div>
      )}
      {modal && (
        <AssetEditor
          asset={modal.asset}
          all={rows}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            reload();
          }}
        />
      )}
    </div>
  );
}
