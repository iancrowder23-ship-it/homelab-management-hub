import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type GrafanaEmbed, type Service } from "./api";

interface GrafanaCtx {
  embed: GrafanaEmbed;
  reload: () => Promise<void>;
}

const Ctx = createContext<GrafanaCtx>({ embed: { connected: false }, reload: async () => {} });

/** Whether Grafana is connected and where panels load from. Read by the sidebar (Metrics link),
 *  the Metrics tab and page, and Grafana panel widgets. Settings → Integrations reloads it. */
export function GrafanaProvider({ children }: { children: ReactNode }) {
  const [embed, setEmbed] = useState<GrafanaEmbed>({ connected: false });
  const reload = useCallback(async () => {
    setEmbed(await api.get<GrafanaEmbed>("/integrations/grafana/embed"));
  }, []);
  useEffect(() => {
    reload().catch(() => {});
  }, [reload]);
  return <Ctx.Provider value={{ embed, reload }}>{children}</Ctx.Provider>;
}

export const useGrafana = () => useContext(Ctx);

export const RANGES = ["1h", "6h", "24h", "7d"] as const;
export type Range = (typeof RANGES)[number];

/** Values a dashboard variable may use, the same names the backend fills in PromQL. */
export function serviceValues(s?: Pick<Service, "ip" | "host" | "slug" | "name" | "proxmox"> | null): Record<string, string> {
  if (!s) return {};
  const v: Record<string, string | number | null | undefined> = {
    ip: s.ip,
    host: s.host || s.ip,
    slug: s.slug,
    name: s.name,
    vmid: s.proxmox?.vmid,
    node: s.proxmox?.node,
  };
  return Object.fromEntries(
    Object.entries(v)
      .filter(([, x]) => x != null && x !== "")
      .map(([k, x]) => [k, String(x)]),
  );
}

/** Fill `{{ip}}`-style placeholders; unknown ones are left as they are. */
export const fillTemplate = (t: string, values: Record<string, string>) =>
  t.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => values[k] ?? m);

const currentTheme = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

interface EmbedOpts {
  uid: string;
  /** One panel (d-solo); without it, the whole dashboard in kiosk mode. */
  panelId?: number | null;
  range?: string;
  vars?: Record<string, string>;
  values?: Record<string, string>;
  /** Open in Grafana itself instead of an embed. */
  full?: boolean;
}

export function grafanaUrl(base: string, o: EmbedOpts): string {
  const q = new URLSearchParams({ orgId: "1", from: `now-${o.range || "6h"}`, to: "now", theme: currentTheme() });
  for (const [k, v] of Object.entries(o.vars ?? {})) if (k && v) q.append(`var-${k}`, fillTemplate(v, o.values ?? {}));
  if (o.panelId != null && !o.full) {
    q.set("panelId", String(o.panelId));
    return `${base}/d-solo/${encodeURIComponent(o.uid)}/?${q}`;
  }
  if (o.panelId != null) q.set("viewPanel", String(o.panelId));
  if (!o.full) q.set("kiosk", "");
  return `${base}/d/${encodeURIComponent(o.uid)}/?${q}`.replace(/kiosk=$/, "kiosk");
}

/** Re-render embeds when the hub switches between light and dark. */
export function useThemeKey(): string {
  const [theme, setTheme] = useState(currentTheme());
  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(currentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return theme;
}
