import { useEffect, useState } from "react";
import { BookOpen, Eye, History, Paperclip, Pencil, Plus, Printer, RotateCcw, Save, Trash2, Upload } from "lucide-react";
import { api, type Attachment, type Doc, type DocVersion } from "../lib/api";
import { formatBytes } from "../lib/format";
import { diffLines } from "../lib/diff";
import { Markdown, errMsg, usePoll } from "./common";
import { Dialog, ConfirmDialog, EmptyState, useConfirm, ErrorState, Skeleton, Kbd, TimeAgo } from "../ui";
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

export default function DocsPanel({ serviceId, initialDocId, editable }: { serviceId: number; initialDocId?: number; editable: boolean }) {
  const confirm = useConfirm();
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [activeId, setActiveId] = useState<number | null>(initialDocId ?? null);
  const [draft, setDraft] = useState<{ title: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState(false);

  const load = async (selectId?: number) => {
    const d = await api.get<Doc[]>(`/services/${serviceId}/docs`);
    setDocs(d);
    setActiveId((cur) => selectId ?? (d.find((x) => x.id === cur) ? cur : (d[0]?.id ?? null)));
  };
  const { error: loadError, retry } = usePoll(() => load(initialDocId), 0, [serviceId]);

  const active = docs?.find((d) => d.id === activeId) ?? null;

  const create = async () => {
    const doc = await api.post<Doc>(`/services/${serviceId}/docs`, { title: docs?.length ? "New page" : "Runbook", content: TEMPLATE });
    await load(doc.id);
    setDraft({ title: doc.title, content: doc.content });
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
      !(await confirm({ title: `Delete "${active.title}"?`, message: "The doc, its history and its attachments are deleted." }))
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

  const startEdit = () => active && setDraft({ title: active.title, content: active.content });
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

  return (
    <div className="glass panel">
      <div className="grid-2 docs-layout">
        <div className="doc-list">
          {docs.map((d) => (
            <button
              key={d.id}
              className={d.id === activeId ? "on" : ""}
              onClick={() => {
                setDraft(null);
                setActiveId(d.id);
              }}
            >
              {d.title}
            </button>
          ))}
          {editable && (
            <button className="ghost" onClick={create}>
              <Plus /> New page
            </button>
          )}
        </div>
        <div>
          {!active && <EmptyState icon={<BookOpen />}>No documentation yet.{editable && " Create a page to start a runbook."}</EmptyState>}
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
              <div className="doc-print">
                <h1 className="print-only">{active.title}</h1>
                <Markdown>{active.content || "_Empty page._"}</Markdown>
              </div>
              <Attachments docId={active.id} editable={editable} />
            </>
          )}
          {active && draft && (
            <div className="stack">
              <div className="row">
                <input className="strong" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
                <button className="ghost icon danger" aria-label="Delete page" data-tip="Delete page" onClick={remove}>
                  <Trash2 />
                </button>
              </div>
              <div className="grid-2 even">
                <textarea
                  className="code min-h-420"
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
                <button className="primary" onClick={save}>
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
