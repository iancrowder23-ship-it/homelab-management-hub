import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";

/** Service icon: an image URL, a dashboard-icons name (e.g. "sonarr"), or a letter fallback. */
export function ServiceIcon({ icon, name, size }: { icon?: string | null; name: string; size?: "lg" }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [icon]);
  const cls = `svc-icon ${size ?? ""}`;
  if (icon && !failed) {
    const src =
      /^(https?:)?\/\//.test(icon) || icon.startsWith("/") || icon.startsWith("data:")
        ? icon
        : `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${icon.replace(/\.(svg|png)$/, "")}.svg`;
    return <img className={cls} src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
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
