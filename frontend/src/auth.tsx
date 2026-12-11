import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type AuthStatus, type Preferences, type User } from "./lib/api";

interface AuthCtx {
  status: AuthStatus | null;
  user: User | null;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  /** The signed-in user's preferences ({} when signed out). */
  prefs: Preferences;
  /** Merges `patch` into the user's preferences: applied locally at once, then saved. */
  savePrefs: (patch: Preferences) => Promise<void>;
  /** True after a signed-in session expired; the sign-in screen says so, and signing in
   *  again lands on the same page (the address never changes while signed out). */
  expired: boolean;
}

const Ctx = createContext<AuthCtx>(null as unknown as AuthCtx);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [expired, setExpired] = useState(false);

  const refresh = useCallback(async () => {
    setStatus(await api.get<AuthStatus>("/auth/status"));
  }, []);

  const logout = useCallback(async () => {
    await api.post("/auth/logout");
    setExpired(false);
    await refresh();
  }, [refresh]);

  const savePrefs = useCallback(async (patch: Preferences) => {
    setStatus((s) => (s?.user ? { ...s, user: { ...s.user, preferences: { ...s.user.preferences, ...patch } } } : s));
    const saved = await api.put<Preferences>("/me/preferences", patch);
    setStatus((s) => (s?.user ? { ...s, user: { ...s.user, preferences: saved } } : s));
  }, []);

  useEffect(() => {
    refresh().catch(() => setTimeout(() => refresh().catch(() => {}), 3000));
    const onUnauthorized = () => {
      setStatus((s) => {
        if (s?.stage === "full") setExpired(true);
        return s;
      });
      refresh().catch(() => {});
    };
    window.addEventListener("hub:unauthorized", onUnauthorized);
    return () => window.removeEventListener("hub:unauthorized", onUnauthorized);
  }, [refresh]);

  const user = status?.stage === "full" ? status.user : null;
  useEffect(() => {
    if (user) setExpired(false);
  }, [user]);
  const prefs = user?.preferences ?? {};
  return <Ctx.Provider value={{ status, user, refresh, logout, prefs, savePrefs, expired }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
