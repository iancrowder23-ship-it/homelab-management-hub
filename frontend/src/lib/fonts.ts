// Self-hosted fonts (Fontsource packages, bundled at build time, no CDN). Inter and JetBrains
// Mono load up front; the others are fetched only when someone picks them.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import type { FontId } from "./look";

const loaders: Partial<Record<FontId, () => Promise<unknown>>> = {
  geist: () => import("@fontsource-variable/geist"),
  plex: () => import("@fontsource-variable/ibm-plex-sans"),
  atkinson: () => import("@fontsource-variable/atkinson-hyperlegible-next"),
};

const loaded = new Set<FontId>(["inter", "system"]);

export function loadFont(id: FontId): Promise<void> {
  if (loaded.has(id) || !loaders[id]) return Promise.resolve();
  loaded.add(id);
  return loaders[id]!()
    .then(() => undefined)
    .catch(() => {
      loaded.delete(id);
    });
}
