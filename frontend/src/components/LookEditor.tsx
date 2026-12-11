import { Plus } from "lucide-react";
import { useEffect, useId, type ReactNode } from "react";
import { loadFont } from "../lib/fonts";
import type { LookPref } from "../lib/api";
import { ACCENTS, CORNERS, DENSITIES, FONTS, LAYOUTS, PRESETS, TEXT_SIZES, TIME_FORMATS, type Look } from "../lib/look";
import { ServiceIcon, Dot } from "./common";

/** A labelled radio group drawn as a segmented control. `null` stands for "Hub default". */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  inherit,
  help,
}: {
  label: string;
  value: T | null | undefined;
  options: { id: T; label: string }[];
  onChange: (v: T | null) => void;
  /** Personal settings: offer "Hub default", showing what the hub uses. */
  inherit?: T;
  help?: ReactNode;
}) {
  const id = useId();
  const all: { id: T | null; label: string }[] = inherit
    ? [{ id: null, label: `Hub default · ${options.find((o) => o.id === inherit)?.label ?? inherit}` }, ...options]
    : options;
  const current = value ?? null;
  return (
    <div className="field">
      <span id={id}>{label}</span>
      <div className="segmented wrap" role="radiogroup" aria-labelledby={id}>
        {all.map((o) => (
          <button
            type="button"
            key={o.id ?? "inherit"}
            role="radio"
            aria-checked={current === o.id}
            className={current === o.id ? "on" : ""}
            onClick={() => onChange(o.id)}
          >
            {o.label}
          </button>
        ))}
      </div>
      {help && <span className="field-help">{help}</span>}
    </div>
  );
}

/** Accent swatches with names, plus a round "+" swatch for any colour. */
function AccentPicker({
  label,
  value,
  onChange,
  allowNone,
  noneLabel,
}: {
  label: string;
  value: string | null | undefined;
  onChange: (v: string | null) => void;
  allowNone?: boolean;
  noneLabel?: string;
}) {
  const id = useId();
  const custom = value && !ACCENTS.some((a) => a.color.toLowerCase() === value.toLowerCase());
  return (
    <div className="field">
      <span id={id}>{label}</span>
      <div className="accent-picker" role="radiogroup" aria-labelledby={id}>
        {allowNone && (
          <button
            type="button"
            role="radio"
            aria-checked={!value}
            className={`swatch none ${!value ? "on" : ""}`}
            onClick={() => onChange(null)}
            aria-label={noneLabel}
            data-tip={noneLabel}
          />
        )}
        {ACCENTS.map((a) => (
          <button
            type="button"
            key={a.color}
            role="radio"
            aria-checked={value?.toLowerCase() === a.color}
            className={`swatch ${value?.toLowerCase() === a.color ? "on" : ""}`}
            style={{ backgroundColor: a.color }}
            onClick={() => onChange(a.color)}
            aria-label={a.name}
            data-tip={a.name}
          />
        ))}
        <label className={`swatch custom ${custom ? "on" : ""}`} data-tip="Any colour" style={custom ? { background: value! } : undefined}>
          {!custom && <Plus aria-hidden />}
          <input
            type="color"
            className="sr-only"
            aria-label="Any colour"
            value={value || "#0a84ff"}
            onChange={(e) => onChange(e.target.value)}
          />
        </label>
      </div>
    </div>
  );
}

/**
 * Editor for the look. Hub scope edits the hub's defaults (every key has a value); personal
 * scope edits a user's overrides, where null means "use the hub's default" (`hub`).
 */
