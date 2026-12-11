// The browser tab: `Sonarr · Homelab Hub`, with `(2)` in front and a red badge on the favicon
// while monitors are down.
import { useEffect } from "react";

const state = { hub: "Homelab Hub", page: [] as string[], down: 0 };

function apply() {
  const parts = [...state.page.filter(Boolean), state.hub];
  document.title = `${state.down > 0 ? `(${state.down}) ` : ""}${parts.join(" · ")}`;
}

/** The hub's name from Appearance settings. */
export function setHubTitle(title: string) {
  state.hub = title || "Homelab Hub";
  apply();
}

/** Names the current page in the tab title; the most specific part first (`Docs`, `Sonarr`). */
export function usePageTitle(...parts: (string | null | undefined)[]) {
  const key = parts.join("\u0000");
  useEffect(() => {
    state.page = parts.filter((p): p is string => !!p);
    apply();
    return () => {
      state.page = [];
      apply();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

let baseIcon: HTMLImageElement | null = null;
let shownDown = -1;

/** Sets the down count shown in the title and as a badge on the favicon. */
export function setDownCount(down: number) {
  state.down = down;
  apply();
  if (down === shownDown) return;
  shownDown = down;
  const link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
  if (!link) return;
  if (down === 0) {
    link.type = "image/svg+xml";
    link.href = "/favicon.svg";
    return;
  }
  const draw = () => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const ctx = c.getContext("2d");
    if (!ctx || !baseIcon) return;
    ctx.drawImage(baseIcon, 0, 0, 64, 64);
    ctx.beginPath();
    ctx.arc(48, 16, 15, 0, Math.PI * 2);
    ctx.fillStyle = "#ff3b30";
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    if (shownDown !== down) return;
    link.type = "image/png";
    link.href = c.toDataURL("image/png");
  };
  if (baseIcon?.complete) draw();
  else {
    baseIcon = new Image();
    baseIcon.onload = draw;
    baseIcon.src = "/favicon.svg";
  }
}
