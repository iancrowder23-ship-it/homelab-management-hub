import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from "react";
import {
  Crosshair,
  ImagePlus,
  Link2,
  Loader2,
  Monitor,
  Palette,
  RotateCcw,
  Smartphone,
  Trash2,
  Tv,
  Users,
  WandSparkles,
} from "lucide-react";
import type { BackgroundImage, BackgroundStyle } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import { isAdmin } from "../lib/api";
import {
  DEFAULT_STYLE,
  PRESETS,
  computeLayout,
  parseSource,
  refreshBackgrounds,
  scrim,
  uploadBackground,
  useBackgrounds,
  useImageSize,
  useViewport,
} from "../lib/background";
import { api } from "../lib/api";
import { useBackgroundLayers, useBackgroundMeta } from "./Wallpaper";
import { useConfirm, useToast } from "../ui";

export interface BgValue {
  /** Preset, "bg:<id>" or URL. Personal editor: "" = use the hub's background. */
  src: string;
  /** Dark-theme variant ("" = same as src). */
  srcDark: string;
  style: BackgroundStyle;
}

const FITS: { id: BackgroundStyle["fit"]; label: string; tip: string }[] = [
  {
    id: "smart",
    label: "Smart",
    tip: "Fills the screen, unless that would crop too much or blur a small image; then fits it with a soft backdrop",
  },
  { id: "fill", label: "Fill", tip: "Covers the screen, cropping around the focal point" },
  { id: "fit", label: "Fit", tip: "Shows the whole image" },
  { id: "stretch", label: "Stretch", tip: "Stretches to the screen's shape" },
  { id: "center", label: "Center", tip: "Actual size, centred" },
  { id: "tile", label: "Tile", tip: "Repeats the image like a pattern" },
];

const DEVICES = [
  { id: "this", label: "This screen", icon: <Monitor /> },
  { id: "phone", label: "Phone", icon: <Smartphone />, w: 390, h: 844, dpr: 3 },
  { id: "wide", label: "Ultrawide", icon: <Tv />, w: 3440, h: 1440, dpr: 1 },
] as const;
type DeviceId = (typeof DEVICES)[number]["id"];

const fmtBytes = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * Picks and tunes a background: presets, the image library (upload, drag and drop or paste),
 * an image URL, a dark-mode variant, the fit, focal point, zoom, blur, dimming and backdrop,
 * with a live preview for this screen, a phone and an ultrawide monitor.
 */