export default function LookEditor({
  value,
  onChange,
  hub,
}: {
  value: LookPref;
  onChange: (v: LookPref) => void;
  /** Personal scope: the hub's look, shown as the "Hub default" choice. */
  hub?: Look;
}) {
  const set = <K extends keyof Look>(k: K, v: Look[K] | null) => onChange({ ...value, [k]: v });
  // Load every font so the picker can show each one in its own face.
  useEffect(() => FONTS.forEach((f) => void loadFont(f.id)), []);
  const palette = value.palette ?? hub?.palette ?? "default";
  return (
    <div className="look-editor">
      <div className="field">
        <span>Theme preset</span>
        <div className="preset-row">
          {PRESETS.map((p) => (
            <button
              type="button"
              key={p.id}
              className={`preset ${palette === p.id ? "on" : ""}`}
              aria-pressed={palette === p.id}
              onClick={() => onChange({ ...value, palette: p.id, accent: p.accent, accent_dark: p.accent_dark })}
            >
              <span className="preset-swatch" style={{ background: `linear-gradient(135deg, ${p.swatch[0]} 55%, ${p.swatch[1]} 55%)` }} />
              {p.label}
            </button>
          ))}
          {hub && value.palette != null && (
            <button type="button" className="ghost" onClick={() => onChange({ ...value, palette: null, accent: null, accent_dark: null })}>
              Use the hub's
            </button>
          )}
        </div>
        <span className="field-help">A preset sets the colours and the accent together. You can still change the accent after.</span>
      </div>

      <div className="look-grid">
        <Choice
          label="Theme"
          value={value.theme}
          inherit={hub?.theme}
          options={[
            { id: "auto", label: "Automatic" },
            { id: "light", label: "Light" },
            { id: "dark", label: "Dark" },
          ]}
          onChange={(v) => set("theme", v)}
        />
        <AccentPicker
          label="Accent"
          value={value.accent ?? (hub ? null : "#0a84ff")}
          allowNone={!!hub}
          noneLabel="Hub default"
          onChange={(v) => set("accent", v)}
        />
        <AccentPicker
          label="Accent in dark mode"
          value={value.accent_dark || null}
          allowNone
          noneLabel="Same as the accent"
          onChange={(v) => set("accent_dark", v ?? (hub ? null : ""))}
        />
        <Choice
          label="Text size"
          value={value.text_size}
          inherit={hub?.text_size}
          options={TEXT_SIZES}
          onChange={(v) => set("text_size", v)}
        />
      </div>

      <div className="field">
        <span>Font</span>
        <div className="font-picker" role="radiogroup" aria-label="Font">
          {hub && (
            <button
              type="button"
              role="radio"
              aria-checked={value.font == null}
              className={`font-option ${value.font == null ? "on" : ""}`}
              onClick={() => set("font", null)}
            >
              <span className="font-sample">Aa</span>
              <span className="font-name">Hub default</span>
              <span className="font-note">{FONTS.find((f) => f.id === hub.font)?.label}</span>
            </button>
          )}
          {FONTS.map((f) => (
            <button
              type="button"
              key={f.id}
              role="radio"
              aria-checked={value.font === f.id}
              className={`font-option ${value.font === f.id ? "on" : ""}`}
              data-font-preview={f.id}
              onClick={() => set("font", f.id)}
            >
              <span className="font-sample">Aa</span>
              <span className="font-name">{f.label}</span>
              <span className="font-note">{f.note}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="look-grid">
        <Choice
          label="Density"
          value={value.card_style}
          inherit={hub?.card_style}
          options={DENSITIES}
          onChange={(v) => set("card_style", v)}
        />
        <Choice label="Corners" value={value.corners} inherit={hub?.corners} options={CORNERS} onChange={(v) => set("corners", v)} />
        <Choice
          label="Service layout"
          value={value.card_layout}
          inherit={hub?.card_layout}
          options={LAYOUTS}
          onChange={(v) => set("card_layout", v)}
          help="Tiles show a big icon with the name under it, like a phone's home screen."
        />
        <Choice
          label="Clock"
          value={value.time_format}
          inherit={hub?.time_format}
          options={TIME_FORMATS}
          onChange={(v) => set("time_format", v)}
        />
      </div>
    </div>
  );
}

/** A small sample of the UI that follows the look as it changes. */
export function LookPreview() {
  return (
    <div className="look-preview" aria-label="Preview">
      <div className="faint fs-xs mb-8">Preview</div>
      <div className="cards preview-cards">
        <div className="card glass">
          <div className="card-top">
            <ServiceIcon icon={null} name="Jellyfin" />
            <div className="card-text">
              <div className="card-title">Jellyfin</div>
              <div className="card-desc">Movies and shows</div>
            </div>
          </div>
          <div className="status-corner">
            <Dot status="up" title="Up" />
          </div>
        </div>
        <div className="card glass down">
          <div className="card-top">
            <ServiceIcon icon={null} name="Pi-hole" />
            <div className="card-text">
              <div className="card-title">Pi-hole</div>
              <div className="card-desc">Local DNS</div>
            </div>
          </div>
          <div className="status-corner">
            <Dot status="down" title="Down" />
          </div>
        </div>
      </div>
      <table className="list mt-12">
        <thead>
          <tr>
            <th>Monitor</th>
            <th className="num">Uptime</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Web UI</td>
            <td className="num tabular">99.98%</td>
          </tr>
        </tbody>
      </table>
      <div className="row mt-12">
        <button className="primary">Primary</button>
        <button>Button</button>
        <span className="faint fs-xs">Faint caption text</span>
      </div>
    </div>
  );
}
