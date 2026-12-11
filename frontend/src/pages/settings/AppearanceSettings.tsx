import { api, isAdmin, type Appearance } from "../../lib/api";
import { useAuth } from "../../auth";
import { WALLPAPERS, useTheme } from "../../theme";
import { useToast } from "../../ui";

/** Per-user display options, on top of the hub-wide appearance. */
function PersonalDisplay() {
  const { prefs, savePrefs } = useAuth();
  const toast = useToast();
  const surfaces = prefs.surfaces ?? "auto";
  const options = [
    { id: "auto", label: "Automatic" },
    { id: "glass", label: "Glass" },
    { id: "solid", label: "Solid" },
  ] as const;
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Just for you</h3>
        <span className="faint fs-xs">Saved to your account, on every device</span>
      </div>
      <div className="field">
        <span id="surfaces-label">Panels</span>
        <div className="segmented" role="radiogroup" aria-labelledby="surfaces-label">
          {options.map((o) => (
            <button
              type="button"
              key={o.id}
              role="radio"
              aria-checked={surfaces === o.id}
              className={surfaces === o.id ? "on" : ""}
              onClick={() => savePrefs({ surfaces: o.id }).catch(toast.error)}
            >
              {o.label}
            </button>
          ))}
        </div>
        <span className="field-help">
          Solid panels are easier to read and lighter on older devices. Automatic uses solid panels when your system's "reduce transparency"
          setting is on.
        </span>
      </div>
    </div>
  );
}

export default function AppearanceSettings() {
  return (
    <div className="stack">
      <HubAppearance />
      <PersonalDisplay />
    </div>
  );
}

function HubAppearance() {
  const { user } = useAuth();
  const { appearance, preview, reload } = useTheme();
  const toast = useToast();
  const admin = isAdmin(user);
  const set = <K extends keyof Appearance>(k: K, v: Appearance[K]) => preview({ [k]: v } as Partial<Appearance>);

  const save = async () => {
    await api.put("/settings/appearance", appearance);
    await reload();
    toast.success("Appearance saved");
  };

  const presetWallpaper = WALLPAPERS.includes(appearance.wallpaper);

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Appearance</h3>
        <span className="faint fs-sm">Applies to everyone{admin ? "" : " · admins only"}</span>
      </div>
      <fieldset className="bare-fieldset" disabled={!admin}>
        <div className="form-grid">
          <label className="field">
            Title
            <input value={appearance.title} onChange={(e) => set("title", e.target.value)} />
          </label>
          <label className="field">
            Theme
            <div className="segmented">
              {(["auto", "light", "dark"] as const).map((t) => (
                <button type="button" key={t} className={appearance.theme === t ? "on" : ""} onClick={() => set("theme", t)}>
                  {t[0].toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
          </label>
          <label className="field">
            Accent
            <div className="row wrap">
              <input type="color" value={appearance.accent} onChange={(e) => set("accent", e.target.value)} />
              {["#0a84ff", "#5e5ce6", "#bf5af2", "#ff375f", "#ff9f0a", "#30d158", "#64d2ff"].map((c) => (
                <button
                  type="button"
                  key={c}
                  onClick={() => set("accent", c)}
                  className="swatch"
                  style={{ backgroundColor: c }}
                  aria-label={`Accent ${c}`}
                  data-tip={c}
                />
              ))}
            </div>
          </label>
          <label className="field">
            Wallpaper
            <select
              value={presetWallpaper ? appearance.wallpaper : "custom"}
              onChange={(e) => set("wallpaper", e.target.value === "custom" ? "" : e.target.value)}
            >
              {WALLPAPERS.map((w) => (
                <option key={w} value={w}>
                  {w[0].toUpperCase() + w.slice(1)}
                </option>
              ))}
              <option value="custom">Image URL…</option>
            </select>
            {!presetWallpaper && (
              <input
                value={appearance.wallpaper}
                placeholder="https://…/wallpaper.jpg"
                onChange={(e) => set("wallpaper", e.target.value)}
              />
            )}
          </label>
          <label className="field">
            Glass blur · {appearance.glass_blur}px
            <input
              type="range"
              min={0}
              max={60}
              value={appearance.glass_blur}
              onChange={(e) => set("glass_blur", Number(e.target.value))}
            />
          </label>
          <label className="field">
            Glass opacity · {Math.round(appearance.glass_opacity * 100)}%
            <input
              type="range"
              min={0.1}
              max={0.95}
              step={0.05}
              value={appearance.glass_opacity}
              onChange={(e) => set("glass_opacity", Number(e.target.value))}
            />
          </label>
          <label className="field">
            Card density
            <div className="segmented">
              {(["comfortable", "compact"] as const).map((t) => (
                <button type="button" key={t} className={appearance.card_style === t ? "on" : ""} onClick={() => set("card_style", t)}>
                  {t[0].toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
          </label>
          <label className="check self-end">
            <input type="checkbox" checked={appearance.show_descriptions} onChange={(e) => set("show_descriptions", e.target.checked)} />{" "}
            Show descriptions on cards
          </label>
        </div>
        {admin && (
          <div className="row end mt-16">
            <button onClick={reload}>Revert</button>
            <button className="primary" onClick={() => save().catch(toast.error)}>
              Save
            </button>
          </div>
        )}
      </fieldset>
    </div>
  );
}
