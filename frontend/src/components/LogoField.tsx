import { useEffect, useId, useState } from "react";
import { Globe } from "lucide-react";
import { api, type LogoDetection } from "../lib/api";
import { ServiceIcon, errMsg } from "./common";

export interface LogoHints {
  name: string;
  urls: string[];
  host: string | null;
  ports: number[];
  widget_types: string[];
  description: string | null;
}

const SOURCE_WORDS: Record<string, string> = {
  widget: "its widget",
  name: "the name",
  host: "the address",
  port: "the port",
  description: "the description",
  page: "the site's title",
  favicon: "the site's own icon",
};

/**
 * The service form's logo: detected automatically from the service's details (like
 * gethomepage's icons, but picked for you), or chosen by hand from dashboard-icons.
 */
export default function LogoField({
  icon,
  auto,
  hints,
  onChange,
}: {
  icon: string;
  auto: boolean;
  hints: LogoHints;
  onChange: (icon: string, auto: boolean) => void;
}) {
  const listId = useId();
  const [found, setFound] = useState<LogoDetection | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const key = JSON.stringify(hints);

  // Auto: re-detect (offline, quick) as the details change.
  useEffect(() => {
    if (!auto || !hints.name.trim()) return;
    const t = setTimeout(() => {
      api
        .post<LogoDetection>("/icons/detect", hints)
        .then((r) => {
          setFound(r);
          // Keep a logo found earlier (such as the site's favicon) when nothing matches by name.
          if (r.icon && r.icon !== icon) onChange(r.icon, true);
          else if (!r.icon && icon && !icon.startsWith("/")) onChange("", true);
        })
        .catch(() => {});
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hints are compared by value
  }, [auto, key]);

  // Manual: suggest dashboard-icons names as you type.
  useEffect(() => {
    if (auto || !icon.trim() || /[/:]/.test(icon)) return setSuggestions([]);
    const t = setTimeout(() => {
      api
        .get<{ results: string[] }>(`/icons/search?q=${encodeURIComponent(icon.trim())}`)
        .then((r) => setSuggestions(r.results))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(t);
  }, [auto, icon]);

  const askSite = async () => {
    setProbing(true);
    setProbeError(null);
    try {
      const r = await api.post<LogoDetection>("/icons/detect", { ...hints, probe: true });
      setFound(r);
      if (r.icon) onChange(r.icon, true);
      else setProbeError("The site didn't answer with a logo.");
    } catch (e) {
      setProbeError(errMsg(e));
    } finally {
      setProbing(false);
    }
  };

  let help: string;
  if (!auto) help = "Names come from dashboard-icons (e.g. plex, jellyfin, proxmox, pi-hole), or paste an image URL.";
  else if (found?.icon && found.source)
    help = `Official logo, detected from ${SOURCE_WORDS[found.source] ?? found.source}${found.matched && found.source !== "favicon" ? ` (“${found.matched}”)` : ""}.`;
  else if (icon) help = "Detected automatically.";
  else if (!hints.name.trim()) help = "Give the service a name and its logo is found for you.";
  else
    help = hints.urls.length
      ? "No known logo yet. When you save, the hub also asks the site itself."
      : "No known logo yet. Add a link and the hub can ask the site.";

  return (
    <div className="field logo-field">
      <span>Logo</span>
      <div className="row">
        <ServiceIcon icon={icon || null} name={hints.name || "?"} />
        <input
          value={icon}
          list={listId}
          disabled={auto}
          aria-label="Logo name or image URL"
          onChange={(e) => onChange(e.target.value, false)}
          placeholder={auto ? "Picked automatically" : "sonarr — or an image URL"}
        />
        {auto && hints.urls.length > 0 && !found?.icon && (
          <button type="button" className="ghost" onClick={askSite} disabled={probing} data-tip="Check the site's title and favicon">
            <Globe /> {probing ? "Checking…" : "Ask the site"}
          </button>
        )}
      </div>
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <label className="check">
        <input type="checkbox" checked={auto} onChange={(e) => onChange(e.target.checked ? "" : icon, e.target.checked)} />
        Find the official logo automatically
      </label>
      {auto && found && found.candidates.length > 1 && (
        <div className="logo-options" role="group" aria-label="Other matches">
          {found.candidates.map((c) => (
            <button
              type="button"
              key={c}
              className={`ghost icon ${c === icon ? "selected" : ""}`}
              aria-label={`Use ${c}`}
              data-tip={c}
              onClick={() => onChange(c, false)}
            >
              <ServiceIcon icon={c} name={c} />
            </button>
          ))}
        </div>
      )}
      <span className="field-help">{probeError ?? help}</span>
    </div>
  );
}
