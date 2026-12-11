import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { NavLink } from "react-router-dom";

export interface TabItem<T extends string = string> {
  id: T;
  label: ReactNode;
  icon?: ReactNode;
  /** A route: the tab is a link, and it's selected while that route is open. */
  to?: string;
}

/**
 * A row of tabs (a segmented control). Arrow keys, Home and End move between tabs. Give `to`
 * on each item for tabs that are routes; otherwise pass `value` and `onChange`.
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  label,
  className = "",
}: {
  items: TabItem<T>[];
  value?: T;
  onChange?: (id: T) => void;
  label: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement & HTMLElement>(null);
  const onKey = (e: KeyboardEvent) => {
    const tabs = Array.from(ref.current?.querySelectorAll<HTMLElement>("[data-tab]") ?? []);
    const i = tabs.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    const to =
      e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const t = tabs[(to + tabs.length) % tabs.length];
    t.focus();
    t.click();
  };
  const routed = items.some((t) => t.to);
  // Route tabs are links (aria-current marks the open one); the others are a real tablist.
  return (
    <div className={`tabs ${className}`}>
      {routed ? (
        <nav className="segmented" aria-label={label} ref={ref} onKeyDown={onKey}>
          {items.map((t) => (
            <NavLink key={t.id} to={t.to ?? "."} end data-tab className={({ isActive }) => (isActive ? "on" : "")}>
              {t.icon}
              {t.label}
            </NavLink>
          ))}
        </nav>
      ) : (
        <div className="segmented" role="tablist" aria-label={label} ref={ref} onKeyDown={onKey}>
          {items.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              data-tab
              aria-selected={value === t.id}
              tabIndex={value === t.id ? 0 : -1}
              className={value === t.id ? "on" : ""}
              onClick={() => onChange?.(t.id)}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
