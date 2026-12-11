import type { CSSProperties, InputHTMLAttributes } from "react";

/**
 * A slider drawn in the hub's style: an accent-filled track and a round thumb. Takes the same
 * props as <input type="range">; --pct tells the CSS how much of the track to fill.
 */
export function Range(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const min = Number(props.min ?? 0);
  const max = Number(props.max ?? 100);
  const value = Number(props.value ?? min);
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  return (
    <input
      {...props}
      type="range"
      className={`range ${props.className ?? ""}`}
      style={{ ...props.style, "--pct": `${pct}%` } as CSSProperties}
    />
  );
}