export default function BackgroundEditor({
  value,
  onChange,
  scope,
  onAccent,
}: {
  value: BgValue;
  onChange: (v: BgValue) => void;
  scope: "hub" | "personal";
  /** Hub editor only: use the image's main colour as the accent. */
  onAccent?: (color: string) => void;
}) {
  const { user } = useAuth();
  const { dark } = useTheme();
  const toast = useToast();
  const confirm = useConfirm();
  const library = useBackgrounds(!!user);
  const [slot, setSlot] = useState<"main" | "dark">("main");
  const [urlOpen, setUrlOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const style = value.style;
  const darkVariant = value.srcDark !== "";
  const editingDark = darkVariant && slot === "dark";
  const current = editingDark ? value.srcDark : value.src;
  // What the preview shows: the slot being edited (or the hub default for "use the hub's").
  const source = parseSource(current);
  const meta = useBackgroundMeta(source);
  const isImage = source.kind === "image";
  const set = (patch: Partial<BackgroundStyle>) => onChange({ ...value, style: { ...style, ...patch } });
  const pick = (src: string, focus?: [number, number]) => {
    const next: BgValue = editingDark ? { ...value, srcDark: src } : { ...value, src };
    if (focus) next.style = { ...next.style, x: focus[0], y: focus[1], zoom: 1 };
    onChange(next);
    setUrlOpen(false);
  };

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const { image, note } = await uploadBackground(file, scope);
      pick(`bg:${image.id}`, image.meta.focus);
      toast.success(note ? `Background added. ${note}` : "Background added");
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };

  // Paste an image (screenshot, copied photo) anywhere while the editor is on screen.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, textarea, [contenteditable]")) return;
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/"));
      if (file && root.current && !root.current.closest("fieldset:disabled")) {
        e.preventDefault();
        upload(file);
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  });

  const remove = async (b: BackgroundImage) => {
    const ok = await confirm({
      title: `Delete “${b.name}”?`,
      message: b.scope === "hub" ? "Everyone using it goes back to the default background." : "It's removed from your backgrounds.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/backgrounds/${b.id}`);
      const ref = `bg:${b.id}`;
      if (value.src === ref || value.srcDark === ref)
        onChange({
          ...value,
          src: value.src === ref ? (scope === "hub" ? "aurora" : "") : value.src,
          srcDark: value.srcDark === ref ? "" : value.srcDark,
        });
      await refreshBackgrounds();
    } catch (e) {
      toast.error(e);
    }
  };

  const mayDelete = (b: BackgroundImage) => (b.scope === "hub" ? isAdmin(user) : b.mine);
  const visible = (library ?? []).filter((b) => scope === "personal" || b.scope === "hub");

  return (
    <div
      ref={root}
      className={`bg-editor ${dragOver ? "drag-over" : ""}`}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.items).some((i) => i.kind === "file")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/"));
        if (file) upload(file);
      }}
    >
      <div className="row wrap gap-8">
        <label className="check">
          <input
            type="checkbox"
            checked={darkVariant}
            onChange={(e) => {
              if (e.target.checked) {
                onChange({ ...value, srcDark: value.src || "graphite" });
                setSlot("dark");
              } else {
                onChange({ ...value, srcDark: "" });
                setSlot("main");
              }
            }}
          />{" "}
          Different background in dark mode
        </label>
        {darkVariant && (
          <div className="segmented" role="radiogroup" aria-label="Which background to edit">
            {(["main", "dark"] as const).map((s) => (
              <button
                type="button"
                key={s}
                role="radio"
                aria-checked={slot === s}
                className={slot === s ? "on" : ""}
                onClick={() => setSlot(s)}
              >
                {s === "main" ? "Light & default" : "Dark mode"}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="bg-grid" role="radiogroup" aria-label="Background">
        {scope === "personal" && !editingDark && (
          <Tile label="Hub's background" selected={!value.src} onSelect={() => pick("")}>
            <span className="bg-tile-icon">
              <Users />
            </span>
          </Tile>
        )}
        {PRESETS.map((p) => (
          <Tile key={p} label={p[0].toUpperCase() + p.slice(1)} selected={current === p} onSelect={() => pick(p)}>
            <span className={`bg-swatch wp-${p}`} />
          </Tile>
        ))}
        {visible.map((b) => (
          <Tile
            key={b.id}
            label={b.name}
            badge={scope === "personal" ? (b.scope === "hub" ? "Shared" : "Yours") : undefined}
            selected={current === `bg:${b.id}`}
            onSelect={() => pick(`bg:${b.id}`, current === `bg:${b.id}` ? undefined : b.meta.focus)}
            onDelete={mayDelete(b) ? () => remove(b) : undefined}
          >
            <img src={b.thumb_url} alt="" loading="lazy" />
          </Tile>
        ))}
        <button type="button" className="bg-tile add" onClick={() => fileInput.current?.click()} disabled={busy}>
          <span className="bg-tile-icon">{busy ? <Loader2 className="spin" /> : <ImagePlus />}</span>
          <span className="bg-tile-label">{busy ? "Preparing…" : "Upload"}</span>
        </button>
        <button
          type="button"
          className={`bg-tile add ${source.kind === "image" && source.id === null ? "selected" : ""}`}
          onClick={() => setUrlOpen((o) => !o)}
        >
          <span className="bg-tile-icon">
            <Link2 />
          </span>
          <span className="bg-tile-label">Image URL</span>
        </button>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) upload(f);
        }}
      />
      {(urlOpen || (source.kind === "image" && source.id === null)) && (
        <UrlField value={source.kind === "image" && source.id === null ? current : ""} onApply={(u) => pick(u)} />
      )}
      <span className="field-help">
        Drop an image here, paste one, or upload it. Large photos are resized to 5K and compressed for you.
      </span>

      {isImage && <Tuner style={style} set={set} source={source} meta={meta} dark={dark} library={library} onAccent={onAccent} />}
    </div>
  );
}

