import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { formatBytes, formatValue } from "../lib/format";

export interface TrafficPoint {
  ts: string;
  requests: number;
  cached?: number;
  bytes?: number;
  threats?: number;
}

const H = 180;
const PAD = { l: 44, r: 10, t: 10, b: 22 };

function label(ts: string, hourly: boolean): string {
  const d = new Date(hourly ? ts : `${ts}T00:00:00`);
  if (isNaN(d.getTime())) return ts;
  return hourly
    ? d.toLocaleTimeString(undefined, { hour: "numeric" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v) ?? v;
}

/** Requests over time: one area in the accent colour, a recessive grid, and a crosshair with a
 *  tooltip (requests, cached, bandwidth, threats) on hover. Hourly for 24 hours, daily otherwise. */
export function TrafficChart({ series, hourly }: { series: TrafficPoint[]; hourly: boolean }) {
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const gradId = useId();
  // Drawn at the container's real width, so the axis text stays its real size.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  if (!series.length)
    return (
      <div ref={box} className="subtle cf-chart-empty">
        No traffic in this range.
      </div>
    );
  const max = niceMax(Math.max(...series.map((p) => p.requests)));
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const x = (i: number) => PAD.l + (series.length === 1 ? iw / 2 : (i / (series.length - 1)) * iw);
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  const line = series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.requests).toFixed(1)}`).join("");
  const area = `${line}L${x(series.length - 1).toFixed(1)},${PAD.t + ih}L${x(0).toFixed(1)},${PAD.t + ih}Z`;
  const ticks = [0, 0.5, 1].map((f) => f * max);
  const every = Math.max(1, Math.ceil(series.length / Math.max(2, Math.floor(W / 110))));

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((e.clientX - box.left) / box.width) * W;
    const i = Math.round(((px - PAD.l) / iw) * (series.length - 1));
    setHover(Math.min(series.length - 1, Math.max(0, i)));
  };
  const h = hover !== null ? series[hover] : null;

  return (
    <div className="cf-chart" ref={box}>
      <svg
        ref={ref}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Requests over time"
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--accent)" stopOpacity="0.32" />
            <stop offset="1" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line className="cf-grid" x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} />
            <text className="cf-axis" x={PAD.l - 6} y={y(t) + 4} textAnchor="end">
              {formatValue(t, "number")}
            </text>
          </g>
        ))}
        {series.map((p, i) =>
          i % every === 0 ? (
            <text key={p.ts} className="cf-axis" x={x(i)} y={H - 6} textAnchor="middle">
              {label(p.ts, hourly)}
            </text>
          ) : null,
        )}
        <path d={area} fill={`url(#${gradId})`} />
        <path d={line} className="cf-line" vectorEffect="non-scaling-stroke" />
        {h && hover !== null && (
          <>
            <line className="cf-cross" x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={PAD.t + ih} vectorEffect="non-scaling-stroke" />
            <circle className="cf-point" cx={x(hover)} cy={y(h.requests)} r={4} vectorEffect="non-scaling-stroke" />
          </>
        )}
      </svg>
      {h && hover !== null && (
        <div
          className="cf-tip glass"
          style={{
            left: `${(x(hover) / W) * 100}%`,
            transform: x(hover) > W * 0.6 ? "translateX(calc(-100% - 12px))" : "translateX(12px)",
          }}
        >
          <div className="strong">
            {hourly ? new Date(h.ts).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : label(h.ts, false)}
          </div>
          <div>{h.requests.toLocaleString()} requests</div>
          {h.cached !== undefined && <div className="subtle">{h.cached.toLocaleString()} cached</div>}
          {h.bytes !== undefined && <div className="subtle">{formatBytes(h.bytes)}</div>}
          {!!h.threats && <div className="subtle">{h.threats.toLocaleString()} threats</div>}
        </div>
      )}
    </div>
  );
}

/** A tiny line of requests for a zone card. */
export function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(1)},${(28 - (v / max) * 26).toFixed(1)}`).join(" ");
  return (
    <svg className="cf-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Horizontal bars for a small ranked list (countries, status classes). */
export function BarList({ rows, fmt = "number" }: { rows: { label: string; value: number; tone?: string }[]; fmt?: string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <ul className="cf-bars">
      {rows.map((r) => (
        <li key={r.label} title={`${r.label}: ${r.value.toLocaleString()}`}>
          <span className="cf-bar-label">{r.label}</span>
          <span className="cf-bar-track">
            <span className={`cf-bar ${r.tone ?? ""}`} style={{ width: `${Math.max(1, (r.value / max) * 100)}%` }} />
          </span>
          <span className="cf-bar-value">{formatValue(r.value, fmt)}</span>
        </li>
      ))}
    </ul>
  );
}
