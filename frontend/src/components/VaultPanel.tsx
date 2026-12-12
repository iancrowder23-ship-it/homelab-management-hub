import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Dices, Eye, EyeOff, KeyRound, Pencil, Pin, Plus, ShieldCheck, StickyNote } from "lucide-react";
import { api, servicePath, type VaultItem } from "../lib/api";
import { TagInput, TagPills } from "./Tags";
import { errMsg } from "./common";
import { generatePassword } from "../lib/password";
import { Dialog, EmptyState, useConfirm, useToast } from "../ui";

/** navigator.clipboard needs HTTPS; plain-HTTP tailnet access falls back to execCommand. */
export async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

export function TotpCode({ item, onCopy }: { item: VaultItem; onCopy: (m: string) => void }) {
  const [code, setCode] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    api
      .get<{ code: string; remaining: number }>(`/vault/${item.id}/totp`)
      .then((r) => {
        setCode(r.code);
        setRemaining(r.remaining);
      })
      .catch(() => setCode("error"));
  }, [item.id, tick]);

  useEffect(() => {
    const id = setInterval(() => setRemaining((r) => Math.max(0, r - 1)), 1000);
    return () => clearInterval(id);
  }, []);

  // Fetch the next code when the current one expires.
  useEffect(() => {
    if (code && remaining === 0) setTick((t) => t + 1);
  }, [code, remaining]);

  return (
    <button
      className="ghost"
      title="Copy code"
      onClick={async () => {
        if (code) {
          await copyText(code);
          onCopy("Code copied");
        }
      }}
    >
      <span className="totp-code">{code ? `${code.slice(0, 3)} ${code.slice(3)}` : "…"}</span>
      <span className="pill">{remaining}s</span>
    </button>
  );
}

/** Add or edit an item. With ``services`` (the Vault page) it also picks the service the item
 *  belongs to, or "Shared" for none. */
