import type { HTMLAttributes } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, GripVertical, Pencil } from "lucide-react";
import type { Service } from "../lib/api";
import { Dot, ServiceIcon } from "./common";
import { StatsWidget } from "./WidgetView";
import { useTheme } from "../theme";

export function serviceStatus(s: Service): { status: string; title: string } | null {
  if (!s.monitors.length) return null;
  const order = ["down", "warn", "unknown", "up"];
  const worst = [...s.monitors].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))[0];
  const latency = worst.last_latency_ms != null ? ` · ${worst.last_latency_ms} ms` : "";
  return { status: worst.status, title: `${worst.name}: ${worst.status}${latency}${worst.last_message ? `\n${worst.last_message}` : ""}` };
}

interface Props {
  service: Service;
  editing?: boolean;
  onEdit?: () => void;
  dragHandle?: HTMLAttributes<HTMLButtonElement>;
}

/** Homepage-style card. Click opens the service's URL; the "site" page is one click away. */
export default function ServiceCard({ service: s, editing, onEdit, dragHandle }: Props) {
  const { appearance } = useTheme();
  const st = serviceStatus(s);
  const cardWidgets = s.widgets.filter((w) => w.type !== "markdown");
  const latency = s.monitors.find((m) => m.last_latency_ms != null)?.last_latency_ms;

  const body = (
    <>
      <div className="card-top">
        <ServiceIcon icon={s.icon} name={s.name} />
        <div className="card-text">
          <div className="card-title">{s.name}</div>
          {appearance.show_descriptions && (s.description || s.url) && (
            <div className="card-desc">{s.description || s.url?.replace(/^https?:\/\//, "")}</div>
          )}
        </div>
      </div>
      {!editing && cardWidgets.slice(0, 1).map((w) => <StatsWidget key={w.id} widget={w} />)}
    </>
  );

  if (editing) {
    return (
      <div className="card glass">
        <div className="edit-tools">
          <button className="ghost icon" onClick={onEdit} title="Edit"><Pencil /></button>
          <button className="ghost icon drag-handle" title="Drag to move" {...dragHandle}><GripVertical /></button>
        </div>
        {body}
      </div>
    );
  }

  return (
    <div className="card glass">
      <div className="status-corner">
        {latency != null && <span>{latency} ms</span>}
        {st && <Dot status={st.status} title={st.title} />}
      </div>
      <a href={s.url ?? `/s/${s.slug}`} target={s.url ? "_blank" : undefined} rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "none" }}>
        {body}
      </a>
      <div className="row" style={{ fontSize: 12, marginTop: -4 }}>
        <Link to={`/s/${s.slug}`} className="faint">Details</Link>
        {s.ip && <span className="faint">· {s.ip}</span>}
        {s.url && <ExternalLink size={12} className="faint" style={{ marginLeft: "auto" }} />}
      </div>
    </div>
  );
}
