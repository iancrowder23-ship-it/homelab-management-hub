// Custom backgrounds: the smart fit, auto-dimming, the upload pipeline (downscale, thumbnail,
// analysis) and a small shared store of the background library.
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, type BackgroundImage, type BackgroundMeta, type BackgroundStyle } from "./api";

export const PRESETS = ["aurora", "sonoma", "ocean", "graphite"];

export const DEFAULT_STYLE: BackgroundStyle = {
  fit: "smart",
  x: 50,
  y: 50,
  zoom: 1,
  blur: 0,
  auto_dim: true,
  dim: 20,
  saturation: 100,
  backdrop: "blur",
  parallax: false,
};

export const withDefaults = (s?: Partial<BackgroundStyle> | null): BackgroundStyle => ({ ...DEFAULT_STYLE, ...(s ?? {}) });

export type Source = { kind: "preset"; name: string } | { kind: "image"; url: string; id: number | null } | { kind: "none" };

/** "aurora" → preset, "bg:12" → an uploaded image, anything else → an image URL. */
export function parseSource(src: string | null | undefined): Source {
  const s = (src ?? "").trim();
  if (!s) return { kind: "none" };
  if (PRESETS.includes(s)) return { kind: "preset", name: s };
  const m = /^bg:(\d+)$/.exec(s);
  if (m) return { kind: "image", url: `/api/backgrounds/${m[1]}/image`, id: Number(m[1]) };
  if (/^(https?:\/\/|\/(?!\/))/.test(s)) return { kind: "image", url: s.replace(/"/g, ""), id: null };
  return { kind: "preset", name: "aurora" };
}

// --- smart fit -------------------------------------------------------------------------

export type FitMode = "cover" | "contain" | "stretch" | "center" | "tile";

export interface Layout {
  mode: FitMode;
  /** CSS background-size / background-position / background-repeat for the image layer. */
  size: string;
  position: string;
  repeat: "no-repeat" | "repeat";
  /** The image doesn't cover the whole screen, so a backdrop shows around it. */
  letterbox: boolean;
  /** Device pixels per image pixel; above ~2 the image looks soft. */
  upscale: number;
  /** Share of the image cropped away (0..1). */
  cropped: number;
  /** Why the smart fit chose what it did, for the settings screen. */
  reason: string;
  /** The part of the image on screen, as fractions of the image (0..1). */
  rect: { x: number; y: number; w: number; h: number };
  /** Where the image is drawn, in CSS px (null for stretch and tile). */
  box: { x: number; y: number; w: number; h: number } | null;
}

const FULL = { x: 0, y: 0, w: 1, h: 1 };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Offset that keeps the focal point as central as possible without showing past the edge. */
function offset(view: number, size: number, focus: number): number {
  if (size <= view) return (view - size) / 2;
  return clamp(view / 2 - focus * size, view - size, 0);
}

/**
 * Where and how big to draw an image of `img` pixels on a `view` (CSS px) screen.
 * "smart" fills the screen when that keeps most of the image, and fits it with a soft
 * backdrop when filling would crop too much (a portrait photo on a wide monitor) or blow up
 * a small image until it's blurry. Tiny images are tiled like a pattern.
 */
export function computeLayout(img: { w: number; h: number }, view: { w: number; h: number }, style: BackgroundStyle, dpr = 1): Layout {
  const { w, h } = img;
  const W = Math.max(1, view.w),
    H = Math.max(1, view.h);
  const fx = style.x / 100,
    fy = style.y / 100;
  const coverScale = Math.max(W / w, H / h);
  const containScale = Math.min(W / w, H / h);
  const coverCrop = 1 - (W * H) / (w * coverScale * (h * coverScale));

  let mode: FitMode;
  let reason = "";
  switch (style.fit) {
    case "fill":
      mode = "cover";
      break;
    case "fit":
      mode = "contain";
      break;
    case "stretch":
      mode = "stretch";
      break;
    case "center":
      mode = "center";
      break;
    case "tile":
      mode = "tile";
      break;
    default:
      if (Math.max(w, h) <= 512) {
        mode = "tile";
        reason = "Tiled, because the image is pattern-sized.";
      } else if (coverCrop > 0.42) {
        mode = "contain";
        reason = `Fitted with a backdrop, because filling the screen would crop ${Math.round(coverCrop * 100)}% of the image.`;
      } else if (coverScale * dpr > 2.6) {
        mode = "contain";
        reason = "Fitted with a backdrop, because the image is too small to fill this screen sharply.";
      } else {
        mode = "cover";
        reason =
          coverCrop > 0.02 ? `Filling the screen, cropping ${Math.round(coverCrop * 100)}% around the focal point.` : "Filling the screen.";
      }
  }

  if (mode === "stretch")
    return {
      mode,
      size: "100% 100%",
      position: "0 0",
      repeat: "no-repeat",
      letterbox: false,
      upscale: Math.max(W / w, H / h) * dpr,
      cropped: 0,
      reason,
      rect: FULL,
      box: null,
    };
  if (mode === "tile") {
    const tw = (w / dpr) * style.zoom,
      th = (h / dpr) * style.zoom;
    return {
      mode,
      size: `${tw}px ${th}px`,
      position: "0 0",
      repeat: "repeat",
      letterbox: false,
      upscale: style.zoom,
      cropped: 0,
      reason,
      rect: FULL,
      box: null,
    };
  }
  const base = mode === "cover" ? coverScale : mode === "contain" ? containScale : 1 / dpr;
  const s = base * style.zoom;
  const sw = w * s,
    sh = h * s;
  const ox = offset(W, sw, fx),
    oy = offset(H, sh, fy);
  const visW = Math.min(W, sw),
    visH = Math.min(H, sh);
  return {
    mode,
    size: `${sw}px ${sh}px`,
    position: `${ox}px ${oy}px`,
    repeat: "no-repeat",
    letterbox: sw < W - 1 || sh < H - 1,
    upscale: s * dpr,
    cropped: 1 - (visW * visH) / (sw * sh),
    reason,
    rect: { x: Math.max(0, -ox) / sw, y: Math.max(0, -oy) / sh, w: visW / sw, h: visH / sh },
    box: { x: ox, y: oy, w: sw, h: sh },
  };
}

/**
 * How strongly to dim (dark theme) or wash out (light theme) the image so text on glass stays
 * readable. Bright, busy images in the dark theme get more; calm, dark ones barely any.
 */
export function scrim(style: BackgroundStyle, meta: BackgroundMeta | undefined, dark: boolean): { color: string; alpha: number } {
  const color = dark ? "0, 0, 0" : "255, 255, 255";
  if (!style.auto_dim) return { color, alpha: style.dim / 100 };
  const luma = meta?.luma ?? 0.5;
  const busy = meta?.busy ?? 0.4;
  let a: number;
  if (dark) {
    const target = 0.3;
    a = luma > target ? (luma - target) / luma : 0;
    a = clamp(a + busy * 0.15, 0.08, 0.72);
  } else {
    const target = 0.72;
    a = luma < target ? (target - luma) / (1 - luma) : 0;
    a = clamp(a + busy * 0.1, 0.04, 0.6);
  }
  return { color, alpha: Math.round(a * 100) / 100 };
}

/** Natural size of an image URL (null until it has loaded, or if it fails). */
export function useImageSize(url: string | null): { w: number; h: number } | null | "error" {
  const [size, setSize] = useState<{ w: number; h: number } | null | "error">(null);
  useEffect(() => {
    setSize(null);
    if (!url) return;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => setSize({ w: img.naturalWidth || 1920, h: img.naturalHeight || 1080 });
    img.onerror = () => setSize("error");
    img.src = url;
    return () => {
      img.onload = img.onerror = null;
    };
  }, [url]);
  return size;
}

/** The window's size in CSS pixels, updated on resize and rotation. */
export function useViewport(): { w: number; h: number; dpr: number } {
  const read = () => ({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 });
  const [v, setV] = useState(read);
  useEffect(() => {
    let frame = 0;
    const fn = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setV(read()));
    };
    window.addEventListener("resize", fn);
    return () => {
      window.removeEventListener("resize", fn);
      cancelAnimationFrame(frame);
    };
  }, []);
  return v;
}