function Tile({
  label,
  badge,
  selected,
  onSelect,
  onDelete,
  children,
}: {
  label: string;
  badge?: string;
  selected: boolean;
  onSelect: () => void;
  onDelete?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`bg-tile ${selected ? "selected" : ""}`}>
      <button type="button" role="radio" aria-checked={selected} aria-label={label} className="bg-tile-pick" onClick={onSelect}>
        {children}
        <span className="bg-tile-label truncate">{label}</span>
        {badge && <span className="bg-tile-badge">{badge}</span>}
      </button>
      {onDelete && (
        <button type="button" className="bg-tile-del icon ghost" aria-label={`Delete ${label}`} data-tip="Delete" onClick={onDelete}>
          <Trash2 />
        </button>
      )}
    </div>
  );
}

function UrlField({ value, onApply }: { value: string; onApply: (url: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const ok = /^(https?:\/\/|\/(?!\/))\S+$/.test(text.trim());
  return (
    <form
      className="row gap-8"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onApply(text.trim());
      }}
    >
      <input
        className="grow"
        value={text}
        placeholder="https://…/wallpaper.jpg"
        onChange={(e) => setText(e.target.value)}
        aria-label="Image URL"
      />
      <button type="submit" disabled={!ok}>
        Use
      </button>
    </form>
  );
}