export function VaultEditor({
  serviceId,
  item,
  services,
  onClose,
  onSaved,
}: {
  serviceId: number | null;
  item?: VaultItem;
  services?: { id: number; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const confirm = useConfirm();
  const [owner, setOwner] = useState<number | null>(item ? item.service_id : serviceId);
  const [f, setF] = useState({
    type: item?.type ?? "password",
    name: item?.name ?? "",
    username: item?.username ?? "",
    url: item?.url ?? "",
    notes: item?.notes ?? "",
    secret: "",
  });
  const [tags, setTags] = useState<string[]>(item?.tags ?? []);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [genLength, setGenLength] = useState(24);
  const [genSymbols, setGenSymbols] = useState(true);
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));

  const save = async () => {
    const body = {
      ...f,
      tags,
      username: f.username || null,
      url: f.url || null,
      notes: f.notes || null,
      secret: f.secret || (item ? null : ""),
    };
    try {
      if (item) {
        await api.put(`/vault/${item.id}`, body);
        if (services && owner !== item.service_id) await api.patch(`/vault/${item.id}/service`, { service_id: owner });
      } else if (services || serviceId === null) {
        await api.post("/vault", { ...body, service_id: owner });
      } else {
        await api.post(`/services/${serviceId}/vault`, body);
      }
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (!item || !(await confirm({ title: `Delete "${item.name}"?`, message: "It is removed from the vault. This can't be undone." })))
      return;
    try {
      await api.del(`/vault/${item.id}`);
      onSaved();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const secretLabel = f.type === "password" ? "Password" : f.type === "totp" ? "TOTP secret or otpauth:// URI" : "Note";

  return (
    <Dialog title={item ? "Edit vault item" : "Add to vault"} onClose={onClose}>
      <div className="stack">
        <div className="form-grid">
          <label className="field">
            Type
            <select value={f.type} onChange={(e) => set("type", e.target.value)} disabled={!!item}>
              <option value="password">Password</option>
              <option value="totp">One-time code (TOTP)</option>
              <option value="note">Secure note</option>
            </select>
          </label>
          {services && (
            <label className="field">
              Belongs to
              <select value={owner ?? ""} onChange={(e) => setOwner(e.target.value ? Number(e.target.value) : null)}>
                <option value="">Shared (no service)</option>
                {services.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            Name
            <input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Admin login" autoFocus />
          </label>
          {f.type !== "note" && (
            <>
              <label className="field">
                Username
                <input value={f.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" />
              </label>
              <label className="field">
                URL
                <input value={f.url} onChange={(e) => set("url", e.target.value)} />
              </label>
            </>
          )}
          <label className="field full">
            {secretLabel}
            {f.type === "note" ? (
              <textarea
                value={f.secret}
                onChange={(e) => set("secret", e.target.value)}
                placeholder={item ? "Leave blank to keep the current note" : ""}
              />
            ) : (
              <input
                type={f.type === "password" && !shown ? "password" : "text"}
                value={f.secret}
                autoComplete="new-password"
                onChange={(e) => set("secret", e.target.value)}
                placeholder={item ? "Leave blank to keep the current value" : ""}
              />
            )}
            {f.type === "password" && (
              <span className="row wrap gap-6 mt-4">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    set("secret", generatePassword(genLength, genSymbols));
                    setShown(true);
                  }}
                >
                  <Dices /> Generate
                </button>
                <label className="row gap-6 fs-md">
                  Length
                  <input
                    type="number"
                    className="w-80"
                    min={8}
                    max={128}
                    value={genLength}
                    onChange={(e) => setGenLength(Math.min(128, Math.max(8, Number(e.target.value) || 24)))}
                  />
                </label>
                <label className="check fs-md">
                  <input type="checkbox" checked={genSymbols} onChange={(e) => setGenSymbols(e.target.checked)} /> Symbols
                </label>
                {f.secret && (
                  <button type="button" className="ghost" onClick={() => setShown(!shown)}>
                    {shown ? "Hide" : "Show"}
                  </button>
                )}
              </span>
            )}
          </label>
          <label className="field full">
            Tags
            <TagInput value={tags} onChange={setTags} />
            <span className="faint fs-xs">Also shows on the Vault tab of every service with one of these tags.</span>
          </label>
          {f.type !== "note" && (
            <label className="field full">
              Notes
              <textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
            </label>
          )}
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          {item && (
            <button className="danger" onClick={remove}>
              Delete
            </button>
          )}
          <div className="grow" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!f.name || (!item && !f.secret)} onClick={save}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export default function VaultPanel({ serviceId }: { serviceId: number }) {
  const toast = useToast();
  const [items, setItems] = useState<VaultItem[] | null>(null);
  const [revealed, setRevealed] = useState<Record<number, string>>({});
  const [modal, setModal] = useState<{ item?: VaultItem } | null>(null);

  const load = () => api.get<VaultItem[]>(`/services/${serviceId}/vault`).then(setItems);
  useEffect(() => {
    load();
    setRevealed({});
  }, [serviceId]); // eslint-disable-line react-hooks/exhaustive-deps

  const reveal = async (item: VaultItem) => {
    if (revealed[item.id] !== undefined) {
      setRevealed(({ [item.id]: _, ...rest }) => rest);
      return;
    }
    const r = await api.post<{ secret: string }>(`/vault/${item.id}/reveal`);
    setRevealed((x) => ({ ...x, [item.id]: r.secret }));
  };

  const copySecret = async (item: VaultItem) => {
    const secret = revealed[item.id] ?? (await api.post<{ secret: string }>(`/vault/${item.id}/reveal`)).secret;
    await copyText(secret);
    toast.success("Copied — clipboard is not cleared automatically");
  };

  const icon = (t: string) =>
    t === "password" ? <KeyRound size={18} /> : t === "totp" ? <ShieldCheck size={18} /> : <StickyNote size={18} />;

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Vault</h3>
        <span className="faint fs-sm">Encrypted at rest · reveals are audited</span>
        <div className="grow" />
        <button onClick={() => setModal({})}>
          <Plus /> Add
        </button>
      </div>
      {items && items.length === 0 && (
        <EmptyState icon={<KeyRound />}>
          No secrets stored for this service. Passwords tagged with one of its tags show up here too.
        </EmptyState>
      )}
      {items && items.length > 0 && (
        <table className="list">
          <tbody>
            {items.map((it) => (
              <tr key={it.id}>
                <td className="subtle w-28">{icon(it.type)}</td>
                <td>
                  <div className="row gap-6 wrap">
                    <span className="strong">{it.name}</span>
                    {!!it.via?.length && (
                      <span className="pill" title={`Shown here because it's tagged ${it.via.join(", ")}`}>
                        via {it.via.join(", ")} ·{" "}
                        {it.service ? <Link to={servicePath(it.service.slug, "vault")}>{it.service.name}</Link> : "Shared"}
                      </span>
                    )}
                    {!it.via?.length && <TagPills tags={it.tags} />}
                  </div>
                  <div className="faint fs-sm">
                    {it.username && (
                      <>
                        {it.username}{" "}
                        <a
                          href="#"
                          onClick={async (e) => {
                            e.preventDefault();
                            await copyText(it.username!);
                            toast.success("Username copied");
                          }}
                        >
                          copy
                        </a>
                      </>
                    )}
                    {it.url && (
                      <>
                        {" "}
                        ·{" "}
                        <a href={it.url} target="_blank" rel="noopener noreferrer">
                          {it.url.replace(/^https?:\/\//, "")}
                        </a>
                      </>
                    )}
                    {it.notes && <> · {it.notes}</>}
                  </div>
                </td>
                <td className="text-right nowrap">
                  {it.type === "totp" ? (
                    <TotpCode item={it} onCopy={toast.success} />
                  ) : (
                    <>
                      {revealed[it.id] !== undefined && (
                        <code className={`secret-value ${it.type === "note" ? "block" : ""}`}>{revealed[it.id]}</code>
                      )}
                      <button
                        className="ghost icon"
                        aria-label={revealed[it.id] !== undefined ? "Hide" : "Reveal"}
                        data-tip={revealed[it.id] !== undefined ? "Hide" : "Reveal"}
                        onClick={() => reveal(it).catch(toast.error)}
                      >
                        {revealed[it.id] !== undefined ? <EyeOff /> : <Eye />}
                      </button>
                      <button className="ghost icon" aria-label="Copy" data-tip="Copy" onClick={() => copySecret(it).catch(toast.error)}>
                        <Copy />
                      </button>
                    </>
                  )}
                  {!it.via?.length && (
                    <button
                      className={`ghost icon pin ${it.pinned ? "on" : ""}`}
                      aria-pressed={it.pinned}
                      aria-label={it.pinned ? "Unpin from Overview" : "Pin to Overview (name and username only)"}
                      data-tip={it.pinned ? "Unpin from Overview" : "Pin to Overview (name and username only)"}
                      onClick={() => api.patch(`/vault/${it.id}/pin`, { pinned: !it.pinned }).then(load).catch(toast.error)}
                    >
                      <Pin />
                    </button>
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
      {modal && (
        <VaultEditor
          serviceId={serviceId}
          item={modal.item}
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