// --- the library ------------------------------------------------------------------------

let library: BackgroundImage[] | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function refreshBackgrounds(): Promise<void> {
  loading = api
    .get<BackgroundImage[]>("/backgrounds")
    .then((list) => {
      library = list;
      emit();
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** The hub library plus the user's own uploads; loads once, shared by every component. */
export function useBackgrounds(enabled = true): BackgroundImage[] | null {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => library,
  );
  useEffect(() => {
    if (enabled && library === null && !loading) refreshBackgrounds().catch(() => {});
  }, [enabled]);
  return list;
}

export function forgetBackgrounds() {
  library = null;
  emit();
}

// --- upload pipeline --------------------------------------------------------------------

const MAX_SIDE = 5120; // 5K displays; anything bigger is only bytes
const REENCODE_OVER = 4 * 1024 * 1024;

export interface PreparedUpload {
  name: string;
  width: number;
  height: number;
  data: string;
  thumb: string;
  meta: BackgroundMeta;
  /** Shown to the person: "Resized from 7952×5304" */
  note: string | null;
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

function canvasBlob(c: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob(
      (webp) => {
        if (webp && webp.type === "image/webp") return resolve(webp);
        c.toBlob((jpeg) => (jpeg ? resolve(jpeg) : reject(new Error("This browser couldn't encode the image."))), "image/jpeg", quality);
      },
      "image/webp",
      quality,
    );
  });
}

function draw(src: CanvasImageSource, w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

const hex = (r: number, g: number, b: number) =>
  "#" +
  [r, g, b]
    .map((v) =>
      Math.round(clamp(v, 0, 255))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");

/**
 * Measures a 64×64 copy of the image: average brightness, how busy it is (edge density), its
 * main colour (the strongest hue, not a muddy average) and a focal point (where the detail
 * and colour are, pulled a little towards the centre).
 */
export function analyse(src: CanvasImageSource): BackgroundMeta {
  const N = 64;
  const px = draw(src, N, N).getContext("2d")!.getImageData(0, 0, N, N).data;
  const L = new Float32Array(N * N);
  const sat = new Float32Array(N * N);
  let lumaSum = 0;
  const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  let mr = 0,
    mg = 0,
    mb = 0;
  for (let i = 0; i < N * N; i++) {
    const r = px[i * 4],
      g = px[i * 4 + 1],
      b = px[i * 4 + 2];
    const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    L[i] = l;
    lumaSum += l;
    mr += r;
    mg += g;
    mb += b;
    const max = Math.max(r, g, b),
      min = Math.min(r, g, b);
    const s = max === 0 ? 0 : (max - min) / max;
    sat[i] = s;
    if (max - min > 8) {
      let hue = 0;
      if (max === r) hue = ((g - b) / (max - min)) % 6;
      else if (max === g) hue = (b - r) / (max - min) + 2;
      else hue = (r - g) / (max - min) + 4;
      const k = Math.floor((((hue * 60 + 360) % 360) / 360) * 12) % 12;
      const wgt = s * (max / 255);
      buckets[k].w += wgt;
      buckets[k].r += r * wgt;
      buckets[k].g += g * wgt;
      buckets[k].b += b * wgt;
    }
  }
  const luma = lumaSum / (N * N);
  let edge = 0,
    sx = 0,
    sy = 0,
    sw = 0;
  for (let y = 1; y < N - 1; y++) {
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x;
      const gx = L[i + 1] - L[i - 1],
        gy = L[i + N] - L[i - N];
      const g = Math.sqrt(gx * gx + gy * gy);
      edge += g;
      const weight = g * (0.5 + sat[i]) + Math.abs(L[i] - luma) * 0.15;
      sx += x * weight;
      sy += y * weight;
      sw += weight;
    }
  }
  const busy = clamp((edge / ((N - 2) * (N - 2))) * 6, 0, 1);
  let fx = 50,
    fy = 50;
  if (sw > 0) {
    fx = clamp((sx / sw / (N - 1)) * 100 * 0.65 + 50 * 0.35, 8, 92);
    fy = clamp((sy / sw / (N - 1)) * 100 * 0.65 + 50 * 0.35, 8, 92);
  }
  const top = buckets.reduce((a, b) => (b.w > a.w ? b : a));
  const color = top.w > N * N * 0.02 ? hex(top.r / top.w, top.g / top.w, top.b / top.w) : hex(mr / (N * N), mg / (N * N), mb / (N * N));
  return {
    luma: Math.round(luma * 1000) / 1000,
    busy: Math.round(busy * 1000) / 1000,
    color,
    focus: [Math.round(fx * 10) / 10, Math.round(fy * 10) / 10],
  };
}

/**
 * Gets a picked or pasted file ready for upload: very large photos are downscaled to 5K and
 * re-encoded (WebP where the browser can), a small preview is made, and the image is analysed.
 * Animated GIFs are kept as they are.
 */
export async function prepareUpload(file: File): Promise<PreparedUpload> {
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.type)) throw new Error("Use a JPEG, PNG, WebP, GIF or AVIF image.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("That file couldn't be read as an image.");
  }
  const ow = bitmap.width,
    oh = bitmap.height;
  const meta: BackgroundMeta = { ...analyse(bitmap), original: [ow, oh] };
  let width = ow,
    height = oh,
    note: string | null = null;
  let data: Blob = file;
  const tooBig = Math.max(ow, oh) > MAX_SIDE;
  if (file.type !== "image/gif" && (tooBig || file.size > REENCODE_OVER)) {
    const k = tooBig ? MAX_SIDE / Math.max(ow, oh) : 1;
    width = Math.round(ow * k);
    height = Math.round(oh * k);
    const out = await canvasBlob(draw(bitmap, width, height), 0.9);
    if (out.size < file.size || tooBig) {
      data = out;
      const kb = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
      note = tooBig
        ? `Resized from ${ow}×${oh} to ${width}×${height} (${kb(out.size)}).`
        : `Compressed from ${kb(file.size)} to ${kb(out.size)}.`;
    } else {
      width = ow;
      height = oh;
    }
  }
  if (data.size > 15 * 1024 * 1024) throw new Error("That image is too large even after compressing (15 MB at most).");
  const tk = Math.min(1, 480 / Math.max(ow, oh));
  const thumb = await canvasBlob(draw(bitmap, ow * tk, oh * tk), 0.8);
  bitmap.close();
  const name = file.name.replace(/\.[a-z0-9]+$/i, "").slice(0, 120) || "Background";
  return { name, width, height, data: await blobToBase64(data), thumb: await blobToBase64(thumb), meta, note };
}

export async function uploadBackground(file: File, scope: "hub" | "personal"): Promise<{ image: BackgroundImage; note: string | null }> {
  const p = await prepareUpload(file);
  const image = await api.post<BackgroundImage>("/backgrounds", {
    name: p.name,
    scope,
    width: p.width,
    height: p.height,
    data: p.data,
    thumb: p.thumb,
    meta: p.meta,
  });
  await refreshBackgrounds().catch(() => {});
  return { image, note: p.note };
}

/** Tries to analyse an image URL (works only if the server allows cross-origin reads). */
export function analyseUrl(url: string): Promise<BackgroundMeta | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        resolve(analyse(img));
      } catch {
        resolve(null); // tainted canvas: no CORS
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
