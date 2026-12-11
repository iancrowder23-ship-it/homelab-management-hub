import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { api, servicePath } from "../lib/api";
import { errMsg } from "../components/common";

/** Where a `[[Service/Doc]]` link in a doc goes: looks the names up, then opens the doc. */
export default function DocLinkPage() {
  const [params] = useSearchParams();
  const to = params.get("to") ?? "";
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<{ slug: string; doc_id: number | null }>(`/docs/resolve?to=${encodeURIComponent(to)}`)
      .then((r) => setTarget(r.doc_id ? `${servicePath(r.slug, "docs")}?doc=${r.doc_id}` : servicePath(r.slug)))
      .catch((e) => setError(errMsg(e)));
  }, [to]);
  if (target) return <Navigate to={target} replace />;
  return <div className="glass panel">{error ? <span className="error-text">Link [[{to}]]: {error}</span> : <span className="subtle">Opening…</span>}</div>;
}
