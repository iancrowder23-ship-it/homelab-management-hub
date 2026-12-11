import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { X } from "lucide-react";
import type { Service } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import { isDegraded, useServices, worstStatus } from "../lib/services";
import { ServiceIcon } from "../components/common";
import { usePageTitle } from "../lib/title";
import { hour12 } from "../lib/look";

const RANK = { down: 0, warn: 1, unknown: 2, up: 3, none: 4 } as const;
type Tone = keyof typeof RANK;

function tone(s: Service): Tone {
  if (s.maintenance) return "unknown";
  const st = worstStatus(s);
  if (st === "down") return "down";
  if (st === "warn" || isDegraded(s)) return "warn";
  return st ?? "none";
}

const LABEL: Record<Tone, string> = { down: "Down", warn: "Warning", unknown: "Unknown", up: "Up", none: "" };

/** Keeps the screen on where the browser allows it, and re-renders the clock. */
function useBoardClock(): Date {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15000);
    let lock: { release: () => Promise<void> } | null = null;
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } };
    const grab = () => {
      if (document.visibilityState === "visible")
        nav.wakeLock
          ?.request("screen")
          .then((l) => {
            lock = l;
          })
          .catch(() => {});
    };
    grab();
    document.addEventListener("visibilitychange", grab);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", grab);
      lock?.release().catch(() => {});
    };
  }, []);
  return now;
}

/** The board itself, shared by /board (signed in) and /display (a paired wall display). */
export function BoardView({
  services: all,
  loading,
  title,
  timeFormat,
  exit,
}: {
  services: Service[];
  loading: boolean;
  title: string;
  timeFormat: Parameters<typeof hour12>[0];
  exit?: ReactNode;
}) {
  const now = useBoardClock();
  const services = all.filter((s) => s.show_on_dashboard && s.monitors.length > 0);
  const sorted = [...services].sort((a, b) => RANK[tone(a)] - RANK[tone(b)] || a.name.localeCompare(b.name));
  const counts = { up: 0, warn: 0, down: 0 };
  for (const s of services) {
    const t = tone(s);
    if (t === "up" || t === "warn" || t === "down") counts[t] += 1;
  }
  const allGood = services.length > 0 && counts.down === 0 && counts.warn === 0;

  return (
    <div className="board">
      <header className="board-head">
        <div>
          <div className="board-title">{title}</div>
          <div className="board-time">{now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: hour12(timeFormat) })}</div>
        </div>
        <div className={`board-summary ${counts.down ? "down" : counts.warn ? "warn" : "up"}`}>
          {loading
            ? "Loading"
            : services.length === 0
              ? "No monitored services"
              : allGood
                ? "Everything is up"
                : [counts.down && `${counts.down} down`, counts.warn && `${counts.warn} with problems`].filter(Boolean).join(" · ")}
        </div>
        {exit}
      </header>
      <div className="board-grid">
        {sorted.map((s) => {
          const t = tone(s);
          return (
            <div key={s.id} className={`board-tile ${t}`}>
              <ServiceIcon icon={s.icon} name={s.name} size="lg" />
              <div className="board-name">{s.name}</div>
              <div className="board-state">
                {s.maintenance
                  ? "Maintenance"
                  : t === "warn" && isDegraded(s) && worstStatus(s) !== "warn"
                    ? `Degraded: ${s.degraded_by[0]} down`
                    : LABEL[t]}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * A full-screen, read-only board with big tiles, for family or a wall tablet. Signed-in users
 * see it at /board; a tablet without an account can be paired as a wall display (/display).
 * Problems come first, and the screen is kept awake where the browser allows it.
 */
export default function StatusBoard() {
  const { data } = useServices();
  const { prefs } = useAuth();
  const { appearance, look } = useTheme();
  usePageTitle("Status board");
  const hidden = new Set(prefs.hidden_services ?? []);
  return (
    <BoardView
      services={(data?.services ?? []).filter((s) => !hidden.has(s.id))}
      loading={!data}
      title={appearance.title}
      timeFormat={look.time_format}
      exit={
        <Link to="/services" className="board-exit" title="Leave the status board">
          <X />
        </Link>
      }
    />
  );
}
