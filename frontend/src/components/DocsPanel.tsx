import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  BookOpen,
  Copy,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Link2,
  Paperclip,
  Pencil,
  Plus,
  Printer,
  RotateCcw,
  Save,
  Tag,
  Trash2,
  Upload,
} from "lucide-react";
import { api, canEdit, servicePath, type Attachment, type Doc, type DocVersion, type VaultRow } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import { TagInput, TagPills } from "./Tags";
import { TotpCode, copyText } from "./VaultPanel";
import { formatBytes } from "../lib/format";
import { diffLines } from "../lib/diff";
import { Markdown, errMsg, usePoll } from "./common";
import { Dialog, ConfirmDialog, EmptyState, useConfirm, ErrorState, Skeleton, Kbd, TimeAgo, useToast } from "../ui";
import { useShortcut } from "../lib/shortcuts";

const TEMPLATE = `# Runbook

## Access
- URL:
- Host / container:

## Restart
\`\`\`bash
cd /opt/stacks/app && docker compose restart
\`\`\`

## Update
\`\`\`bash
docker compose pull && docker compose up -d
\`\`\`

## Backups

## Known issues
`;

export interface DocsFilter {
  q: string;
  tag: string;
  /** "" every doc, "none" library docs only, or a service id. */
  service: string;
}

const docLink = (tag: string) => `/documents?tag=${encodeURIComponent(tag)}`;

/**
 * Docs and runbooks. On a service (``serviceId``) it lists the service's own docs, then every doc
 * that shares one of its tags. Without one it's the Documents page: every doc, narrowed by
 * ``filter``. Either way a doc can be edited in place, re-tagged, moved, and linked to passwords.
 */
