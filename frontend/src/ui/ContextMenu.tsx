// The hub's right-click menu. Components add their own actions with useContextMenu(); the
// provider adds what fits wherever you clicked (a link, selected text) and, on empty space,
// the general actions. Shift + right-click, text fields, consoles and the "Hub right-click
// menu" preference being off all leave the browser's own menu alone.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type MouseEvent as RMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";

export interface CtxItem {
  label: string;
  icon?: ReactNode;
  onSelect?: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** A checkmark (for toggles). */
  checked?: boolean;
  /** Shown faintly on the right, e.g. a shortcut. */
  hint?: ReactNode;
  submenu?: (CtxItem | false | null | undefined | "" | 0)[];
}

export interface CtxSection {
  /** Shown above the items, e.g. the service's name. */
  title?: ReactNode;
  items: (CtxItem | false | null | undefined | "" | 0)[];
}

/** "target": about the thing clicked (a card, a row); hides the general actions.
 *  "page": the page's own actions, shown with the general ones on empty space. */
export type CtxKind = "target" | "page";

interface Pending {
  event: Event | null;
  target: CtxSection[];
  page: CtxSection[];
}

/** Builds the sections the provider adds itself, given what was clicked. */
export type CtxBuilder = (info: { target: Element; selection: string; link: HTMLAnchorElement | null; hasTarget: boolean }) => CtxSection[];

interface Ctx {
  add: (e: RMouseEvent | MouseEvent, kind: CtxKind, sections: CtxSection[]) => void;
  page: React.MutableRefObject<CtxSection[] | null>;
}

const MenuCtx = createContext<Ctx>({ add: () => {}, page: { current: null } });

/** Native menu wherever typing, consoles or the page asks for it. */
const NATIVE = "input, textarea, select, [contenteditable=''], [contenteditable='true'], .xterm, .novnc, [data-native-menu]";

export function ContextMenuProvider({ enabled, build, children }: { enabled: boolean; build: CtxBuilder; children: ReactNode }) {
  const pending = useRef<Pending>({ event: null, target: [], page: [] });
  const pageMenu = useRef<CtxSection[] | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; sections: CtxSection[] } | null>(null);
  const buildRef = useRef(build);
  buildRef.current = build;

  const add = useCallback((e: RMouseEvent | MouseEvent, kind: CtxKind, sections: CtxSection[]) => {
    const native = "nativeEvent" in e ? e.nativeEvent : e;
    if (pending.current.event !== native) pending.current = { event: native, target: [], page: [] };
    pending.current[kind].push(...sections);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // Runs after React's handlers (which listen on the root), so their sections are in.
    const onMenu = (e: MouseEvent) => {
      const p = pending.current;
      pending.current = { event: null, target: [], page: [] };
      if (e.defaultPrevented || e.shiftKey) return;
      if ((e as PointerEvent).pointerType === "touch") return; // long-press keeps the system menu
      const t = e.target instanceof Element ? e.target : null;
      if (!t || t.closest(NATIVE) || t.closest(".ctx-menu")) return;
      const mine = p.event === e;
      const target = mine ? p.target : [];
      const page = [...(mine ? p.page : []), ...(pageMenu.current ?? [])];
      const selection = (window.getSelection()?.toString() ?? "").trim();
      const link = t.closest<HTMLAnchorElement>("a[href]");
      const extra = buildRef.current({ target: t, selection, link, hasTarget: target.length > 0 });
      const empty = !target.length && !link && !selection;
      // With text selected, Copy comes first; otherwise the clicked thing's own actions do.
      const sections = (selection ? [...extra, ...target] : [...target, ...(empty ? page : []), ...extra]).filter((s) =>
        s.items.some(Boolean),
      );
      if (!sections.length) return;
      e.preventDefault();
      let x = e.clientX,
        y = e.clientY;
      if (x === 0 && y === 0) {
        // The keyboard's menu key or Shift+F10: open at the focused element.
        const r = (document.activeElement ?? t).getBoundingClientRect();
        x = r.left + Math.min(24, r.width / 2);
        y = r.top + Math.min(r.height, 28);
      }
      setMenu({ x, y, sections });
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, [enabled]);

  return (
    <MenuCtx.Provider value={{ add, page: pageMenu }}>
      {children}
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
    </MenuCtx.Provider>
  );
}

/**
 * Returns an onContextMenu handler that adds `sections` to the menu for this click.
 * `kind` "target" (default) is for things (cards, rows); "page" for a page's own actions.
 */
export function useContextMenu() {
  const { add } = useContext(MenuCtx);
  return useCallback(
    (sections: CtxSection | CtxSection[], kind: CtxKind = "target") =>
      (e: RMouseEvent) =>
        add(e, kind, Array.isArray(sections) ? sections : [sections]),
    [add],
  );
}

/** The current page's own actions, offered when you right-click empty space on it. */
export function usePageMenu(sections: CtxSection[] | null) {
  const { page } = useContext(MenuCtx);
  useEffect(() => {
    page.current = sections;
  });
  useEffect(
    () => () => {
      page.current = null;
    },
    [page],
  );
}

const usable = (items: (CtxItem | false | null | undefined | "" | 0)[]) => items.filter((i): i is CtxItem => !!i);

function ContextMenu({ x, y, sections, onClose }: { x: number; y: number; sections: CtxSection[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const back = useRef<Element | null>(document.activeElement);

  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".ctx-menu")) onClose();
    };
    const close = () => onClose();
    // A second right-click elsewhere: this menu closes and the new one opens.
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("popstate", close);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("popstate", close);
    };
  }, [onClose]);

  const done = (item: CtxItem) => {
    onClose();
    if (back.current instanceof HTMLElement) back.current.focus({ preventScroll: true });
    item.onSelect?.();
  };

  return createPortal(
    <MenuList
      listRef={ref}
      x={x}
      y={y}
      sections={sections}
      onPick={done}
      onClose={() => {
        onClose();
        if (back.current instanceof HTMLElement) back.current.focus({ preventScroll: true });
      }}
      root
    />,
    document.body,
  );
}

