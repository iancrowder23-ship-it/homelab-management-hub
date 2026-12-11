import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Shown faintly on the right, e.g. a shortcut. */
  hint?: ReactNode;
}

/** A button that opens a list of actions. Arrow keys move, Enter picks, Escape closes. */
export function Menu({
  label,
  icon,
  items,
  className = "",
  children,
}: {
  label: string;
  icon?: ReactNode;
  items: (MenuItem | false | null | undefined)[];
  className?: string;
  /** Button text; without it the button shows only the icon and `label` is its accessible name. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left?: number; right?: number }>({ top: 0 });
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const shown = items.filter((i): i is MenuItem => !!i);

  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const right = window.innerWidth - r.right;
    setPos(r.left > window.innerWidth / 2 ? { top: r.bottom + 6, right } : { top: r.bottom + 6, left: r.left });
  };

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>("[role=menuitem]:not([disabled])")?.focus();
    const away = (e: PointerEvent) => {
      if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", away);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  const onKey = (e: React.KeyboardEvent) => {
    const els = Array.from(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])") ?? []);
    const i = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      els[(i + (e.key === "ArrowDown" ? 1 : -1) + els.length) % els.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      els[e.key === "Home" ? 0 : els.length - 1]?.focus();
    }
  };

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`${children ? "" : "icon"} ${className}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={children ? undefined : label}
        data-tip={children ? undefined : label}
        onClick={() => {
          place();
          setOpen((o) => !o);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            place();
            setOpen(true);
          }
        }}
      >
        {icon}
        {children}
      </button>
      {open &&
        createPortal(
          <div ref={list} id={id} className="menu glass" role="menu" aria-label={label} style={pos} onKeyDown={onKey}>
            {shown.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={item.danger ? "danger" : ""}
                onClick={() => {
                  setOpen(false);
                  btn.current?.focus();
                  item.onSelect();
                }}
              >
                {item.icon}
                <span className="grow">{item.label}</span>
                {item.hint && <span className="faint">{item.hint}</span>}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
