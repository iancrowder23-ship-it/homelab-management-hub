import { useState } from "react";
import { Boxes } from "lucide-react";
import { api, type ContainerSource } from "../lib/api";
import { usePoll } from "./common";

const TONE: Record<string, string> = { running: "up", restarting: "warn", paused: "warn", exited: "down", dead: "down", created: "unknown" };

/**
 * Containers from the service's Docker or Portainer-containers widgets (read-only). Each
 * widget's name filter picks this service's containers out of the host's list.
 */
export default function Containers({ serviceId }: { serviceId: number }) {
  const [sources, setSources] = useState<ContainerSource[] | null>(null);
  usePoll(() => { api.get<{ sources: ContainerSource[] }>(`/services/${serviceId}/containers`).then((r) => setSources(r.sources)).catch(() => {}); }, 30000, [serviceId]);
  if (!sources?.length) return null;
  return (
    <div className="glass panel">
      <div className="panel-head"><Boxes size={16} /><h3>Containers</h3></div>
      {sources.map((src) => (
        <div key={src.widget_id} className="stack" style={{ gap: 6 }}>
          {sources.length > 1 && <div className="faint" style={{ fontSize: 12 }}>{src.title || (src.type === "docker" ? "Docker" : "Portainer")}</div>}
          {src.error && <div className="error-text" style={{ fontSize: 12.5 }}>{src.error}</div>}
          {!src.error && src.containers.length === 0 && <div className="subtle" style={{ fontSize: 13 }}>No containers match this widget's name filter.</div>}
          {src.containers.length > 0 && (
            <table className="list">
              <tbody>
                {src.containers.map((c) => (
                  <tr key={c.id}>
                    <td style={{ width: 20 }}><span className={`dot ${TONE[c.state ?? ""] ?? "unknown"}`} title={c.state ?? undefined} /></td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{c.name}</div>
                      <div className="faint mono" style={{ fontSize: 11.5 }}>{c.image}</div>
                    </td>
                    <td className="subtle" style={{ fontSize: 12.5 }}>{c.status}</td>
                    <td className="subtle mono" style={{ fontSize: 11.5 }}>{c.ports.join(" ")}</td>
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
