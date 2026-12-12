import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { api, servicePath } from "../lib/api";
import { errMsg } from "../components/common";
import { ErrorState, Skeleton } from "../ui";
import { usePageTitle } from "../lib/title";

/** Where a `[[Service/Doc]]` link in a doc goes: looks the names up, then opens the doc. */
export default function DocLinkPage() {
  const [params] = useSearchParams();
  const to = params.get("to") ?? "";
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  usePageTitle("Opening doc");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setError(null);
    api
      .get<{ slug: string | null; doc_id: number | null }>(`/docs/resolve?to=${encodeURIComponent(to)}`)
      .then((r) =>
        setTarget(
          !r.slug ? `/documents?doc=${r.doc_id}` : r.doc_id ? `${servicePath(r.slug, "docs")}?doc=${r.doc_id}` : servicePath(r.slug),
        ),
      )
      .catch((e) => setError(errMsg(e)));
  }, [to, attempt]);
  if (target) return <Navigate to={target} replace />;
  if (error) return <ErrorState title={`Couldn't follow the link [[${to}]]`} error={error} onRetry={() => setAttempt((a) => a + 1)} />;
  return (
    <div className="glass panel" role="status">
      <Skeleton lines={3} />
    </div>
  );
}
