import { useState } from "react";
import { api, isAdmin, type Appearance } from "../../lib/api";
import { useAuth } from "../../auth";
import { WALLPAPERS, useTheme } from "../../theme";

export default function AppearanceSettings() {
  const { user } = useAuth();
  const { appearance, preview, reload } = useTheme();
  const [saved, setSaved] = useState(false);
  const admin = isAdmin(user);
  const set = <K extends keyof Appearance>(k: K, v: Appearance[K]) => preview({ [k]: v } as Partial<Appearance>);

  const save = async () => {
    await api.put("/settings/appearance", appearance);
    await reload();
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  const presetWallpaper = WALLPAPERS.includes(appearance.wallpaper);

  return (
    <div className="glass panel">
      <div className="panel-head"><h3>Appearance</h3><span className="faint" style={{ fontSize: 12 }}>Applies to everyone{admin ? "" : " · admins only"}</span></div>
      <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <label className="field">Title<input value={appearance.title} onChange={(e) => set("title", e.target.value)} /></label>
          <label className="field">
            Theme
            <div className="segmented">
              {(["auto", "light", "dark"] as const).map((t) => (
                <button type="button" key={t} className={appearance.theme === t ? "on" : ""} onClick={() => set("theme", t)}>{t[0].toUpperCase() + t.slice(1)}</button>
              ))}
            </div>
          </label>
          <label className="field">
            Accent
            <div className="row">
              <input type="color" value={appearance.accent} onChange={(e) => set("accent", e.target.value)} />
              {["#0a84ff", "#5e5ce6", "#bf5af2", "#ff375f", "#ff9f0a", "#30d158", "#64d2ff"].map((c) => (
                <button type="button" key={c} onClick={() => set("accent", c)} style={{ width: 22, height: 22, padding: 0, borderRadius: 99, background: c }} aria-label={c} />
              ))}
            </div>
          </label>
          <label className="field">
            Wallpaper
            <select value={presetWallpaper ? appearance.wallpaper : "custom"} onChange={(e) => set("wallpaper", e.target.value === "custom" ? "" : e.target.value)}>
              {WALLPAPERS.map((w) => <option key={w} value={w}>{w[0].toUpperCase() + w.slice(1)}</option>)}
              <option value="custom">Image URL…</option>
            </select>
            {!presetWallpaper && <input value={appearance.wallpaper} placeholder="https://…/wallpaper.jpg" onChange={(e) => set("wallpaper", e.target.value)} />}
          </label>
          <label className="field">
            Glass blur · {appearance.glass_blur}px
            <input type="range" min={0} max={60} value={appearance.glass_blur} onChange={(e) => set("glass_blur", Number(e.target.value))} />
          </label>
          <label className="field">
            Glass opacity · {Math.round(appearance.glass_opacity * 100)}%
            <input type="range" min={0.1} max={0.95} step={0.05} value={appearance.glass_opacity} onChange={(e) => set("glass_opacity", Number(e.target.value))} />
          </label>
          <label className="field">
            Card density
            <div className="segmented">
              {(["comfortable", "compact"] as const).map((t) => (
                <button type="button" key={t} className={appearance.card_style === t ? "on" : ""} onClick={() => set("card_style", t)}>{t[0].toUpperCase() + t.slice(1)}</button>
              ))}
            </div>
          </label>
          <label className="check" style={{ alignSelf: "end" }}>
            <input type="checkbox" checked={appearance.show_descriptions} onChange={(e) => set("show_descriptions", e.target.checked)} /> Show descriptions on cards
          </label>
        </div>
        {admin && (
          <div className="row end" style={{ marginTop: 16 }}>
            {saved && <span className="subtle">Saved</span>}
            <button onClick={reload}>Revert</button>
            <button className="primary" onClick={save}>Save</button>
          </div>
        )}
      </fieldset>
    </div>
  );
}

