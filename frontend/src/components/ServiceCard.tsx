import type { HTMLAttributes } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, GripVertical, Pencil, Star, Wrench } from "lucide-react";
import { servicePath, type Service } from "../lib/api";
import { isDegraded, worstStatus } from "../lib/services";
import { useAuth } from "../auth";
import { Dot, ServiceIcon } from "./common";
import { StatsWidget } from "./WidgetView";
import { useTheme } from "../theme";
import { formatDateTime } from "../lib/format";
import { friendlyMessage } from "../lib/errors";
import { useContextMenu } from "../ui";
import { useServiceMenu } from "./HubContextMenu";

/** "degraded, because the NAS is down" */
export function degradedText(s: Service): string {
  const names = s.degraded_by ?? [];
  const list = names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `Degraded, because ${list} ${names.length === 1 ? "is" : "are"} down`;
}

/** Status dot for a service: its worst monitor, or "degraded" when a dependency is down. */
export function serviceStatus(s: Service): { status: string; title: string } | null {
  const status = worstStatus(s);
  const extra = s.maintenance ? "\nIn maintenance: alerts are paused" : "";
  if (isDegraded(s)) return { status: "degraded", title: degradedText(s) + extra };
  if (!status) return s.maintenance ? { status: "unknown", title: extra.trim() } : null;
  const worst = s.monitors.find((m) => m.status === status) ?? s.monitors[0];
  if (!worst) return { status, title: status + extra };
  const latency = worst.last_latency_ms != null ? ` · ${worst.last_latency_ms} ms` : "";
  return {
    status,
    title: `${worst.name}: ${worst.status}${latency}${worst.last_message ? `\n${friendlyMessage(worst.last_message)}` : ""}${extra}`,
  };
}

/** Small "Maintenance" badge for cards, rows and the site header. */
export function MaintenanceBadge({ service }: { service: Service }) {
  if (!service.maintenance) return null;
  const until = service.maintenance.until ? ` until ${formatDateTime(service.maintenance.until)}` : "";
  return (
    <span className="pill maint" title={`${service.maintenance.reason ?? "Maintenance"}${until}`}>
      <Wrench /> Maintenance
    </span>
  );
}

/** Star button that pins or unpins a service in the sidebar (stored per user). */
export function PinButton({ service, className = "ghost icon" }: { service: Service; className?: string }) {
  const { prefs, savePrefs } = useAuth();
  const pinned = (prefs.pinned ?? []).includes(service.id);
  const toggle = () => {
    const list = prefs.pinned ?? [];
    savePrefs({ pinned: pinned ? list.filter((id) => id !== service.id) : [...list, service.id] }).catch(() => {});
  };
  return (
    <button
      className={`${className} pin ${pinned ? "on" : ""}`}
      title={pinned ? "Unpin from sidebar" : "Pin to sidebar"}
      aria-pressed={pinned}
      aria-label={pinned ? `Unpin ${service.name}` : `Pin ${service.name}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        toggle();
      }}
    >
      <Star />
    </button>
  );
}

/** Opens the service's own app (its URL) in a new tab. */
export function OpenAppButton({ service }: { service: Service }) {
  if (!service.url) return null;
  return (
    <a
      className="btn ghost icon open-app"
      href={service.url}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open ${service.url.replace(/^https?:\/\//, "")}`}
      aria-label={`Open ${service.name}`}
      onClick={(e) => e.stopPropagation()}
    >
      <ArrowUpRight />
    </a>
  );
}

interface Props {
  service: Service;
  editing?: boolean;
  onEdit?: () => void;
  dragHandle?: HTMLAttributes<HTMLButtonElement>;
}

/**
 * Homepage-style card. Clicking it opens the service's site (a real link, so middle-click and
 * Cmd/Ctrl-click open a new tab); the ↗ button opens the app itself.
 */
export default function ServiceCard({ service: s, editing, onEdit, dragHandle }: Props) {
  const { appearance } = useTheme();
  const { prefs } = useAuth();
  const pinned = (prefs.pinned ?? []).includes(s.id);
  const st = serviceStatus(s);
  // Cards show one stats widget. Grafana panels are iframes, too heavy for a grid of cards.
  const cardWidgets = s.widgets.filter((w) => w.type !== "markdown" && w.type !== "grafana_panel");
  const latency = s.monitors.find((m) => m.last_latency_ms != null)?.last_latency_ms;
  const menu = useContextMenu();
  const serviceMenu = useServiceMenu();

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
          <button className="ghost icon" onClick={onEdit} aria-label="Edit" data-tip="Edit">
            <Pencil />
          </button>
          <button className="ghost icon drag-handle" aria-label="Drag to move" data-tip="Drag to move" {...dragHandle}>
            <GripVertical />
          </button>
        </div>
        {body}
      </div>
    );
  }

  return (
    <div
      className={`card glass clickable ${st?.status === "down" || st?.status === "warn" ? st.status : ""}`}
      onContextMenu={menu(serviceMenu(s))}
    >
      <Link to={servicePath(s.slug)} className="card-link" aria-label={s.name}>
        {body}
      </Link>
      <div className="status-corner">
        <MaintenanceBadge service={s} />
        {latency != null && !s.maintenance && <span className="latency">{latency} ms</span>}
        {pinned && <Star className="pinned-mark" aria-label="Pinned" />}
        {st && <Dot status={st.status} title={st.title} />}
      </div>
      <div className="card-actions">
        <PinButton service={s} />
        <OpenAppButton service={s} />
      </div>
    </div>
  );
}

/** One row of the compact list view. */
export function ServiceRow({ service: s }: { service: Service }) {
  const st = serviceStatus(s);
  const menu = useContextMenu();
  const serviceMenu = useServiceMenu();
  const latency = s.monitors.find((m) => m.last_latency_ms != null)?.last_latency_ms;
  return (
    <div className="svc-row clickable" onContextMenu={menu(serviceMenu(s))}>
      <Link to={servicePath(s.slug)} className="card-link" aria-label={s.name} />
      <Dot status={st?.status} title={st?.title ?? "No monitors"} />
      <ServiceIcon icon={s.icon} name={s.name} />
      <div className="svc-row-name">
        {s.name} <MaintenanceBadge service={s} />
      </div>
      <div className="svc-row-desc faint">{s.description || s.url?.replace(/^https?:\/\//, "") || ""}</div>
      <div className="svc-row-meta faint desktop-only">{s.ip}</div>
      <div className="svc-row-meta faint">{latency != null ? `${latency} ms` : ""}</div>
      <div className="card-actions">
        <PinButton service={s} />
        <OpenAppButton service={s} />
      </div>
    </div>
  );
}
