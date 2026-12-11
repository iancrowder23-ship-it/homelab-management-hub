import { cloneElement, useEffect, useState, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * One tooltip layer for the whole app. Anything with `data-tip="…"` gets a glass tooltip on
 * hover and keyboard focus; elements with the `truncate` class (and the card and row titles
 * that cut long names short) show their full text, but only when it is actually cut off.
 */
const OVERFLOW = ".truncate, .card-title, .card-desc, .svc-row-desc, .svc-row-name, .bookmark-text > span, .sidebar .name, .crumb-text";

interface Tip {
  text: string;
  x: number;
  y: number;
  below: boolean;
}

function tipFor(el: Element): string | null {
  const tipEl = el.closest<HTMLElement>("[data-tip]");
  if (tipEl?.dataset.tip) return tipEl.dataset.tip;
  const cut = el.closest<HTMLElement>(OVERFLOW);
  if (cut && cut.scrollWidth > cut.clientWidth + 1) return cut.textContent?.trim() || null;
  return null;
}

function anchorFor(el: Element): HTMLElement | null {
  return el.closest<HTMLElement>("[data-tip]") ?? el.closest<HTMLElement>(OVERFLOW);
}

export function TooltipLayer() {
  const [tip, setTip] = useState<Tip | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let anchor: HTMLElement | null = null;
    const hide = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      anchor = null;
      setTip(null);
    };
    const show = (target: EventTarget | null, delay: number) => {
      if (!(target instanceof Element)) return;
      const a = anchorFor(target);
      if (a === anchor) return;
      hide();
      if (!a) return;
      const text = tipFor(target);
      if (!text) return;
      anchor = a;
      timer = setTimeout(() => {
        if (!anchor || !document.contains(anchor)) return;
        const r = anchor.getBoundingClientRect();
        const below = r.top < 44;
        setTip({
          text,
          x: Math.min(Math.max(r.left + r.width / 2, 12), window.innerWidth - 12),
          y: below ? r.bottom + 8 : r.top - 8,
          below,
        });
      }, delay);
    };
    const over = (e: PointerEvent) => e.pointerType !== "touch" && show(e.target, 450);
    const focus = (e: FocusEvent) => (e.target as Element)?.matches?.(":focus-visible") && show(e.target, 150);
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    document.addEventListener("pointerover", over);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", hide);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", hide, true);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("keydown", key);
      window.removeEventListener("scroll", hide, true);
      if (timer) clearTimeout(timer);
    };
  }, []);
  if (!tip) return null;
  return createPortal(
    <div className={`tooltip ${tip.below ? "below" : ""}`} role="tooltip" style={{ left: tip.x, top: tip.y }}>
      {tip.text}
    </div>,
    document.body,
  );
}

/** Adds a tooltip to its single child. */
export function Tooltip({ label, children }: { label: string; children: ReactElement }) {
  return cloneElement(children, { "data-tip": label } as Record<string, unknown>);
}

/** A button with only an icon: always has an accessible name and shows it as a tooltip. */
export function IconButton({
  label,
  icon,
  className = "ghost",
  children,
  ...rest
}: {
  label: string;
  icon: ReactNode;
  children?: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`icon ${className}`} aria-label={label} data-tip={label} {...rest}>
      {icon}
      {children}
    </button>
  );
}