function MenuList({
  x,
  y,
  sections,
  onPick,
  onClose,
  root,
  listRef,
  flipFrom,
  onEnter,
}: {
  x: number;
  y: number;
  sections: CtxSection[];
  onPick: (item: CtxItem) => void;
  onClose: () => void;
  root?: boolean;
  listRef?: React.RefObject<HTMLDivElement>;
  /** Submenus: the parent item's left edge, to open leftwards when there's no room. */
  flipFrom?: number;
  /** Submenus: the pointer reached it, so the parent keeps it open. */
  onEnter?: () => void;
}) {
  const own = useRef<HTMLDivElement>(null);
  const ref = listRef ?? own;
  // Measured first at the top-left (hidden), so the edge of the screen can't squeeze it.
  const [pos, setPos] = useState({ left: 0, top: 0, ready: false });
  const [sub, setSub] = useState<{ key: string; x: number; y: number; flip: number; items: CtxItem[]; from: HTMLElement } | null>(null);
  const subTimer = useRef(0);

  // Keep the whole menu on screen: flip left/up near the edges.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // offsetWidth/Height: the opening animation scales the menu, which would skew a bounding box.
    const r = { width: el.offsetWidth, height: el.offsetHeight };
    const vw = window.innerWidth,
      vh = window.innerHeight,
      m = 8;
    let left = x,
      top = y;
    if (left + r.width > vw - m) left = flipFrom !== undefined ? flipFrom - r.width + 4 : Math.max(m, x - r.width);
    if (top + r.height > vh - m) top = root ? Math.max(m, y - r.height) : Math.max(m, vh - m - r.height);
    setPos({ left: Math.max(m, left), top: Math.max(m, top), ready: true });
  }, [x, y, ref, root, flipFrom]);

  useEffect(() => {
    if (pos.ready && root) ref.current?.focus();
  }, [pos.ready, root, ref]);

  const openSub = (key: string, el: HTMLElement, items: CtxItem[], focus = false) => {
    const r = el.getBoundingClientRect();
    setSub({ key, x: r.right - 4, y: r.top - 5, flip: r.left, items, from: el });
    if (focus)
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`.ctx-menu[data-sub="${CSS.escape(key)}"] [role=menuitem]:not([disabled])`)?.focus(),
      );
  };

  const onKey = (e: React.KeyboardEvent) => {
    // Each (sub)menu handles its own keys; submenus are portals, so stop them reaching the parent.
    e.stopPropagation();
    const els = Array.from(
      ref.current?.querySelectorAll<HTMLElement>(
        ":scope > [role=menuitem]:not([disabled]), :scope > .ctx-section > [role=menuitem]:not([disabled])",
      ) ?? [],
    );
    const i = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape" || e.key === "Tab" || (!root && e.key === "ArrowLeft")) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const next = i < 0 ? (e.key === "ArrowDown" ? 0 : els.length - 1) : (i + (e.key === "ArrowDown" ? 1 : -1) + els.length) % els.length;
      els[next]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      els[e.key === "Home" ? 0 : els.length - 1]?.focus();
    } else if (e.key.length === 1 && /\S/.test(e.key)) {
      // Type-ahead: jump to the next item starting with that letter.
      const k = e.key.toLowerCase();
      const order = [...els.slice(i + 1), ...els.slice(0, i + 1)];
      order.find((el) => el.textContent?.trim().toLowerCase().startsWith(k))?.focus();
    }
  };

  const list = (
    <div
      ref={ref}
      className="ctx-menu menu glass"
      role="menu"
      tabIndex={-1}
      data-sub={root ? undefined : "sub"}
      style={{ left: pos.left, top: pos.top, visibility: pos.ready ? "visible" : "hidden" }}
      onKeyDown={onKey}
      onPointerEnter={onEnter}
      onContextMenu={(e) => e.preventDefault()}
    >
      {sections.map((s, si) => {
        const items = usable(s.items);
        if (!items.length) return null;
        return (
          <div className="ctx-section" role="group" key={si} aria-label={typeof s.title === "string" ? s.title : undefined}>
            {si > 0 && <div className="ctx-sep" role="separator" />}
            {s.title && <div className="ctx-title truncate">{s.title}</div>}
            {items.map((item) => {
              const key = `${si}:${item.label}`;
              const subItems = item.submenu ? usable(item.submenu) : null;
              return (
                <button
                  key={key}
                  type="button"
                  role="menuitem"
                  aria-haspopup={subItems ? "menu" : undefined}
                  aria-expanded={subItems ? sub?.key === key : undefined}
                  aria-checked={item.checked}
                  disabled={item.disabled || (subItems !== null && !subItems.length)}
                  className={`${item.danger ? "danger" : ""} ${sub?.key === key ? "open" : ""}`}
                  onPointerEnter={(e) => {
                    window.clearTimeout(subTimer.current);
                    const el = e.currentTarget;
                    if (subItems) subTimer.current = window.setTimeout(() => openSub(key, el, subItems), 120);
                    else if (sub) subTimer.current = window.setTimeout(() => setSub(null), 200);
                  }}
                  onKeyDown={(e) => {
                    if (subItems && (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      e.stopPropagation();
                      openSub(key, e.currentTarget, subItems, true);
                    }
                  }}
                  onClick={(e) => {
                    if (subItems) openSub(key, e.currentTarget, subItems, true);
                    else onPick(item);
                  }}
                >
                  <span className="ctx-icon">{item.checked ? <Check /> : item.icon}</span>
                  <span className="grow truncate">{item.label}</span>
                  {item.hint && <span className="faint ctx-hint">{item.hint}</span>}
                  {subItems && <ChevronRight className="ctx-chevron" />}
                </button>
              );
            })}
          </div>
        );
      })}
      {sub &&
        // A portal: glass (backdrop-filter) would otherwise trap a fixed child inside the parent.
        createPortal(
          <MenuList
            key={sub.key}
            x={sub.x}
            y={sub.y}
            flipFrom={sub.flip}
            sections={[{ items: sub.items }]}
            onPick={onPick}
            onEnter={() => window.clearTimeout(subTimer.current)}
            onClose={() => {
              const from = sub.from;
              setSub(null);
              from.focus();
            }}
          />,
          document.body,
        )}
    </div>
  );
  return list;
}
