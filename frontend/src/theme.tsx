import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type Appearance, type BackgroundPref } from "./lib/api";
import { DEFAULT_STYLE, PRESETS } from "./lib/background";
import { useAuth } from "./auth";
import { setHubTitle } from "./lib/title";

export const WALLPAPERS = PRESETS;

const DEFAULTS: Appearance = {
  title: "Homelab Hub",
  theme: "auto",
  accent: "#0a84ff",
  wallpaper: "aurora",
  wallpaper_dark: "",
  background: DEFAULT_STYLE,
  glass_blur: 24,
  glass_opacity: 0.55,
  card_style: "comfortable",
  show_descriptions: true,
};

interface ThemeCtx {
  appearance: Appearance;
  reload: () => Promise<void>;
  /** Apply values immediately (live preview) without saving. */
  preview: (a: Partial<Appearance>) => void;
  /** True while the dark theme is showing. */
  dark: boolean;
  /** The user's own background while they edit it (live preview), or null. */
  personalPreview: BackgroundPref | null;
  setPersonalPreview: (p: BackgroundPref | null) => void;
}

const Ctx = createContext<ThemeCtx>({
  appearance: DEFAULTS,
  reload: async () => {},
  preview: () => {},
  dark: true,
  personalPreview: null,
  setPersonalPreview: () => {},
});

function prefersDark() {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
}

export function ThemeProvider({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const [appearance, setAppearance] = useState<Appearance>(DEFAULTS);
  const [systemDark, setSystemDark] = useState(prefersDark());
  const [personalPreview, setPersonalPreview] = useState<BackgroundPref | null>(null);
  const dark = appearance.theme === "dark" || (appearance.theme === "auto" && systemDark);

  const reload = useCallback(async () => {
    const s = await api.get<{ appearance: Appearance }>("/settings");
    setAppearance({ ...DEFAULTS, ...s.appearance, background: { ...DEFAULT_STYLE, ...(s.appearance.background ?? {}) } });
  }, []);

  useEffect(() => {
    if (enabled) reload().catch(() => {});
  }, [enabled, reload]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const fn = () => setSystemDark(mq.matches);
    mq?.addEventListener("change", fn);
    return () => mq?.removeEventListener("change", fn);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = dark ? "dark" : "light";
    root.style.setProperty("--accent", appearance.accent);
    root.style.setProperty("--glass-blur", `${appearance.glass_blur}px`);
    root.style.setProperty("--glass-opacity", String(appearance.glass_opacity));
    setHubTitle(appearance.title);
  }, [appearance, dark]);

  // Per-user: glass or solid panels ("auto" follows prefers-reduced-transparency in CSS).
  const { prefs } = useAuth();
  useEffect(() => {
    document.documentElement.dataset.surfaces = prefs.surfaces ?? "auto";
  }, [prefs.surfaces]);

  const preview = useCallback((a: Partial<Appearance>) => setAppearance((cur) => ({ ...cur, ...a })), []);

  return <Ctx.Provider value={{ appearance, reload, preview, dark, personalPreview, setPersonalPreview }}>{children}</Ctx.Provider>;
}

export const useTheme = () => useContext(Ctx);
