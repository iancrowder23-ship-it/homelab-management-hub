import { api, isAdmin, type Appearance, type LookPref } from "../../lib/api";
import { useAuth } from "../../auth";
import { useEffect, useState } from "react";
import { useTheme } from "../../theme";
import { Range, Tabs, useToast } from "../../ui";
import LookEditor, { LookPreview } from "../../components/LookEditor";
import { LOOK_KEYS, effectiveLook } from "../../lib/look";
import BackgroundEditor, { type BgValue } from "../../components/BackgroundEditor";
import { withDefaults } from "../../lib/background";
import type { BackgroundPref } from "../../lib/api";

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
        <h3>Panels and menus</h3>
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
      <label className="check mt-8">
        <input
          type="checkbox"
          checked={prefs.context_menu !== false}
          onChange={(e) => savePrefs({ context_menu: e.target.checked }).catch(toast.error)}
        />{" "}
        Hub right-click menu
      </label>
      <span className="field-help">
        Right-click a service, bookmark, guest, link or the background for quick actions. Hold Shift while right-clicking for the browser's
        own menu.
      </span>
    </div>
  );
}

const toValue = (p: BackgroundPref | null | undefined): BgValue => ({
  src: p?.source ?? "",
  srcDark: p?.source_dark ?? "",
  style: withDefaults(p),
});
const toPref = (v: BgValue): BackgroundPref => ({ ...v.style, source: v.src || null, source_dark: v.src ? v.srcDark || null : null });

/** The user's own background, on top of the hub's. Previews live; saved to their account. */
function PersonalBackground() {
  const { prefs, savePrefs } = useAuth();
  const { setPersonalPreview } = useTheme();
  const toast = useToast();
  const [draft, setDraft] = useState<BgValue>(() => toValue(prefs.background));
  const saved = JSON.stringify(toPref(toValue(prefs.background)));
  const dirty = JSON.stringify(toPref(draft)) !== saved;
  useEffect(() => () => setPersonalPreview(null), [setPersonalPreview]);
  const change = (v: BgValue) => {
    setDraft(v);
    setPersonalPreview(toPref(v));
  };
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Your background</h3>
        <span className="faint fs-xs">Only you see it, on every device</span>
      </div>
      <BackgroundEditor scope="personal" value={draft} onChange={change} />
      <div className="row end mt-16">
        <button
          disabled={!dirty}
          onClick={() => {
            setDraft(toValue(prefs.background));
            setPersonalPreview(null);
          }}
        >
          Revert
        </button>
        <button
          className="primary"
          disabled={!dirty}
          onClick={() =>
            savePrefs({ background: toPref(draft) })
              .then(() => {
                setPersonalPreview(null);
                toast.success(draft.src ? "Your background is saved" : "You're using the hub's background again");
              })
              .catch(toast.error)
          }
        >
          Save
        </button>
      </div>
    </div>
  );
}

export default function AppearanceSettings() {
  const { user } = useAuth();
  const [tab, setTab] = useState<"mine" | "hub">("mine");
  return (
    <div className="stack">
      <Tabs
        label="Appearance"
        value={tab}
        onChange={setTab}
        items={[
          { id: "mine", label: "Mine" },
          { id: "hub", label: isAdmin(user) ? "Hub defaults" : "Hub defaults (admins)" },
        ]}
      />
      {tab === "mine" ? (
        <>
          <PersonalLook />
          <PersonalBackground />
          <PersonalDisplay />
        </>
      ) : (
        <HubAppearance />
      )}
    </div>
  );
}

const pickLook = (p: LookPref | null | undefined): LookPref => Object.fromEntries(LOOK_KEYS.map((k) => [k, p?.[k] ?? null])) as LookPref;

/** The user's own look on top of the hub's defaults. Previews live; saved to their account. */
function PersonalLook() {
  const { prefs, savePrefs } = useAuth();
  const { appearance, setLookPreview } = useTheme();
  const toast = useToast();
  const [draft, setDraft] = useState<LookPref>(() => pickLook(prefs.look));
  const dirty = JSON.stringify(draft) !== JSON.stringify(pickLook(prefs.look));
  const hub = effectiveLook(appearance, null);
  useEffect(() => () => setLookPreview(null), [setLookPreview]);
  const change = (v: LookPref) => {
    setDraft(v);
    setLookPreview(v);
  };
  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Your look</h3>
        <span className="faint fs-xs">Only you see it, on every device</span>
      </div>
      <div className="look-layout">
        <LookEditor value={draft} onChange={change} hub={hub} />
        <LookPreview />
      </div>
      <div className="row end mt-16">
        <button disabled={Object.values(draft).every((v) => v == null)} onClick={() => change(pickLook(null))} className="ghost">
          Use the hub's look
        </button>
        <button disabled={!dirty} onClick={() => change(pickLook(prefs.look))}>
          Revert
        </button>
        <button
          className="primary"
          disabled={!dirty}
          onClick={() =>
            savePrefs({ look: draft })
              .then(() => {
                setLookPreview(null);
                toast.success("Your look is saved");
              })
              .catch(toast.error)
          }
        >
          Save
        </button>
      </div>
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

  return (
    <div className="glass panel">
      <div className="panel-head">
        <h3>Hub defaults</h3>
        <span className="faint fs-sm">Applies to everyone{admin ? "" : " · admins only"}</span>
      </div>
      <fieldset className="bare-fieldset" disabled={!admin}>
        <div className="form-grid">
          <label className="field">
            Title
            <input value={appearance.title} onChange={(e) => set("title", e.target.value)} />
          </label>
          <label className="field">
            Glass blur · {appearance.glass_blur}px
            <Range min={0} max={60} value={appearance.glass_blur} onChange={(e) => set("glass_blur", Number(e.target.value))} />
          </label>
          <label className="field">
            Glass opacity · {Math.round(appearance.glass_opacity * 100)}%
            <Range
              min={0.1}
              max={0.95}
              step={0.05}
              value={appearance.glass_opacity}
              onChange={(e) => set("glass_opacity", Number(e.target.value))}
            />
          </label>
          <label className="check self-end">
            <input type="checkbox" checked={appearance.show_descriptions} onChange={(e) => set("show_descriptions", e.target.checked)} />{" "}
            Show descriptions on cards
          </label>
        </div>
        <h4 className="mt-16">Look</h4>
        <p className="faint fs-sm mt-4">The defaults for everyone. Each person can change these for themselves under Mine.</p>
        <div className="look-layout mt-8">
          <LookEditor value={appearance} onChange={(v) => preview(v as Partial<Appearance>)} />
          <LookPreview />
        </div>
        <h4 className="mt-16">Background</h4>
        <BackgroundEditor
          scope="hub"
          value={{ src: appearance.wallpaper, srcDark: appearance.wallpaper_dark ?? "", style: appearance.background }}
          onChange={(v) => preview({ wallpaper: v.src || "aurora", wallpaper_dark: v.srcDark, background: v.style })}
          onAccent={(c) => set("accent", c)}
        />
        <h4 className="mt-16">Custom CSS</h4>
        <label className="field mt-4">
          <span className="faint fs-sm">
            Applied after the built-in styles, for everyone. Use the CSS variables (such as --accent, --radius, --font) to stay in step with
            the theme.
          </span>
          <textarea
            className="code"
            rows={6}
            spellCheck={false}
            maxLength={20000}
            placeholder={":root {\n  --radius: 4px;\n}"}
            value={appearance.custom_css}
            onChange={(e) => set("custom_css", e.target.value)}
          />
        </label>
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
