// Shared data-loading hooks, so pages don't each repeat the same useState + useEffect.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type DependencyList } from "react";
import { api } from "./api";

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  /** True until the first answer (or error) arrives, and again after the path changes. */
  loading: boolean;
  reload: () => Promise<void>;
  setData: (d: T | null | ((cur: T | null) => T | null)) => void;
}

/**
 * GETs `path` (relative to /api) and keeps the result. `null` skips the request. With `poll`
 * it refreshes every `poll` ms while the tab is visible; a failed refresh keeps the last data
 * and sets `error`.
 */
export function useApi<T>(path: string | null, opts: { poll?: number } = {}): ApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(path !== null);
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (path === null) return;
    try {
      const d = await api.get<T>(path);
      if (current.current !== path) return;
      setData(d);
      setError(null);
    } catch (e) {
      if (current.current === path) setError(errMsg(e));
    } finally {
      if (current.current === path) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setLoading(path !== null);
    setData(null);
    setError(null);
  }, [path]);

  usePoll(reload, opts.poll ?? 0, [reload]);
  return { data, error, loading: loading && data === null && error === null, reload, setData };
}

/**
 * Runs `fn` now and then every `ms` while mounted and the tab is visible (`ms` 0 runs it once).
 * Returns the error of the last run, if it threw, and `retry` to run it again at once.
 */
export function usePoll(fn: () => unknown, ms: number, deps: DependencyList = []): { error: string | null; retry: () => void } {
  const [error, setError] = useState<string | null>(null);
  const ref = useRef(fn);
  ref.current = fn;
  const run = useCallback(() => {
    Promise.resolve()
      .then(() => ref.current())
      .then(
        () => setError(null),
        (e) => setError(errMsg(e)),
      );
  }, []);
  useEffect(() => {
    run();
    if (!ms) return;
    const id = setInterval(() => document.visibilityState === "visible" && run(), ms);
    const onVisible = () => document.visibilityState === "visible" && run();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, run, ...deps]);
  return { error, retry: run };
}

// --- a shared clock, so every "5m ago" label moves on without each one running a timer ---

const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | null = null;

function subscribeClock(cb: () => void) {
  clockListeners.add(cb);
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      clockListeners.forEach((l) => l());
    }, 15000);
  }
  return () => {
    clockListeners.delete(cb);
    if (!clockListeners.size && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

/** The current time, updated every 15 seconds. */
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, () => clockNow);
}
