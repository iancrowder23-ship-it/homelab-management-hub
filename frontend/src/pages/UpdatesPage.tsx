import { useState } from "react";
import { Link } from "react-router-dom";
import { PackageCheck, RefreshCw } from "lucide-react";
import { api, canEdit, isAdmin, servicePath, type PveConnectionResources } from "../lib/api";
import { useAuth } from "../auth";
import { useApi } from "../lib/hooks";
import { Dot } from "../components/common";
import { NodeUpdates } from "../components/ProxmoxHealth";
import { EmptyState, ErrorState, PageSkeleton, TimeAgo, useToast } from "../ui";
import { usePageTitle } from "../lib/title";

interface ContainerRow {
  name: string;
  image: string;
  state: string | null;
  status: "update" | "up_to_date" | "unknown" | "pinned" | "local";
  message: string | null;
}

interface ImageResult {
  checked_at: string | null;
  updates?: number;
  sources: {
    widget_id: number;
    type: string;
    title: string;
    service: { id: number; name: string; slug: string } | null;
    containers: ContainerRow[];
    error: string | null;
    note: string | null;
  }[];
}

const LABEL: Record<ContainerRow["status"], string> = {
  update: "Newer image available",
  up_to_date: "Up to date",
  unknown: "Couldn't tell",
  pinned: "Pinned",
  local: "Built locally",
};
const DOT: Record<ContainerRow["status"], string | undefined> = {
  update: "warn",
  up_to_date: "up",
  unknown: "unknown",
  pinned: undefined,
  local: undefined,
};

/** Updates: container images with newer versions, and the Proxmox hosts' packages. */
export default function UpdatesPage() {
  const { user } = useAuth();
  const toast = useToast();
  const images = useApi<{ result: ImageResult | null }>("/updates/images");
  const pve = useApi<{ connections: PveConnectionResources[] }>("/proxmox/resources");
  const [busy, setBusy] = useState(false);
  usePageTitle("Updates");
  const check = async () => {
    setBusy(true);
    try {
      await api.post("/updates/images/check");
      await images.reload();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  if (!canEdit(user)) return <div className="glass panel subtle">Updates are for editors and admins.</div>;
  const r: ImageResult | undefined = images.data ? (images.data.result ?? { checked_at: null, sources: [] }) : undefined;
  const nodes = (pve.data?.connections ?? []).flatMap((c) => c.nodes.filter((n) => n.status === "online").map((n) => ({ c, n: n.node! })));
  return (
    <div>
      <div className="page-head">
        <h1>Updates</h1>
        {r?.updates ? <span className="pill">{r.updates} images</span> : null}
        <div className="grow" />
        <button disabled={busy} onClick={check}>
          <RefreshCw className={busy ? "spin" : undefined} /> Check images now
        </button>
      </div>
      {images.error && !images.data && <ErrorState error={images.error} onRetry={images.reload} />}
      {!images.data && !images.error && <PageSkeleton panels={2} />}
      {r && (
        <div className="stack">
          <div className="faint fs-sm">
            Container images are checked every 12 hours against their registry
            {r.checked_at ? (
              <>
                {" "}
                (last <TimeAgo iso={r.checked_at} />)
              </>
            ) : (
              ""
            )}
            . Nothing is pulled or restarted; update with <code>docker compose pull &amp;&amp; docker compose up -d</code>, or a recipe.
          </div>
          {r.sources.length === 0 && (
            <div className="glass panel">
              <EmptyState icon={<PackageCheck />}>
                Add a Docker or Portainer containers widget to a service, and the hub checks whether each container runs the newest image
                for its tag.
              </EmptyState>
            </div>
          )}
          {r.sources.map((s) => (
            <div key={s.widget_id} className="glass panel scroll-x">
              <div className="panel-head">
                <h3>{s.title}</h3>
                {s.service && (
                  <Link className="faint fs-sm" to={servicePath(s.service.slug)}>
                    {s.service.name}
                  </Link>
                )}
              </div>
              {s.error && <div className="error-text">{s.error}</div>}
              {s.note && <div className="faint fs-sm mb-8">{s.note}</div>}
              {s.containers.length > 0 && (
                <table className="list">
                  <tbody>
                    {s.containers.map((c) => (
                      <tr key={c.name}>
                        <td className="w-20">
                          <Dot status={DOT[c.status]} />
                        </td>
                        <td>
                          <div className="strong">{c.name}</div>
                          <div className="faint fs-sm mono">{c.image}</div>
                        </td>
                        <td className={c.status === "update" ? "strong" : "subtle"}>{LABEL[c.status]}</td>
                        <td className="faint fs-sm max-w-320">{c.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))}
          {nodes.map(({ c, n }) => (
            <div key={`${c.id}-${n}`} className="glass panel">
              <div className="faint fs-sm mb-8">
                Proxmox {n}
                {(pve.data?.connections.length ?? 0) > 1 ? ` · ${c.name}` : ""}
              </div>
              <NodeUpdates conn={c.id} node={n} />
            </div>
          ))}
          <div className="faint fs-sm">
            To update the OS inside containers, run the &ldquo;Install updates&rdquo; starter recipe on them
            {isAdmin(user) ? (
              <>
                {" "}
                (or schedule it in <Link to="/settings/automations">Settings › Automations</Link>)
              </>
            ) : null}
            .
          </div>
        </div>
      )}
    </div>
  );
}
