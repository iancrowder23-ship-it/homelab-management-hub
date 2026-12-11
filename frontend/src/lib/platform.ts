// Platform detection for keyboard shortcut hints: ⌘ on macOS and iPadOS, Ctrl elsewhere.
// This is the only file that may spell out the Mac modifier symbols; everything else asks
// keyLabels() or renders <Kbd>.

interface UAData {
  platform?: string;
}

function detectApple(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: UAData }).userAgentData?.platform;
  const platform = uaPlatform || navigator.platform || "";
  if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
  // iPadOS reports itself as a Mac with touch.
  return /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
}

/** True on macOS, iOS and iPadOS: shortcuts use ⌘ (metaKey) there and Ctrl everywhere else. */
export const IS_APPLE = detectApple();

const APPLE_KEYS: Record<string, string> = { mod: "⌘", shift: "⇧", alt: "⌥", ctrl: "⌃", enter: "↩", escape: "Esc" };
const OTHER_KEYS: Record<string, string> = { mod: "Ctrl", shift: "Shift", alt: "Alt", ctrl: "Ctrl", enter: "Enter", escape: "Esc" };

/**
 * The keys of a shortcut as they should be shown on this platform. A combo is keys joined by
 * `+` (`mod+k`, `mod+s`); a space separates the steps of a sequence (`g s`).
 * Returns one entry per step; each step is the text of one key cap.
 */
export function keyLabels(combo: string, apple = IS_APPLE): string[] {
  const names = apple ? APPLE_KEYS : OTHER_KEYS;
  return combo.split(" ").map((step) => {
    const parts = step.split("+").map((k) => names[k] ?? (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1)));
    // Apple style runs modifiers together (⌘K); elsewhere keys are spaced (Ctrl K).
    return parts.join(apple ? "" : " ");
  });
}

/** The modifier key's name, for sentences such as "Ctrl-click opens a new tab". */
export const MOD_NAME = IS_APPLE ? "Cmd" : "Ctrl";
