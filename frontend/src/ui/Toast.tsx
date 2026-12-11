import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { errMsg } from "../lib/hooks";

type Kind = "info" | "success" | "error";
interface Item {
  id: number;
  kind: Kind;
  text: string;
}

export interface Toaster {
  (text: string, kind?: Kind): void;
  success: (text: string) => void;
  /** Shows an error; pass a caught exception or a message. */
  error: (e: unknown) => void;
}

const Ctx = createContext<Toaster | null>(null);

/** Short messages at the bottom of the screen, instead of `alert()` or failing silently. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Item[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((cur) => cur.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (text: string, kind: Kind = "info") => {
      const id = next.current++;
      setItems((cur) => [...cur.slice(-3), { id, kind, text }]);
      setTimeout(() => dismiss(id), kind === "error" ? 7000 : 3500);
    },
    [dismiss],
  );
  const toaster = useMemo(() => {
    const t = ((text: string, kind?: Kind) => show(text, kind)) as Toaster;
    t.success = (text) => show(text, "success");
    t.error = (e) => show(typeof e === "string" ? e : errMsg(e), "error");
    return t;
  }, [show]);

  return (
    <Ctx.Provider value={toaster}>
      {children}
      <div className="toasts" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast glass ${t.kind}`} role={t.kind === "error" ? "alert" : "status"}>
            {t.kind === "error" ? <AlertCircle /> : t.kind === "success" ? <CheckCircle2 /> : <Info />}
            <span className="grow">{t.text}</span>
            <button className="ghost icon sm" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              <X />
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

const fallback: Toaster = Object.assign((text: string) => console.info(text), {
  success: (text: string) => console.info(text),
  error: (e: unknown) => console.error(e),
});

export const useToast = (): Toaster => useContext(Ctx) ?? fallback;
