// The hub's "look": theme, accent, palette, font, text size, density, corners, card layout and
// clock format. The hub's appearance holds the defaults; each user can override any of them
// (users.preferences.look, null = use the hub's choice).
import type { Appearance, LookPref } from "./api";

export type FontId = "inter" | "system" | "geist" | "plex" | "atkinson";
export type PaletteId = "default" | "nord" | "catppuccin" | "solarized" | "contrast";
export type TextSize = "s" | "m" | "l" | "xl";
export type Density = "compact" | "comfortable" | "spacious";
export type Corners = "rounded" | "soft" | "sharp";
export type CardLayout = "card" | "tile";
export type TimeFormat = "auto" | "12" | "24";

export interface Look {
  theme: "auto" | "light" | "dark";
  accent: string;
  /** "" = the same accent in both themes. */
  accent_dark: string;
  palette: PaletteId;
  font: FontId;
  text_size: TextSize;
  card_style: Density;
  corners: Corners;
  card_layout: CardLayout;
  time_format: TimeFormat;
}

export const LOOK_KEYS: (keyof Look)[] = [
  "theme",
  "accent",
  "accent_dark",
  "palette",
  "font",
  "text_size",
  "card_style",
  "corners",
  "card_layout",
  "time_format",
];

export const FONTS: { id: FontId; label: string; note: string; family: string }[] = [
  { id: "inter", label: "Inter", note: "Clean and neutral; the default", family: '"Inter Variable"' },
  { id: "geist", label: "Geist", note: "Modern and geometric", family: '"Geist Variable"' },
  { id: "plex", label: "IBM Plex Sans", note: "Technical, a little warmer", family: '"IBM Plex Sans Variable"' },
  { id: "atkinson", label: "Atkinson Hyperlegible", note: "Designed for readability", family: '"Atkinson Hyperlegible Next Variable"' },
  { id: "system", label: "System", note: "Your device's own font", family: "system-ui" },
];

export const TEXT_SIZES: { id: TextSize; label: string; scale: number }[] = [
  { id: "s", label: "Small", scale: 0.93 },
  { id: "m", label: "Default", scale: 1 },
  { id: "l", label: "Large", scale: 1.1 },
  { id: "xl", label: "Extra large", scale: 1.22 },
];

export const DENSITIES: { id: Density; label: string }[] = [
  { id: "compact", label: "Compact" },
  { id: "comfortable", label: "Comfortable" },
  { id: "spacious", label: "Spacious" },
];

export const CORNERS: { id: Corners; label: string; scale: number }[] = [
  { id: "rounded", label: "Rounded", scale: 1 },
  { id: "soft", label: "Soft", scale: 0.6 },
  { id: "sharp", label: "Sharp", scale: 0.3 },
];

export const LAYOUTS: { id: CardLayout; label: string }[] = [
  { id: "card", label: "Cards" },
  { id: "tile", label: "Tiles" },
];

export const TIME_FORMATS: { id: TimeFormat; label: string }[] = [
  { id: "auto", label: "Automatic" },
  { id: "12", label: "12-hour" },
  { id: "24", label: "24-hour" },
];

export const ACCENTS: { color: string; name: string }[] = [
  { color: "#0a84ff", name: "Blue" },
  { color: "#5e5ce6", name: "Indigo" },
  { color: "#bf5af2", name: "Purple" },
  { color: "#ff375f", name: "Pink" },
  { color: "#ff9f0a", name: "Orange" },
  { color: "#30d158", name: "Green" },
  { color: "#64d2ff", name: "Teal" },
];

/** One-click looks: a palette plus the accent that suits it. */
export const PRESETS: { id: PaletteId; label: string; accent: string; accent_dark: string; swatch: [string, string] }[] = [
  { id: "default", label: "Hub", accent: "#0a84ff", accent_dark: "", swatch: ["#111216", "#0a84ff"] },
  { id: "nord", label: "Nord", accent: "#5e81ac", accent_dark: "#88c0d0", swatch: ["#2e3440", "#88c0d0"] },
  { id: "catppuccin", label: "Catppuccin", accent: "#8839ef", accent_dark: "#cba6f7", swatch: ["#1e1e2e", "#cba6f7"] },
  { id: "solarized", label: "Solarized", accent: "#268bd2", accent_dark: "", swatch: ["#002b36", "#268bd2"] },
  { id: "contrast", label: "High contrast", accent: "#0050d0", accent_dark: "#4da3ff", swatch: ["#000000", "#ffffff"] },
];

/** The hub's look with the user's own choices on top. */
export function effectiveLook(appearance: Appearance, mine: LookPref | null | undefined): Look {
  const out = {} as Record<keyof Look, unknown>;
  for (const k of LOOK_KEYS) {
    const own = mine?.[k];
    out[k] = own != null ? own : appearance[k];
  }
  return out as unknown as Look;
}

/** Honour the 12/24-hour setting; "auto" follows the browser's locale. */
export function hour12(format: TimeFormat): boolean | undefined {
  return format === "auto" ? undefined : format === "12";
}
