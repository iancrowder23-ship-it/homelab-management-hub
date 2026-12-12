import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { canEdit } from "../lib/api";
import { useAuth } from "../auth";
import { useServices } from "../lib/services";
import DocsPanel from "../components/DocsPanel";
import { TagFilter, useTags } from "../components/Tags";
import { usePageTitle } from "../lib/title";

/**
 * Every doc in one place, apart from the services. A doc tagged "docker" shows on the Docs tab of
 * every service tagged "docker", so one write-up serves them all. Docs written on a service's
 * Docs tab are here too.
 */
export default function DocumentsPage() {
  const { user } = useAuth();
  const { data } = useServices();
  const [params, setParams] = useSearchParams();
  const [count, setCount] = useState<number | null>(null);
  const { data: tagData } = useTags();
  usePageTitle("Documents");

  const tag = params.get("tag") ?? "";
  const service = params.get("service") ?? "";
  const q = params.get("q") ?? "";
  const doc = Number(params.get("doc")) || undefined;
  const set = (k: string, v: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (v) next.set(k, v);
        else next.delete(k);
        next.delete("doc");
        return next;
      },
      { replace: true },
    );

  const services = useMemo(() => [...(data?.services ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [data]);
  // Tags that docs carry, then the ones only services carry (a doc tagged with those would reach them).
  const tags = useMemo(() => {
    const rows = tagData ?? [];
    return [...rows.filter((t) => t.docs > 0), ...rows.filter((t) => !t.docs && t.services > 0)].map((t) => t.tag);
  }, [tagData]);

  return (
    <div>
      <div className="page-head">
        <h1>Documents</h1>
        {count !== null && <span className="pill">{count === 1 ? "1 document" : `${count} documents`}</span>}
        <div className="grow" />
      </div>
      <div className="toolbar">
        <input
          type="search"
          className="w-240"
          placeholder="Search documents…"
          aria-label="Search documents"
          value={q}
          onChange={(e) => set("q", e.target.value)}
        />
        <select className="w-auto" value={service} onChange={(e) => set("service", e.target.value)} aria-label="Service">
          <option value="">Every document</option>
          <option value="none">Library only (no service)</option>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              Written for {s.name}
            </option>
          ))}
        </select>
      </div>
      <div className="mb-12">
        <TagFilter tags={tags} value={tag} onChange={(t) => set("tag", t)} />
      </div>
      <DocsPanel filter={{ q, tag, service }} initialDocId={doc} editable={canEdit(user)} onCount={setCount} />
    </div>
  );
}
