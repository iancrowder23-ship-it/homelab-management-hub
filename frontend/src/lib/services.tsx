import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { api, type Dashboard, type Service } from "./api";
import { usePoll } from "./hooks";

interface ServicesCtx {
  /** The last `GET /dashboard` result, or null until the first load. */
  data: Dashboard | null;
  reload: () => Promise<void>;
  /** Why the last refresh failed, if it did (the last good data is kept). */
  error: string | null;
  bySlug: (slug: string | undefined) => Service | undefined;
}

const Ctx = createContext<ServicesCtx>(null as unknown as ServicesCtx);

/**
 * One shared, lightly polled copy of the services and groups. The Services page, the sidebar's
 * pinned list, breadcrumbs and search all read it, so status dots agree everywhere and the
 * dashboard is fetched once per refresh instead of once per component.
 */
export function ServicesProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Dashboard | null>(null);

  const reload = useCallback(async () => {
    setData(await api.get<Dashboard>("/dashboard"));
  }, []);

  const { error } = usePoll(reload, 30000, [reload]);

  const bySlug = useCallback((slug: string | undefined) => data?.services.find((s) => s.slug === slug), [data]);

  return <Ctx.Provider value={{ data, reload, error, bySlug }}>{children}</Ctx.Provider>;
}

export const useServices = () => useContext(Ctx);

const ORDER = ["down", "warn", "unknown", "up"];

/** Worst monitor status of a service (down > warn > unknown > up), or null with no monitors. */
export function worstStatus(s: Service): "up" | "down" | "warn" | "unknown" | null {
  if (s.status !== undefined) return s.status; // worked out by the API (enabled monitors only)
  if (!s.monitors.length) return null;
  return [...s.monitors].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))[0].status;
}

/** "up" with a dependency down reads as degraded rather than fine. */
export const isDegraded = (s: Service) => (s.degraded_by?.length ?? 0) > 0 && worstStatus(s) !== "down";

/** Sort rank for "sort by status": problems first, services without monitors last. */
export const statusRank = (s: Service) => {
  const st = worstStatus(s);
  if (isDegraded(s) && st !== "warn") return ORDER.indexOf("warn") + 0.5;
  return st ? ORDER.indexOf(st) : ORDER.length;
};
