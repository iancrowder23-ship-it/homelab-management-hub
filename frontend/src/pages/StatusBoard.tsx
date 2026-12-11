import { useEffect, useState } from "react";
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

/**
 * A full-screen, read-only board with big tiles, for family or a wall tablet. Signed-in users
 * only (there's no public access); a viewer account works well for a tablet. Problems come
 * first, and the screen is kept awake where the browser allows it.
 */
export default function StatusBoard() {
  const { data } = useServices();
  const { prefs } = useAuth();
  const { appearance, look } = useTheme();
  const [now, setNow] = useState(new Date());
  usePageTitle("Status board");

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

  const hidden = new Set(prefs.hidden_services ?? []);
  const services = (data?.services ?? []).filter((s) => s.show_on_dashboard && !hidden.has(s.id) && s.monitors.length > 0);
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
          <div className="board-title">{appearance.title}</div>
          <div className="board-time">
            {now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: hour12(look.time_format) })}
          </div>
        </div>
        <div className={`board-summary ${counts.down ? "down" : counts.warn ? "warn" : "up"}`}>
          {!data
            ? "Loading"
            : services.length === 0
              ? "No monitored services"
              : allGood
                ? "Everything is up"
                : [counts.down && `${counts.down} down`, counts.warn && `${counts.warn} with problems`].filter(Boolean).join(" · ")}
        </div>
        <Link to="/services" className="board-exit" title="Leave the status board">
          <X />
        </Link>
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
