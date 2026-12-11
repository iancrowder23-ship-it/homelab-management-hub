import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { errMsg } from "../lib/hooks";
import { IconButton } from "./Tooltip";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A modal dialog: glass panel over a dimmed page. Escape or a click outside closes it (only the
 * topmost one, since a confirm can open over an editor), Tab stays inside it, and focus goes
 * back to whatever opened it.
 */
export function Dialog({
  title,
  onClose,
  children,
  wide,
  className = "",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const box = ref.current?.querySelector<HTMLElement>(".modal");
    // Focus the first field (or autoFocus target), else the dialog itself.
    if (box && !box.contains(document.activeElement)) {
      const first = box.querySelector<HTMLElement>("[autofocus], input:not([type=hidden]), textarea, select") ?? box;
      first.focus({ preventScroll: true });
    }
    const isTop = () => {
      const overlays = document.querySelectorAll(".overlay");
      return overlays[overlays.length - 1] === ref.current;
    };
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeRef.current();
      } else if (e.key === "Tab" && box) {
        const items = Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  // Portal to <body>: a glass ancestor's backdrop-filter would otherwise confine position:fixed.
  return createPortal(
    <div className="overlay" ref={ref} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={`modal glass ${wide ? "wide" : ""} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <IconButton label="Close" onClick={onClose} icon={<X />} />
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** Asks before something that can't be undone. Shows the error and stays open if `onConfirm` throws. */
export function ConfirmDialog({
  title,
  children,
  confirmLabel = "Delete",
  danger = true,
  onConfirm,
  onClose,
}: {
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
    <Dialog title={title} onClose={onClose}>
      <div className="stack">
        <div className="subtle">{children}</div>
        {error && (
          <div className="error-text" role="alert">
            {error}
          </div>
        )}
        <div className="row end">
          <button onClick={onClose}>Cancel</button>
          <button className={danger ? "danger" : "primary"} disabled={busy} onClick={go} autoFocus>
            {confirmLabel}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
}

type Ask = (o: ConfirmOptions) => Promise<boolean>;
const ConfirmCtx = createContext<Ask>(async () => false);

/** Provides useConfirm(): an in-app, promise-based replacement for `window.confirm()`. */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<(ConfirmOptions & { resolve: (ok: boolean) => void }) | null>(null);
  const confirm = useCallback<Ask>((o) => new Promise((resolve) => setAsk({ ...o, resolve })), []);
  const finish = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      {ask && (
        <ConfirmDialog
          title={ask.title}
          confirmLabel={ask.confirmLabel}
          danger={ask.danger ?? true}
          onConfirm={() => finish(true)}
          onClose={() => finish(false)}
        >
          {ask.message}
        </ConfirmDialog>
      )}
    </ConfirmCtx.Provider>
  );
}

/** `if (!(await confirm({ title: "Delete Sonarr?" }))) return;` */
export const useConfirm = () => useContext(ConfirmCtx);