export default function DocsPanel({
  serviceId,
  filter,
  initialDocId,
  editable,
  onCount,
}: {
  serviceId?: number;
  filter?: DocsFilter;
  initialDocId?: number;
  editable: boolean;
  onCount?: (n: number) => void;
}) {
  const confirm = useConfirm();
  const { user } = useAuth();
  const { data: servicesData } = useServices();
  const services = [...(servicesData?.services ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [activeId, setActiveId] = useState<number | null>(initialDocId ?? null);
  const [draft, setDraft] = useState<{ title: string; content: string; tags: string[]; service_id: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const library = serviceId === undefined;

  const listUrl = library
    ? `/documents?${new URLSearchParams(Object.entries(filter ?? {}).filter(([, v]) => v) as [string, string][]).toString()}`
    : `/services/${serviceId}/docs`;

  const load = async (selectId?: number) => {
    const d = await api.get<Doc[]>(listUrl);
    setDocs(d);
    onCount?.(d.length);
    setActiveId((cur) => selectId ?? (d.find((x) => x.id === cur) ? cur : (d[0]?.id ?? null)));
  };
  const { error: loadError, retry } = usePoll(() => load(initialDocId), 0, [listUrl]);

  const active = docs?.find((d) => d.id === activeId) ?? null;
  const own = docs?.filter((d) => !d.via.length) ?? [];
  const tagged = docs?.filter((d) => d.via.length) ?? [];

  const create = async () => {
    const doc = library
      ? await api.post<Doc>("/documents", {
          title: "New document",
          content: "",
          tags: filter?.tag ? [filter.tag] : [],
          service_id: filter?.service && filter.service !== "none" ? Number(filter.service) : null,
        })
      : await api.post<Doc>(`/services/${serviceId}/docs`, { title: own.length ? "New page" : "Runbook", content: TEMPLATE });
    await load(doc.id);
    setDraft({ title: doc.title, content: doc.content, tags: doc.tags, service_id: doc.service_id });
  };

  const save = async () => {
    if (!active || !draft) return;
    try {
      await api.put(`/docs/${active.id}`, draft);
      setDraft(null);
      await load(active.id);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async () => {
    if (
      !active ||
      !(await confirm({
        title: `Delete "${active.title}"?`,
        message:
          active.reaches?.length || active.via.length
            ? "The doc, its history and its attachments are deleted, from every service that shows it."
            : "The doc, its history and its attachments are deleted.",
      }))
    )
      return;
    try {
      await api.del(`/docs/${active.id}`);
    } catch (e) {
      setError(errMsg(e));
      return;
    }
    setDraft(null);
    load();
  };

  const startEdit = () => {
    setError(null);
    if (active) setDraft({ title: active.title, content: active.content, tags: active.tags, service_id: active.service_id });
  };
  // Cmd/Ctrl+S saves while editing; E starts editing the open page.
  useShortcut(
    "mod+s",
    () => {
      save();
    },
    { enabled: !!draft, allowInInputs: true },
  );
  useShortcut("e", startEdit, { enabled: editable && !!active && !draft });

  if (!docs && loadError) return <ErrorState error={loadError} onRetry={retry} />;
  if (!docs)
    return (
      <div className="glass panel" role="status" aria-label="Loading docs">
        <Skeleton lines={6} />
      </div>
    );

  const item = (d: Doc) => (
    <button
      key={d.id}
      className={d.id === activeId ? "on" : ""}
      onClick={() => {
        setDraft(null);
        setActiveId(d.id);
      }}
    >
      <span className="col items-start min-w-0">
        <span className="truncate">{d.title}</span>
        {library ? (
          <span className="faint fs-xs truncate">
            {d.service ? d.service.name : "Library"}
            {d.tags.length > 0 && ` · ${d.tags.join(", ")}`}
          </span>
        ) : (
          d.via.length > 0 && <span className="faint fs-xs truncate">via {d.via.join(", ")}</span>
        )}
      </span>
    </button>
  );

  // On a service's tab, the service itself isn't news: list the others.
  const reaches = (active?.reaches ?? []).filter((s) => s.id !== serviceId);
  return (
    <div className="glass panel">
      <div className="grid-2 docs-layout">
        <div className="doc-list">
          {library ? docs.map(item) : own.map(item)}
          {!library && tagged.length > 0 && (
            <>
              <div className="section-label doc-list-label">
                <Tag size={12} aria-hidden /> From tags
              </div>
              {tagged.map(item)}
            </>
          )}
          {editable && (
            <button className="ghost" onClick={create}>
              <Plus /> {library ? "New document" : "New page"}
            </button>
          )}
        </div>
        <div className="min-w-0">
          {!active &&
            (library ? (
              <EmptyState icon={<BookOpen />}>
                {filter && (filter.q || filter.tag || filter.service)
                  ? "No documents match these filters."
                  : `No documents yet.${editable ? " Write one here, tag it (docker, media…), and it shows on every service with that tag." : ""}`}
              </EmptyState>
            ) : (
              <EmptyState icon={<BookOpen />}>
                No documentation yet.
                {editable && " Create a page to start a runbook, or tag a document on the Documents page with one of this service's tags."}
              </EmptyState>
            ))}
          {active && !draft && (
            <>
              <div className="row mb-8">
                <span className="faint fs-sm grow">
                  Updated <TimeAgo iso={active.updated_at} />
                </span>
                <button className="ghost icon no-print" aria-label="Print" data-tip="Print" onClick={() => window.print()}>
                  <Printer />
                </button>
                <button className="ghost no-print" onClick={() => setHistory(true)}>
                  <History /> History
                </button>
                {editable && (
                  <button className="no-print" onClick={startEdit}>
                    <Pencil /> Edit <Kbd combo="e" className="desktop-only" />
                  </button>
                )}
              </div>
              <div className="doc-meta no-print">
                <TagPills tags={active.tags} to={docLink} highlight={active.via} />
                <span className="faint fs-sm">
                  {active.service ? (
                    <>
                      Written for <Link to={servicePath(active.service.slug, "docs")}>{active.service.name}</Link>
                    </>
                  ) : (
                    "Library document"
                  )}
                  {reaches.length > 0 && (
                    <>
                      {active.service || !library ? " · also on " : " · shows on "}
                      {reaches.map((s, i) => (
                        <span key={s.id}>
                          {i > 0 && ", "}
                          <Link to={`${servicePath(s.slug, "docs")}?doc=${active.id}`} title={`via ${s.via.join(", ")}`}>
                            {s.name}
                          </Link>
                        </span>
                      ))}
                    </>
                  )}
                </span>
              </div>
              <div className="doc-print">
                <h1 className="print-only">{active.title}</h1>
                <Markdown>{active.content || "_Empty page._"}</Markdown>
              </div>
              {canEdit(user) && <LinkedPasswords docId={active.id} editable={editable} />}
              <Attachments docId={active.id} editable={editable} />
            </>
          )}
          {active && draft && (
            <div className="stack">
              <div className="row">
                <input
                  className="strong"
                  aria-label="Title"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
                <button className="ghost icon danger" aria-label="Delete page" data-tip="Delete page" onClick={remove}>
                  <Trash2 />
                </button>
              </div>
              <div className="form-grid">
                <label className="field">
                  Tags
                  <TagInput value={draft.tags} onChange={(tags) => setDraft({ ...draft, tags })} />
                  <span className="faint fs-xs">Shows on every service with one of these tags.</span>
                </label>
                <label className="field">
                  Written for
                  <select
                    value={draft.service_id ?? ""}
                    onChange={(e) => setDraft({ ...draft, service_id: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">No service (library, tags only)</option>
                    {services.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="grid-2 even">
                <textarea
                  className="code min-h-420"
                  aria-label="Content (Markdown)"
                  value={draft.content}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                />
                <div className="max-h-460 scroll-y">
                  <div className="faint row fs-sm mb-6">
                    <Eye size={14} /> Preview
                  </div>
                  <Markdown>{draft.content}</Markdown>
                </div>
              </div>
              {error && <div className="error-text">{error}</div>}
              <div className="row end">
                <button onClick={() => setDraft(null)}>Cancel</button>
                <button className="primary" disabled={!draft.title.trim()} onClick={save}>
                  <Save /> Save <Kbd combo="mod+s" className="on-accent desktop-only" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {history && active && (
        <DocHistory
          doc={active}
          editable={editable}
          onClose={() => setHistory(false)}
          onRestored={() => {
            setHistory(false);
            load(active.id);
          }}
        />
      )}
    </div>
  );
}

/** Passwords linked to a doc: copy and reveal right here (audited like anywhere else). Editors only. */
function LinkedPasswords({ docId, editable }: { docId: number; editable: boolean }) {
  const toast = useToast();
  const [items, setItems] = useState<VaultRow[] | null>(null);
  const [revealed, setRevealed] = useState<Record<number, string>>({});
  const [picking, setPicking] = useState(false);
  const load = () =>
    api
      .get<VaultRow[]>(`/docs/${docId}/vault`)
      .then(setItems)
      .catch(() => setItems([]));
  useEffect(() => {
    setRevealed({});
    load();
  }, [docId]); // eslint-disable-line react-hooks/exhaustive-deps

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

  if (!items || (!items.length && !editable)) return null;
  return (
    <div className="attachments linked-passwords no-print">
      <div className="row mb-6">
        <KeyRound size={14} />
        <strong className="fs-ui grow">Passwords</strong>
        {editable && (
          <button className="sm" onClick={() => setPicking(true)}>
            <Link2 size={14} /> {items.length ? "Change" : "Link passwords"}
          </button>
        )}
      </div>
      {items.length === 0 ? (
        <div className="faint fs-md">Link the logins this doc needs, to copy them from here.</div>
      ) : (
        <ul>
          {items.map((it) => (
            <li key={it.id}>
              <span className="col items-start min-w-0">
                <span className="strong truncate">{it.name}</span>
                <span className="faint fs-xs truncate">
                  {[it.username, it.service ? it.service.name : "Shared"].filter(Boolean).join(" · ")}
                </span>
                {revealed[it.id] !== undefined && <code className="block mt-4 pre-wrap">{revealed[it.id]}</code>}
              </span>
              <span className="grow" />
              {it.type === "totp" ? (
                <TotpCode item={it} onCopy={toast.success} />
              ) : (
                <>
                  <button
                    className="ghost icon"
                    aria-label={revealed[it.id] !== undefined ? `Hide ${it.name}` : `Reveal ${it.name}`}
                    data-tip={revealed[it.id] !== undefined ? "Hide" : "Reveal"}
                    onClick={() => reveal(it)}
                  >
                    {revealed[it.id] !== undefined ? <EyeOff /> : <Eye />}
                  </button>
                  <button className="ghost icon" aria-label={`Copy ${it.name}`} data-tip="Copy" onClick={() => copySecret(it)}>
                    <Copy />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {picking && (
        <PasswordPicker
          selected={items.map((i) => i.id)}
          onClose={() => setPicking(false)}
          onSave={async (ids) => {
            setItems(await api.put<VaultRow[]>(`/docs/${docId}/vault`, { vault_ids: ids }));
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

/** Pick vault items (by name, username, service or tag) to link to a doc. */
function PasswordPicker({
  selected,
  onClose,
  onSave,
}: {
  selected: number[];
  onClose: () => void;
  onSave: (ids: number[]) => Promise<void>;
}) {
  const [rows, setRows] = useState<VaultRow[] | null>(null);
  const [chosen, setChosen] = useState<Set<number>>(new Set(selected));
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<VaultRow[]>("/vault")
      .then(setRows)
      .catch((e) => setError(errMsg(e)));
  }, []);
  const needle = q.trim().toLowerCase();
  const shown = (rows ?? []).filter(
    (r) => !needle || `${r.name} ${r.username ?? ""} ${r.service?.name ?? "shared"} ${r.tags.join(" ")}`.toLowerCase().includes(needle),
  );
  const toggle = (id: number) =>
    setChosen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <Dialog title="Link passwords" onClose={onClose}>
      <div className="stack">
        <input
          type="search"
          placeholder="Search passwords…"
          aria-label="Search passwords"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        {!rows && !error && <Skeleton lines={4} />}
        {rows && rows.length === 0 && <EmptyState icon={<KeyRound />}>Nothing in Passwords yet.</EmptyState>}
        <div className="guest-pick">
          {shown.map((r) => (
            <label key={r.id} className="check">
              <input type="checkbox" checked={chosen.has(r.id)} onChange={() => toggle(r.id)} />
              <span className="grow min-w-0">
                <span className="strong">{r.name}</span>
                <span className="faint fs-sm">
                  {" "}
                  · {r.service ? r.service.name : "Shared"}
                  {r.username && ` · ${r.username}`}
                </span>
              </span>
              <TagPills tags={r.tags} />
            </label>
          ))}
        </div>
        {error && <div className="error-text">{error}</div>}
        <div className="row">
          <span className="faint fs-sm grow">{chosen.size} linked</span>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={() => onSave([...chosen]).catch((e) => setError(errMsg(e)))}>
            Save
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Earlier versions of a doc, each compared with the one after it (or the current text). */
function DocHistory({ doc, editable, onClose, onRestored }: { doc: Doc; editable: boolean; onClose: () => void; onRestored: () => void }) {
  const [versions, setVersions] = useState<DocVersion[] | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const [texts, setTexts] = useState<Record<number, DocVersion>>({});
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    api
      .get<DocVersion[]>(`/docs/${doc.id}/versions`)
      .then((v) => {
        setVersions(v);
        setSel(v[0]?.id ?? null);
      })
      .catch((e) => setError(errMsg(e)));
  }, [doc.id]);
  useEffect(() => {
    if (sel == null || texts[sel]) return;
    api
      .get<DocVersion>(`/docs/${doc.id}/versions/${sel}`)
      .then((v) => setTexts((t) => ({ ...t, [v.id]: v })))
      .catch((e) => setError(errMsg(e)));
  }, [sel, doc.id, texts]);

  const idx = versions?.findIndex((v) => v.id === sel) ?? -1;
  const chosen = sel != null ? texts[sel] : undefined;
  // What came after this version: the next newer one, or the doc as it is now.
  const newerId = idx > 0 ? versions![idx - 1].id : null;
  const newer = newerId != null ? texts[newerId] : { title: doc.title, content: doc.content };
  useEffect(() => {
    if (newerId != null && !texts[newerId]) {
      api
        .get<DocVersion>(`/docs/${doc.id}/versions/${newerId}`)
        .then((v) => setTexts((t) => ({ ...t, [v.id]: v })))
        .catch(() => {});
    }
  }, [newerId, doc.id, texts]);
  const lines = chosen && newer ? diffLines(chosen.content ?? "", newer.content ?? "") : [];

  return (
    <Dialog title={`History of ${doc.title}`} onClose={onClose} wide>
      {error && <div className="error-text">{error}</div>}
      {versions && versions.length === 0 && (
        <EmptyState icon={<History />}>No earlier versions yet. Each save keeps the previous text here (the last 50).</EmptyState>
      )}
      {versions && versions.length > 0 && (
        <div className="doc-history">
          <div className="doc-list">
            {versions.map((v) => (
              <button key={v.id} className={v.id === sel ? "on" : ""} onClick={() => setSel(v.id)}>
                <span className="col items-start">
                  <span>{new Date(v.created_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span>
                  <span className="faint fs-xs">
                    {v.author ?? "someone"} · {v.title}
                  </span>
                </span>
              </button>
            ))}
          </div>
          <div className="min-w-0">
            <div className="row mb-8">
              <span className="subtle grow fs-md">
                Changes from this version to {newerId != null ? "the next one" : "the current text"}
                {chosen && newer && chosen.title !== newer.title && (
                  <>
                    {" "}
                    · title “{chosen.title}” → “{newer.title}”
                  </>
                )}
              </span>
              {editable && chosen && (
                <button onClick={() => setRestoring(true)}>
                  <RotateCcw /> Restore this version
                </button>
              )}
            </div>
            {!chosen ? (
              <Skeleton lines={8} />
            ) : (
              <pre className="diff">
                {lines.map((l, i) => (
                  <div key={i} className={`diff-${l.kind}`}>
                    {l.kind === "add" ? "+ " : l.kind === "del" ? "− " : "  "}
                    {l.text || " "}
                  </div>
                ))}
              </pre>
            )}
          </div>
        </div>
      )}
      {restoring && chosen && (
        <ConfirmDialog
          title="Restore this version?"
          confirmLabel="Restore"
          danger={false}
          onClose={() => setRestoring(false)}
          onConfirm={async () => {
            await api.post(`/docs/${doc.id}/versions/${chosen.id}/restore`);
            setRestoring(false);
            onRestored();
          }}
        >
          The page goes back to this text. What's there now is kept in the history, so you can undo this.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Files attached to a doc (compose files, configs). Downloads only; up to 5 MB each. */
function Attachments({ docId, editable }: { docId: number; editable: boolean }) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<Attachment | null>(null);
  const load = () => {
    api
      .get<Attachment[]>(`/docs/${docId}/attachments`)
      .then(setItems)
      .catch((e) => setError(errMsg(e)));
  };
  useEffect(load, [docId]);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setError(null);
    setBusy(true);
    try {
      for (const f of Array.from(files)) {
        if (f.size > 5 * 1024 * 1024) throw new Error(`${f.name} is over 5 MB`);
        await api.post(`/docs/${docId}/attachments`, { filename: f.name, content_type: f.type || null, data: await toBase64(f) });
      }
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  if (!items.length && !editable) return null;
  return (
    <div className="attachments no-print">
      <div className="row mb-6">
        <Paperclip size={14} />
        <strong className="fs-ui grow">Attachments</strong>
        {editable && (
          <label className="btn sm">
            <Upload size={14} /> {busy ? "Uploading…" : "Attach files"}
            <input
              className="hidden"
              type="file"
              multiple
              disabled={busy}
              onChange={(e) => {
                upload(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </div>
      {error && <div className="error-text fs-md">{error}</div>}
      {items.length === 0 ? (
        <div className="faint fs-md">Compose files, configs and the like (up to 5 MB each).</div>
      ) : (
        <ul>
          {items.map((a) => (
            <li key={a.id}>
              <a href={`/api/attachments/${a.id}`} download={a.filename}>
                {a.filename}
              </a>
              <span className="faint">
                {formatBytes(a.size)} · <TimeAgo iso={a.created_at} />
              </span>
              {editable && (
                <button
                  className="ghost icon danger"
                  aria-label="Delete attachment"
                  data-tip="Delete attachment"
                  onClick={() => setDeleting(a)}
                >
                  <Trash2 />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.filename}?`}
          confirmLabel="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api.del(`/attachments/${deleting.id}`);
            setDeleting(null);
            load();
          }}
        >
          The file is removed from this doc.
        </ConfirmDialog>
      )}
    </div>
  );
}
