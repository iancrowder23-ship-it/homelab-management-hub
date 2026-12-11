import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "react-router-dom";
import { ChevronRight, X } from "lucide-react";

/** Service icon: an image URL, a dashboard-icons name (e.g. "sonarr"), or a letter fallback. */
export function ServiceIcon({ icon, name, size }: { icon?: string | null; name: string; size?: "lg" }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [icon]);
  const cls = `svc-icon ${size ?? ""}`;
  if (icon && !failed) {
    const src = /^(https?:)?\/\//.test(icon) || icon.startsWith("/") || icon.startsWith("data:")
      ? icon
      : `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${icon.replace(/\.(svg|png)$/, "")}.svg`;
    return <img className={cls} src={src} alt="" loading="lazy" onError={() => setFailed(true)} />;
  }
  return <div className={`${cls} letter`}>{name.slice(0, 1).toUpperCase()}</div>;
}

export function Dot({ status, title }: { status?: string | null; title?: string }) {
  return <span className={`dot ${status ?? ""}`} title={title ?? status ?? undefined} />;
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Only the topmost dialog closes on Escape (a confirm can open on top of an editor).
    const onKey = (e: KeyboardEvent) => {
      const overlays = document.querySelectorAll(".overlay");
      if (e.key === "Escape" && overlays[overlays.length - 1] === ref.current) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Portal to <body>: a glass ancestor's backdrop-filter would otherwise confine position:fixed.
  return createPortal(
    <div className="overlay" ref={ref} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal glass ${wide ? "wide" : ""}`} role="dialog" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="ghost icon" onClick={onClose} aria-label="Close"><X /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** `[[Service]]` and `[[Service/Doc]]` become links to /go/doc (outside code spans and blocks). */
export function wikiLinks(md: string): string {
  return md.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, i) => i % 2 ? part : part.replace(
    /\[\[([^\[\]\n|]+?)(?:\|([^\[\]\n]+?))?\]\]/g,
    (_m, target: string, label?: string) => `[${(label ?? target).trim()}](/go/doc?to=${encodeURIComponent(target.trim())})`,
  )).join("");
}

export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        // In-app links stay in the app; everything else opens in a new tab.
        a: ({ href, children: text }) => href?.startsWith("/") && !href.startsWith("//")
          ? <Link to={href}>{text}</Link>
          : <a href={href} target="_blank" rel="noopener noreferrer">{text}</a>,
      }}>{wikiLinks(children)}</ReactMarkdown>
    </div>
  );
}

export function Meter({ value, label }: { value: number; label?: string }) {
  const cls = value > 90 ? "crit" : value > 75 ? "hot" : "";
  return (
    <div className="meter-row" title={`${value.toFixed(1)}%`}>
      <div className={`meter ${cls}`}><span style={{ width: `${value}%` }} /></div>
      {label !== undefined && <span>{label}</span>}
    </div>
  );
}

export function Empty({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return <div className="empty">{icon}<div>{children}</div></div>;
}

/** Runs `fn` now and every `ms` while mounted (and the tab is visible). */
export function usePoll(fn: () => void, ms: number, deps: unknown[] = []) {
  useEffect(() => {
    fn();
    const id = setInterval(() => document.visibilityState === "visible" && fn(), ms);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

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
          <span key={`${c.label}-${i}`} className="row" style={{ gap: 4 }}>
            {i > 0 && <ChevronRight aria-hidden />}
            {last || !c.to ? <span aria-current={last ? "page" : undefined}>{c.label}</span> : <Link to={c.to}>{c.label}</Link>}
          </span>
        );
      })}
    </nav>
  );
}

/** In-app replacement for `confirm()`. */
export function ConfirmDialog({ title, children, confirmLabel = "Delete", danger = true, onConfirm, onClose }: {
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <div className="stack">
        <div className="subtle">{children}</div>
        {error && <div className="error-text">{error}</div>}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className={danger ? "danger" : "primary"} disabled={busy} onClick={go} autoFocus>{confirmLabel}</button>
        </div>
      </div>
    </Modal>
  );
}
