import { useEffect, useState } from "react";
import { api, type Service, type WidgetItem, type WidgetT } from "../lib/api";
import { serviceValues } from "../lib/grafana";
import { GrafanaFrame } from "./Grafana";
import { formatValue } from "../lib/format";
import { useAuth } from "../auth";
import { Markdown, usePoll } from "./common";
import { useTheme } from "../theme";
import { hour12 } from "../lib/look";

const FRONTEND_TYPES = new Set(["clock", "search", "markdown", "iframe", "grafana_panel"]);

/** Stats-row widget (API/internal). Polls its backend data endpoint. */
export function StatsWidget({ widget, interval = 30000 }: { widget: WidgetT; interval?: number }) {
  const [items, setItems] = useState<WidgetItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  usePoll(
    () => {
      api
        .get<{ items: WidgetItem[]; error: string | null }>(`/widgets/${widget.id}/data`)
        .then((d) => {
          setItems(d.items);
          setError(d.error);
        })
        .catch((e) => setError(e.message));
    },
    interval,
    [widget.id, JSON.stringify(widget.config)],
  );

  if (error)
    return (
      <div className="widget-error" title={error}>
        {error.length > 90 ? `${error.slice(0, 90)}…` : error}
      </div>
    );
  if (!items)
    return (
      <div className="stats">
        <div className="stat">
          <div className="v faint">…</div>
          <div className="l">loading</div>
        </div>
      </div>
    );
  return (
    <div className="stats">
      {items.map((it) => (
        <div key={it.label} className={`stat ${it.tone && Number(it.value) > 0 ? it.tone : ""}`}>
          <div className="v">{formatValue(it.value, it.fmt)}</div>
          <div className="l">{it.label}</div>
        </div>
      ))}
    </div>
  );
}

function Clock({ format24 }: { format24?: boolean }) {
  const { user } = useAuth();
  const { look } = useTheme();
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);
  const h = now.getHours();
  const greeting = h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  return (
    <div className="clock">
      <div className="time">
        {now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: format24 ? false : hour12(look.time_format) })}
      </div>
      <div className="clock-text">
        <div className="subtle">
          {greeting}, {user?.display_name || user?.username}
        </div>
        <div className="faint">{now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}</div>
      </div>
    </div>
  );
}

function WebSearch({ engine }: { engine?: string }) {
  const [q, setQ] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) window.open(`${engine || "https://duckduckgo.com/?q="}${encodeURIComponent(q)}`, "_blank", "noopener");
      }}
    >
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the web…" />
    </form>
  );
}

/** Renders any widget type. Header widgets get a glass container. ``service`` fills {{ip}}-style
 *  values in a Grafana panel's variables. */
export default function WidgetView({ widget, service }: { widget: WidgetT; service?: Service }) {
  const c = widget.config as Record<string, string | number | boolean | undefined>;
  if (!FRONTEND_TYPES.has(widget.type)) return <StatsWidget widget={widget} />;
  switch (widget.type) {
    case "clock":
      return <Clock format24={Boolean(c.format24)} />;
    case "search":
      return <WebSearch engine={c.engine as string | undefined} />;
    case "markdown":
      return <Markdown>{String(c.content ?? "")}</Markdown>;
    case "iframe":
      return (
        <iframe
          src={String(c.src ?? "")}
          className="embed-frame"
          style={{ height: Number(c.height) || 240 }}
          title={widget.title ?? "embed"}
        />
      );
    case "grafana_panel":
      return c.dashboard_uid ? (
        <GrafanaFrame
          uid={String(c.dashboard_uid)}
          panelId={c.panel_id == null ? null : Number(c.panel_id)}
          range={c.range as string | undefined}
          vars={(widget.config.vars ?? {}) as Record<string, string>}
          values={serviceValues(service)}
          height={Number(c.height) || undefined}
          title={widget.title ?? "Grafana panel"}
        />
      ) : (
        <div className="subtle">Pick a dashboard and panel.</div>
      );
    default:
      return null;
  }
}

export function HeaderWidget({ widget, onEdit }: { widget: WidgetT; onEdit?: () => void }) {
  return (
    <div className="glass info-widget" onDoubleClick={onEdit}>
      {widget.title && <div className="faint fs-sm mb-6 strong">{widget.title}</div>}
      <WidgetView widget={widget} />
    </div>
  );
}