function Tuner({
  style,
  set,
  source,
  meta,
  dark,
  library,
  onAccent,
}: {
  style: BackgroundStyle;
  set: (p: Partial<BackgroundStyle>) => void;
  source: ReturnType<typeof parseSource>;
  meta: ReturnType<typeof useBackgroundMeta>;
  dark: boolean;
  library: BackgroundImage[] | null;
  onAccent?: (color: string) => void;
}) {
  const screen = useViewport();
  const [device, setDevice] = useState<DeviceId>("this");
  const d = DEVICES.find((x) => x.id === device)!;
  const view = "w" in d ? { w: d.w, h: d.h, dpr: d.dpr } : screen;
  const url = source.kind === "image" ? source.url : null;
  const size = useImageSize(url);
  const layers = useBackgroundLayers(source, style, view, meta, dark);
  const layout = size && size !== "error" ? computeLayout(size, view, style, view.dpr) : null;
  const entry = source.kind === "image" && source.id !== null ? library?.find((b) => b.id === source.id) : undefined;
  const sc = scrim(style, meta, dark);

  const quality = (() => {
    if (!layout) return null;
    if (layout.upscale > 2.2)
      return { bad: true, text: `Soft here: shown at ${layout.upscale.toFixed(1)}× its size. A larger image would look sharper.` };
    return { bad: false, text: "Sharp on this screen." };
  })();
  const toneHint =
    meta?.luma != null && style.auto_dim
      ? dark && meta.luma > 0.55
        ? `Bright image: dimmed ${Math.round(sc.alpha * 100)}% so text stays readable.`
        : !dark && meta.luma < 0.3
          ? `Dark image: lightened ${Math.round(sc.alpha * 100)}% for the light theme. The dark theme may suit it better.`
          : `Readability: ${Math.round(sc.alpha * 100)}% ${dark ? "dimming" : "lightening"}.`
      : null;

  return (
    <div className="bg-tuner">
      {size === "error" && <div className="error-text">That image couldn't be loaded. Check the address, or upload the file instead.</div>}
      <div className="bg-previews">
        <div className="bg-focus-wrap">
          <span className="faint fs-xs">Drag the point to the part that must stay on screen</span>
          <FocusPicker url={url} size={size} style={style} rect={layout?.rect} onPick={(x, y) => set({ x, y })} />
        </div>
        <div className="bg-screen-wrap">
          <div className="segmented sm" role="radiogroup" aria-label="Preview on">
            {DEVICES.map((x) => (
              <button
                type="button"
                key={x.id}
                role="radio"
                aria-checked={device === x.id}
                className={device === x.id ? "on" : ""}
                onClick={() => setDevice(x.id)}
                aria-label={x.label}
                data-tip={x.label}
              >
                {x.icon}
              </button>
            ))}
          </div>
          <ScreenPreview view={view} layers={layers} />
        </div>
      </div>
      <div className="faint fs-sm bg-facts">
        {size && size !== "error" && (
          <span>
            {size.w}×{size.h}
            {entry ? ` · ${fmtBytes(entry.size)}` : ""}
            {entry?.meta.original && entry.meta.original[0] !== entry.width
              ? ` · resized from ${entry.meta.original[0]}×${entry.meta.original[1]}`
              : ""}
          </span>
        )}
        {layout?.reason && style.fit === "smart" && <span>{layout.reason}</span>}
        {quality && <span className={quality.bad ? "warn-text" : ""}>{quality.text}</span>}
        {toneHint && <span>{toneHint}</span>}
      </div>

      <div className="form-grid">
        <div className="field full">
          <span id="fit-label">Scaling</span>
          <div className="segmented" role="radiogroup" aria-labelledby="fit-label">
            {FITS.map((f) => (
              <button
                type="button"
                key={f.id}
                role="radio"
                aria-checked={style.fit === f.id}
                className={style.fit === f.id ? "on" : ""}
                data-tip={f.tip}
                onClick={() => set({ fit: f.id })}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <label className="field">
          Zoom · {style.zoom.toFixed(2)}×
          <input
            type="range"
            min={1}
            max={3}
            step={0.05}
            value={style.zoom}
            disabled={style.fit === "stretch"}
            onChange={(e) => set({ zoom: Number(e.target.value) })}
          />
        </label>
        <label className="field">
          Blur · {style.blur}px
          <input type="range" min={0} max={40} value={style.blur} onChange={(e) => set({ blur: Number(e.target.value) })} />
        </label>
        <div className="field">
          <span>
            {dark ? "Dim" : "Lighten"} · {Math.round(sc.alpha * 100)}%
          </span>
          <input
            type="range"
            min={0}
            max={85}
            value={style.auto_dim ? Math.round(sc.alpha * 100) : style.dim}
            disabled={style.auto_dim}
            aria-label="Dim amount"
            onChange={(e) => set({ dim: Number(e.target.value) })}
          />
          <label className="check">
            <input
              type="checkbox"
              checked={style.auto_dim}
              onChange={(e) => set({ auto_dim: e.target.checked, dim: Math.round(sc.alpha * 100) })}
            />{" "}
            Automatic, from the image's brightness
          </label>
        </div>
        <label className="field">
          Colour · {style.saturation}%
          <input
            type="range"
            min={0}
            max={200}
            step={5}
            value={style.saturation}
            onChange={(e) => set({ saturation: Number(e.target.value) })}
          />
        </label>
        <div className="field">
          <span id="backdrop-label">Around a fitted image</span>
          <div className="segmented" role="radiogroup" aria-labelledby="backdrop-label">
            {(
              [
                ["blur", "Blurred image"],
                ["color", "Main colour"],
                ["none", "Plain"],
              ] as const
            ).map(([id, label]) => (
              <button
                type="button"
                key={id}
                role="radio"
                aria-checked={style.backdrop === id}
                className={style.backdrop === id ? "on" : ""}
                onClick={() => set({ backdrop: id })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="check self-end">
          <input type="checkbox" checked={style.parallax} onChange={(e) => set({ parallax: e.target.checked })} /> Gentle parallax while
          scrolling
        </label>
      </div>
      <div className="row wrap gap-8 mt-8">
        <button
          type="button"
          disabled={!meta?.focus}
          onClick={() => meta?.focus && set({ x: meta.focus[0], y: meta.focus[1] })}
          data-tip="Use the focal point found in the image"
        >
          <WandSparkles /> Auto focus
        </button>
        <button type="button" onClick={() => set({ x: 50, y: 50 })}>
          <Crosshair /> Center
        </button>
        <button type="button" onClick={() => set({ ...DEFAULT_STYLE, x: meta?.focus?.[0] ?? 50, y: meta?.focus?.[1] ?? 50 })}>
          <RotateCcw /> Reset
        </button>
        {onAccent && meta?.color && (
          <button type="button" onClick={() => onAccent(meta.color!)} data-tip={`Accent ${meta.color}`}>
            <Palette /> Match accent to image <span className="swatch sm" style={{ backgroundColor: meta.color }} />
          </button>
        )}
      </div>
    </div>
  );
}

/** The whole image, with a draggable focal point and a frame showing what's on screen. */
function FocusPicker({
  url,
  size,
  style,
  rect,
  onPick,
}: {
  url: string | null;
  size: ReturnType<typeof useImageSize>;
  style: BackgroundStyle;
  rect?: { x: number; y: number; w: number; h: number };
  onPick: (x: number, y: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const aspect = size && size !== "error" ? size.w / size.h : 16 / 9;
  const at = (e: RPointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    const x = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - r.top) / r.height) * 100));
    onPick(Math.round(x * 10) / 10, Math.round(y * 10) / 10);
  };
  const frame: CSSProperties | undefined =
    rect && (rect.w < 0.999 || rect.h < 0.999)
      ? { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }
      : undefined;
  return (
    <div
      ref={box}
      className="bg-focus"
      style={{
        aspectRatio: String(aspect),
        width: `min(100%, ${Math.round(260 * aspect)}px)`,
        backgroundImage: url ? `url("${url}")` : undefined,
      }}
      role="slider"
      tabIndex={0}
      aria-label="Focal point"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(style.x)}
      aria-valuetext={`${Math.round(style.x)}% from the left, ${Math.round(style.y)}% from the top`}
      onPointerDown={(e) => {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        at(e);
      }}
      onPointerMove={(e) => dragging.current && at(e)}
      onPointerUp={() => (dragging.current = false)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 10 : 2;
        const moves: Record<string, [number, number]> = {
          ArrowLeft: [-step, 0],
          ArrowRight: [step, 0],
          ArrowUp: [0, -step],
          ArrowDown: [0, step],
        };
        const m = moves[e.key];
        if (!m) return;
        e.preventDefault();
        onPick(Math.min(100, Math.max(0, style.x + m[0])), Math.min(100, Math.max(0, style.y + m[1])));
      }}
    >
      {frame && <div className="bg-focus-frame" style={frame} />}
      <div className="bg-focus-dot" style={{ left: `${style.x}%`, top: `${style.y}%` }} />
    </div>
  );
}

/** A scaled-down copy of the real wallpaper, laid out for `view`. */
function ScreenPreview({ view, layers }: { view: { w: number; h: number }; layers: ReturnType<typeof useBackgroundLayers> }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const k = width / view.w;
  const tall = view.h > view.w;
  return (
    <div ref={box} className={`bg-screen ${tall ? "tall" : ""}`} style={{ aspectRatio: `${view.w} / ${view.h}` }}>
      {layers.layout && width > 0 && (
        <div
          className="wallpaper-preview"
          style={{ width: view.w, height: view.h, transform: `scale(${k})`, backgroundColor: layers.base }}
        >
          {layers.backdrop && <div className="wp-backdrop" style={layers.backdrop} />}
          <div className={`wp-layer ready ${layers.boxed ? "boxed" : ""}`} style={layers.image} />
          <div className="wp-scrim" style={{ background: layers.scrim }} />
          <div className="bg-screen-ui">
            <div className="glass" />
            <div>
              <div className="glass" />
              <div className="glass" />
              <div className="glass" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
