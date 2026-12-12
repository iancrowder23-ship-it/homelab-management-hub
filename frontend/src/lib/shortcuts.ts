// Keyboard shortcuts: one window listener and a registry, so pages can add shortcuts with
// useShortcut() and the help sheet (`?`) can list them.
import { useEffect, useRef } from "react";
import { IS_APPLE } from "./platform";

export interface ShortcutInfo {
  combo: string;
  label: string;
  /** Where it works, for the help sheet. */
  scope: string;
}

/** Every shortcut in the app, for the help sheet. Keep this in step with useShortcut() calls. */
export const SHORTCUTS: ShortcutInfo[] = [
  { combo: "mod+k", label: "Search and run actions", scope: "Anywhere" },
  { combo: "/", label: "Search", scope: "Anywhere" },
  { combo: "?", label: "Show these shortcuts", scope: "Anywhere" },
  { combo: "g s", label: "Go to Services", scope: "Anywhere" },
  { combo: "g d", label: "Go to Documents", scope: "Anywhere" },
  { combo: "g t", label: "Go to Status", scope: "Anywhere" },
  { combo: "g p", label: "Go to Proxmox", scope: "Anywhere" },
  { combo: "g v", label: "Go to Passwords", scope: "Anywhere (editors)" },
  { combo: "g n", label: "Go to Network", scope: "Anywhere" },
  { combo: ",", label: "Open Settings", scope: "Anywhere" },
  { combo: "e", label: "Edit (layout, service settings or the open doc)", scope: "Services, a service, Docs" },
  { combo: "mod+s", label: "Save the doc you are editing", scope: "Docs" },
  { combo: "escape", label: "Close a dialog, menu or search", scope: "Anywhere" },
];

interface Entry {
  combo: string;
  handler: (e: KeyboardEvent) => void;
  allowInInputs: boolean;
}

const entries: Entry[] = [];
let pending: { key: string; until: number } | null = null;

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable || !!el.closest?.(".xterm, .vnc-screen");
}

function matchesStep(step: string, e: KeyboardEvent): boolean {
  const parts = step.split("+");
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const mod = IS_APPLE ? e.metaKey : e.ctrlKey;
  if (mods.has("mod") !== mod) return false;
  if (!mods.has("mod") && (e.metaKey || e.ctrlKey)) return false;
  if (mods.has("alt") !== e.altKey) return false;
  // Shifted characters such as "?" already carry the shift.
  if (mods.has("shift") && !e.shiftKey) return false;
  return e.key.toLowerCase() === key.toLowerCase() || (key === "escape" && e.key === "Escape");
}

function onKeyDown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return;
  const editable = isEditable(e.target);
  const now = Date.now();
  const prefix = pending && pending.until > now ? pending.key : null;
  pending = null;
  // Newest registrations win, so a dialog's shortcut beats the page underneath it.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const steps = entry.combo.split(" ");
    const hasMod = steps[0].includes("mod+");
    if (editable && !entry.allowInInputs && !hasMod && entry.combo !== "escape") continue;
    if (steps.length === 2) {
      if (prefix === steps[0] && matchesStep(steps[1], e)) {
        e.preventDefault();
        entry.handler(e);
        return;
      }
    } else if (matchesStep(steps[0], e)) {
      e.preventDefault();
      entry.handler(e);
      return;
    }
  }
  // Remember the first key of a sequence (`g` then `s`) for a second.
  if (!editable && !e.metaKey && !e.ctrlKey && !e.altKey && entries.some((x) => x.combo.startsWith(`${e.key.toLowerCase()} `))) {
    pending = { key: e.key.toLowerCase(), until: now + 1200 };
  }
}

let listening = false;

/**
 * Calls `handler` when the shortcut is pressed. `combo` is `mod+k` (Cmd on Apple devices, Ctrl
 * elsewhere), a single key such as `e` or `?`, `escape`, or a two-key sequence such as `g s`.
 * Plain keys are ignored while typing in a field unless `allowInInputs` is set; `mod+` combos
 * always work.
 */
export function useShortcut(combo: string, handler: (e: KeyboardEvent) => void, opts: { enabled?: boolean; allowInInputs?: boolean } = {}) {
  const ref = useRef(handler);
  ref.current = handler;
  const { enabled = true, allowInInputs = false } = opts;
  useEffect(() => {
    if (!enabled) return;
    if (!listening) {
      window.addEventListener("keydown", onKeyDown);
      listening = true;
    }
    const entry: Entry = { combo, handler: (e) => ref.current(e), allowInInputs };
    entries.push(entry);
    return () => {
      const i = entries.indexOf(entry);
      if (i >= 0) entries.splice(i, 1);
    };
  }, [combo, enabled, allowInInputs]);
}
