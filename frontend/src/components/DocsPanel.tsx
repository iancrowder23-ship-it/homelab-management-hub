import { useEffect, useState } from "react";
import { BookOpen, Eye, Pencil, Plus, Save, Trash2 } from "lucide-react";
import { api, type Doc } from "../lib/api";
import { timeAgo } from "../lib/format";
import { Empty, Markdown, errMsg } from "./common";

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
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [activeId, setActiveId] = useState<number | null>(initialDocId ?? null);
  const [draft, setDraft] = useState<{ title: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (selectId?: number) => {
    const d = await api.get<Doc[]>(`/services/${serviceId}/docs`);
    setDocs(d);
    setActiveId((cur) => selectId ?? (d.find((x) => x.id === cur) ? cur : d[0]?.id ?? null));
  };
  useEffect(() => { load(initialDocId); }, [serviceId]); // eslint-disable-line react-hooks/exhaustive-deps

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
    if (!active || !confirm(`Delete "${active.title}"?`)) return;
    await api.del(`/docs/${active.id}`);
    setDraft(null);
    load();
  };

  // Cmd/Ctrl+S saves while editing.
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); save(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!docs) return null;

  return (
    <div className="glass panel">
      <div className="grid-2" style={{ gridTemplateColumns: "200px minmax(0, 1fr)" }}>
        <div className="doc-list">
          {docs.map((d) => (
            <button key={d.id} className={d.id === activeId ? "on" : ""} onClick={() => { setDraft(null); setActiveId(d.id); }}>{d.title}</button>
          ))}
          {editable && <button className="ghost" onClick={create}><Plus /> New page</button>}
        </div>
        <div>
          {!active && <Empty icon={<BookOpen />}>No documentation yet.{editable && " Create a page to start a runbook."}</Empty>}
          {active && !draft && (
            <>
              <div className="row" style={{ marginBottom: 8 }}>
                <span className="faint" style={{ fontSize: 12, flex: 1 }}>Updated {timeAgo(active.updated_at)}</span>
                {editable && <button onClick={() => setDraft({ title: active.title, content: active.content })}><Pencil /> Edit</button>}
              </div>
              <Markdown>{active.content || "_Empty page._"}</Markdown>
            </>
          )}
          {active && draft && (
            <div className="stack">
              <div className="row">
                <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} style={{ fontWeight: 600 }} />
                <button className="ghost icon danger" title="Delete page" onClick={remove}><Trash2 /></button>
              </div>
              <div className="grid-2" style={{ gridTemplateColumns: "1fr 1fr" }}>
                <textarea className="code" value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} style={{ minHeight: 420 }} />
                <div style={{ maxHeight: 460, overflowY: "auto" }}>
                  <div className="faint row" style={{ fontSize: 12, marginBottom: 6 }}><Eye size={14} /> Preview</div>
                  <Markdown>{draft.content}</Markdown>
                </div>
              </div>
              {error && <div className="error-text">{error}</div>}
              <div className="row end">
                <button onClick={() => setDraft(null)}>Cancel</button>
                <button className="primary" onClick={save}><Save /> Save <span className="kbd" style={{ color: "inherit" }}>⌘S</span></button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
