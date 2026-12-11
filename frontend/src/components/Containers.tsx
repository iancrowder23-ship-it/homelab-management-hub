import { useState } from "react";
import { Boxes } from "lucide-react";
import { api, type ContainerSource } from "../lib/api";
import { usePoll } from "./common";

const TONE: Record<string, string> = {
  running: "up",
  restarting: "warn",
  paused: "warn",
  exited: "down",
  dead: "down",
  created: "unknown",
};

/**
 * Containers from the service's Docker or Portainer-containers widgets (read-only). Each
 * widget's name filter picks this service's containers out of the host's list.
 */
export default function Containers({ serviceId }: { serviceId: number }) {
  const [sources, setSources] = useState<ContainerSource[] | null>(null);
  usePoll(
    () => {
      api
        .get<{ sources: ContainerSource[] }>(`/services/${serviceId}/containers`)
        .then((r) => setSources(r.sources))
        .catch(() => {});
    },
    30000,
    [serviceId],
  );
  if (!sources?.length) return null;
  return (
    <div className="glass panel">
      <div className="panel-head">
        <Boxes size={16} />
        <h3>Containers</h3>
      </div>
      {sources.map((src) => (
        <div key={src.widget_id} className="stack gap-6">
          {sources.length > 1 && <div className="faint fs-sm">{src.title || (src.type === "docker" ? "Docker" : "Portainer")}</div>}
          {src.error && <div className="error-text fs-md">{src.error}</div>}
          {!src.error && src.containers.length === 0 && <div className="subtle fs-ui">No containers match this widget's name filter.</div>}
          {src.containers.length > 0 && (
            <table className="list">
              <tbody>
                {src.containers.map((c) => (
                  <tr key={c.id}>
                    <td className="w-20">
                      <span className={`dot ${TONE[c.state ?? ""] ?? "unknown"}`} title={c.state ?? undefined} />
                    </td>
                    <td>
                      <div className="strong">{c.name}</div>
                      <div className="faint mono fs-xs">{c.image}</div>
                    </td>
                    <td className="subtle fs-md">{c.status}</td>
                    <td className="subtle mono fs-xs">{c.ports.join(" ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}
