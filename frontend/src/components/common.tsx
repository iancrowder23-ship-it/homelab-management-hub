import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { X } from "lucide-react";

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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Portal to <body>: a glass ancestor's backdrop-filter would otherwise confine position:fixed.
  return createPortal(
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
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

export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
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
