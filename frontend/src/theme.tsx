import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type Appearance, type BackgroundPref, type LookPref } from "./lib/api";
import { DEFAULT_STYLE, PRESETS } from "./lib/background";
import { useAuth } from "./auth";
import { setHubTitle } from "./lib/title";
import { CORNERS, TEXT_SIZES, effectiveLook, type Look } from "./lib/look";
import { loadFont } from "./lib/fonts";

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
  accent_dark: "",
  palette: "default",
  font: "inter",
  text_size: "m",
  corners: "rounded",
  card_layout: "card",
  time_format: "auto",
  custom_css: "",
};

interface ThemeCtx {
  appearance: Appearance;
  reload: () => Promise<void>;
  /** Apply values immediately (live preview) without saving. */
  preview: (a: Partial<Appearance>) => void;
  /** True while the dark theme is showing. */
  dark: boolean;
  /** The look in effect for this user: the hub's defaults with their own choices on top. */
  look: Look;
  /** The user's own look while they edit it (live preview), or null. */
  lookPreview: LookPref | null;
  setLookPreview: (p: LookPref | null) => void;
  /** The user's own background while they edit it (live preview), or null. */
  personalPreview: BackgroundPref | null;
  setPersonalPreview: (p: BackgroundPref | null) => void;
}

const Ctx = createContext<ThemeCtx>({
  appearance: DEFAULTS,
  reload: async () => {},
  preview: () => {},
  dark: true,
  look: effectiveLook(DEFAULTS, null),
  lookPreview: null,
  setLookPreview: () => {},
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
  const [lookPreview, setLookPreview] = useState<LookPref | null>(null);
  const { prefs } = useAuth();
  const look = effectiveLook(appearance, lookPreview ?? prefs.look);
  const dark = look.theme === "dark" || (look.theme === "auto" && systemDark);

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
    root.style.setProperty("--accent", (dark && look.accent_dark) || look.accent);
    root.style.setProperty("--glass-blur", `${appearance.glass_blur}px`);
    root.style.setProperty("--glass-opacity", String(appearance.glass_opacity));
    setHubTitle(appearance.title);
  }, [appearance, dark, look.accent, look.accent_dark]);

  // The rest of the look: data attributes and scales that styles/themes.css and tokens.css read.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = look.palette;
    root.dataset.font = look.font;
    root.dataset.density = look.card_style;
    root.dataset.layout = look.card_layout;
    root.style.setProperty("--text-scale", String(TEXT_SIZES.find((t) => t.id === look.text_size)?.scale ?? 1));
    root.style.setProperty("--radius-scale", String(CORNERS.find((c) => c.id === look.corners)?.scale ?? 1));
    loadFont(look.font);
  }, [look.palette, look.font, look.card_style, look.card_layout, look.text_size, look.corners]);

  // Admin custom CSS, applied after the built-in styles.
  useEffect(() => {
    let el = document.getElementById("hub-custom-css") as HTMLStyleElement | null;
    if (!appearance.custom_css) {
      el?.remove();
      return;
    }
    if (!el) {
      el = document.createElement("style");
      el.id = "hub-custom-css";
      document.head.appendChild(el);
    }
    el.textContent = appearance.custom_css;
  }, [appearance.custom_css]);

  // Per-user: glass or solid panels ("auto" follows prefers-reduced-transparency in CSS).
  useEffect(() => {
    document.documentElement.dataset.surfaces = prefs.surfaces ?? "auto";
  }, [prefs.surfaces]);

  const preview = useCallback((a: Partial<Appearance>) => setAppearance((cur) => ({ ...cur, ...a })), []);

  return (
    <Ctx.Provider value={{ appearance, reload, preview, dark, look, lookPreview, setLookPreview, personalPreview, setPersonalPreview }}>
      {children}
    </Ctx.Provider>
  );
}

export const useTheme = () => useContext(Ctx);
