import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { BackgroundMeta, BackgroundStyle } from "../lib/api";
import { useAuth } from "../auth";
import { useTheme } from "../theme";
import {
  analyseUrl,
  computeLayout,
  parseSource,
  scrim,
  useBackgrounds,
  useImageSize,
  useViewport,
  withDefaults,
  type Source,
} from "../lib/background";
import { useMedia } from "../lib/media";

export interface EffectiveBackground {
  /** The raw source in use ("aurora", "bg:3", a URL). */
  src: string;
  source: Source;
  style: BackgroundStyle;
  /** True when it's the user's own background rather than the hub's. */
  personal: boolean;
}

/** The background this user sees right now: their own if they set one, else the hub's, with the
 *  dark-mode variant while the dark theme is on. */
export function useEffectiveBackground(): EffectiveBackground {
  const { appearance, dark, personalPreview } = useTheme();
  const { prefs } = useAuth();
  const pref = personalPreview ?? prefs.background;
  const personal = !!pref?.source;
  const src = personal ? (dark && pref?.source_dark) || pref?.source || "" : (dark && appearance.wallpaper_dark) || appearance.wallpaper;
  return { src, source: parseSource(src), style: withDefaults(personal ? pref : appearance.background), personal };
}

// Meta for image URLs (not uploads), measured once per URL when the server allows it.
const urlMeta = new Map<string, BackgroundMeta | null>();

export function useBackgroundMeta(source: Source): BackgroundMeta | undefined {
  const { user } = useAuth();
  const library = useBackgrounds(!!user && source.kind === "image" && source.id !== null);
  const [, bump] = useState(0);
  const url = source.kind === "image" && source.id === null ? source.url : null;
  useEffect(() => {
    if (!url || urlMeta.has(url)) return;
    urlMeta.set(url, null);
    analyseUrl(url).then((m) => {
      urlMeta.set(url, m);
      bump((n) => n + 1);
    });
  }, [url]);
  if (source.kind !== "image") return undefined;
  if (source.id !== null) return library?.find((b) => b.id === source.id)?.meta;
  return urlMeta.get(source.url) ?? undefined;
}

/** The colour behind the image: its main colour, deepened (dark) or softened (light). */
export function baseColor(meta: BackgroundMeta | undefined, dark: boolean): string | undefined {
  if (!meta?.color) return undefined;
  return dark ? `color-mix(in srgb, ${meta.color} 38%, #07080b)` : `color-mix(in srgb, ${meta.color} 45%, #f4f4f8)`;
}

/** Inline styles for one rendering of a background into a box of `view` size (the real
 *  wallpaper, or the small preview in settings). */
export function useBackgroundLayers(
  source: Source,
  style: BackgroundStyle,
  view: { w: number; h: number; dpr: number },
  meta: BackgroundMeta | undefined,
  dark: boolean,
  extraHeight = 0,
) {
  const url = source.kind === "image" ? source.url : null;
  const size = useImageSize(url);
  return useMemo(() => {
    if (!url || !size || size === "error") return { url, size, layout: null } as const;
    const layout = computeLayout(size, { w: view.w, h: view.h * (1 + extraHeight) }, style, view.dpr);
    const img = `url("${url}")`;
    const filter = [style.blur ? `blur(${style.blur}px)` : "", style.saturation !== 100 ? `saturate(${style.saturation}%)` : ""]
      .filter(Boolean)
      .join(" ");
    const sc = scrim(style, meta, dark);
    // A fitted image is drawn as its own box, so its edges can fade into the backdrop.
    const boxed = layout.letterbox && layout.box;
    const image: CSSProperties = {
      backgroundImage: img,
      ...(boxed && layout.box
        ? {
            left: layout.box.x,
            top: layout.box.y,
            width: layout.box.w,
            height: layout.box.h,
            right: "auto",
            bottom: "auto",
            backgroundSize: "100% 100%",
          }
        : { backgroundSize: layout.size, backgroundPosition: layout.position }),
      backgroundRepeat: layout.repeat,
      filter: filter || undefined,
      // Blur softens the edges into the base colour; a touch of scale hides that.
      transform: style.blur ? `scale(${1 + style.blur * 0.005})` : undefined,
    };
    const showBackdrop = layout.letterbox && style.backdrop === "blur";
    const backdrop: CSSProperties | null = showBackdrop ? { backgroundImage: img } : null;
    const base = style.backdrop === "none" ? undefined : baseColor(meta, dark);
    return {
      url,
      size,
      layout,
      image,
      backdrop,
      base,
      boxed: !!boxed,
      scrim: `rgba(${sc.color}, ${sc.alpha})`,
      scrimAlpha: sc.alpha,
    } as const;
  }, [url, size, view.w, view.h, view.dpr, style, meta, dark, extraHeight]);
}

const PARALLAX = 0.08; // the image is this much taller than the screen and drifts as you scroll

/** The page background: a preset gradient, or an image fitted by the smart layout. */
export default function Wallpaper() {
  const { dark } = useTheme();
  const bg = useEffectiveBackground();
  const meta = useBackgroundMeta(bg.source);
  const view = useViewport();
  const reduceMotion = useMedia("(prefers-reduced-motion: reduce)");
  const parallax = bg.style.parallax && !reduceMotion && bg.source.kind === "image";
  const r = useBackgroundLayers(bg.source, bg.style, view, meta, dark, parallax ? PARALLAX : 0);
  const layer = useRef<HTMLDivElement>(null);

  // Parallax: follow whichever element scrolls (the main pane on desktop, the page on phones).
  useEffect(() => {
    if (!parallax) return;
    let frame = 0;
    const onScroll = (e: Event) => {
      const el = e.target instanceof Element ? e.target : document.scrollingElement;
      if (!el || (el !== document.scrollingElement && !el.classList.contains("main"))) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const max = el.scrollHeight - el.clientHeight;
        const f = max > 0 ? el.scrollTop / max : 0;
        layer.current?.style.setProperty("--wp-shift", `${(-f * PARALLAX * 100).toFixed(2)}vh`);
      });
    };
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      cancelAnimationFrame(frame);
    };
  }, [parallax]);

  if (bg.source.kind === "preset") return <div className={`wallpaper wp-${bg.source.name}`} />;
  if (bg.source.kind === "none" || r.size === "error") return <div className="wallpaper wp-aurora" />;
  const ready = !!r.layout;
  return (
    <div className="wallpaper wp-image" style={{ backgroundColor: ready ? r.base : baseColor(meta, dark) }} data-fit={r.layout?.mode}>
      {ready && r.backdrop && <div className="wp-backdrop" style={r.backdrop} />}
      <div
        ref={layer}
        className={`wp-layer ${ready ? "ready" : ""} ${parallax ? "parallax" : ""} ${r.boxed ? "boxed" : ""}`}
        style={ready ? { ...r.image, height: parallax && !r.boxed ? `${100 * (1 + PARALLAX)}vh` : r.image?.height } : undefined}
      />
      {ready && <div className="wp-scrim" style={{ background: r.scrim }} />}
    </div>
  );
}
