import { keyLabels } from "../lib/platform";

/** A keyboard shortcut in this platform's spelling: `mod+k` shows Cmd K on a Mac (as the symbol) and Ctrl K elsewhere. */
export function Kbd({ combo, className = "" }: { combo: string; className?: string }) {
  const steps = keyLabels(combo);
  return (
    <span className={`kbd-group ${className}`} aria-label={steps.join(" then ")}>
      {steps.map((s, i) => (
        <kbd key={i} className="kbd" aria-hidden>
          {s}
        </kbd>
      ))}
    </span>
  );
}
