export function formatBytes(n: number, perSec = false): string {
  if (!isFinite(n)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${formatNumber(n, n >= 100 || i === 0 ? 0 : 1)} ${units[i]}${perSec ? "/s" : ""}`;
}

export function formatDuration(seconds: number): string {
  if (!seconds || seconds < 0) return "–";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatValue(value: unknown, fmt: string): string {
  if (value === null || value === undefined || value === "") return "–";
  if (typeof value !== "number") return String(value);
  switch (fmt) {
    case "bytes":
      return formatBytes(value);
    case "bytes_per_sec":
      return formatBytes(value, true);
    case "percent":
      return `${formatNumber(value, value < 10 ? 1 : 0)}%`;
    case "ratio": // 0..1
      return `${formatNumber(value * 100, value < 1 ? 1 : 0)}%`;
    case "duration_s":
      return formatDuration(value);
    default:
      return value >= 10000 ? Intl.NumberFormat(undefined, { notation: "compact" }).format(value) : value.toLocaleString();
  }
}

/** A number in the browser's locale, with exactly `digits` decimals. */
export function formatNumber(n: number, digits = 0): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** A date (and time) in the browser's locale. */
export function formatDateTime(iso: string | number | Date, dateOnly = false): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return dateOnly ? d.toLocaleDateString() : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "5m ago" ("in 3d" for future times). Pass `now` from useNow() so labels keep moving. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const raw = Math.round((now - new Date(iso).getTime()) / 1000);
  if (raw < -5) {
    const f = -raw;
    if (f < 3600) return `in ${Math.max(1, Math.round(f / 60))}m`;
    if (f < 86400) return `in ${Math.round(f / 3600)}h`;
    return `in ${Math.round(f / 86400)}d`;
  }
  const s = Math.max(0, raw);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const pct = (used?: number, max?: number) => (used && max ? Math.min(100, (used / max) * 100) : 0);

/** This browser's time zone, e.g. "America/Boise". */
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
