import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";

interface CloudflareCtx {
  connected: boolean;
  reload: () => Promise<void>;
}

const Ctx = createContext<CloudflareCtx>({ connected: false, reload: async () => {} });

/** Whether Cloudflare is connected: the sidebar shows the Cloudflare page only then.
 *  Settings → Integrations reloads it after saving or disconnecting. */
export function CloudflareProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const reload = useCallback(async () => {
    setConnected((await api.get<{ connected: boolean }>("/cloudflare/status")).connected);
  }, []);
  useEffect(() => {
    reload().catch(() => {});
  }, [reload]);
  return <Ctx.Provider value={{ connected, reload }}>{children}</Ctx.Provider>;
}

export const useCloudflare = () => useContext(Ctx);
