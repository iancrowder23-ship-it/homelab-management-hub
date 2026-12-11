import { useEffect, useState } from "react";
import { friendlyMessage } from "../lib/errors";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";

/** "light" or "dark": the theme currently applied to the page (data-theme on <html>). */
export function usePageTheme(): "light" | "dark" {
  const read = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");
  const [theme, setTheme] = useState<"light" | "dark">(read);
  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return theme;
}

const isUrl = (icon: string) => /^(https?:)?\/\//.test(icon) || icon.startsWith("/") || icon.startsWith("data:");

/**
 * Where to load an icon from. A dashboard-icons name ("sonarr", "proxmox.svg", "sh-jellyfin")
 * goes through the hub, which caches the logo and picks the variant that reads on the theme.
 */
export function iconSources(icon: string, theme: "light" | "dark"): string[] {
  if (isUrl(icon)) return [icon];
  const name = encodeURIComponent(icon.trim().toLowerCase());
  return [
    `/api/icons/logo/${name}?theme=${theme}`,
    // The browser can sometimes reach the CDN when the hub can't.
    `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${icon
      .trim()
      .toLowerCase()
      .replace(/\.(svg|png|webp)$/, "")}.svg`,
  ];
}

/** Service icon: an image URL, a dashboard-icons name (e.g. "sonarr"), or a letter fallback. */
export function ServiceIcon({ icon, name, size }: { icon?: string | null; name: string; size?: "lg" }) {
  const theme = usePageTheme();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => setAttempt(0), [icon, theme]);
  const cls = `svc-icon ${size ?? ""}`;
  const sources = icon ? iconSources(icon, theme) : [];
  if (attempt < sources.length) {
    return <img className={cls} src={sources[attempt]} alt="" loading="lazy" onError={() => setAttempt((a) => a + 1)} />;
  }
  return <div className={`${cls} letter`}>{name.slice(0, 1).toUpperCase()}</div>;
}

const STATUS_WORDS: Record<string, string> = {
  up: "Up",
  running: "Running",
  online: "Online",
  down: "Down",
  stopped: "Stopped",
  offline: "Offline",
  warn: "Warning",
  paused: "Paused",
  suspended: "Suspended",
  degraded: "Degraded",
  unknown: "Unknown",
};

/**
 * A status dot. Colour isn't the only signal: down is a square, warnings a triangle and unknown
 * a ring, and the status is its accessible name and tooltip.
 */
export function Dot({ status, title }: { status?: string | null; title?: string }) {
  const label = title ?? (status ? (STATUS_WORDS[status] ?? status) : "No status");
  return <span className={`dot ${status ?? ""}`} role="img" aria-label={label} data-tip={label} />;
}

/** `[[Service]]` and `[[Service/Doc]]` become links to /go/doc (outside code spans and blocks). */
export function wikiLinks(md: string): string {
  return md
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(
            /\[\[([^[\]\n|]+?)(?:\|([^[\]\n]+?))?\]\]/g,
            (_m, target: string, label?: string) => `[${(label ?? target).trim()}](/go/doc?to=${encodeURIComponent(target.trim())})`,
          ),
    )
    .join("");
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // In-app links stay in the app; everything else opens in a new tab.
          a: ({ href, children: text }) =>
            href?.startsWith("/") && !href.startsWith("//") ? (
              <Link to={href}>{text}</Link>
            ) : (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {text}
              </a>
            ),
        }}
      >
        {wikiLinks(children)}
      </ReactMarkdown>
    </div>
  );
}

export function Meter({ value, label }: { value: number; label?: string }) {
  const cls = value > 90 ? "crit" : value > 75 ? "hot" : "";
  return (
    <div className="meter-row" title={`${value.toFixed(1)}%`}>
      <div className={`meter ${cls}`}>
        <span style={{ width: `${value}%` }} />
      </div>
      {label !== undefined && <span>{label}</span>}
    </div>
  );
}

export { errMsg, usePoll } from "../lib/hooks";

export interface Crumb {
  label: string;
  to?: string;
}

/** `Services › Media › Sonarr › Docs`. The last crumb is the current page and isn't a link. */
export function Breadcrumbs({ items }: { items: Crumb[] }) {
  return (
    <nav className="breadcrumbs" aria-label="Breadcrumb">
      {items.map((c, i) => {
        const last = i === items.length - 1;
        return (
          <span key={`${c.label}-${i}`} className="row gap-4">
            {i > 0 && <ChevronRight aria-hidden />}
            {last || !c.to ? (
              <span className="crumb-text" aria-current={last ? "page" : undefined}>
                {c.label}
              </span>
            ) : (
              <Link className="crumb-text" to={c.to}>
                {c.label}
              </Link>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/** A monitor message in plain language, with the raw text one hover away when they differ. */
export function MonitorMessage({ message, target }: { message?: string | null; target?: string | null }) {
  if (!message) return null;
  const friendly = friendlyMessage(message, target);
  if (friendly === message) return <>{message}</>;
  return (
    <span className="raw-hint" data-tip={message}>
      {friendly}
    </span>
  );
}
