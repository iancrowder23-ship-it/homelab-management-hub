import { useEffect, useRef, useState } from "react";
import { WifiOff } from "lucide-react";
import { checkConnection } from "../lib/api";
import { useServices } from "../lib/services";

/**
 * A thin banner while the API isn't answering (the hub restarting, Wi-Fi gone, Tailscale off).
 * It retries on its own with a growing delay, and clears itself when the hub is back.
 */
export default function ConnectionBanner() {
  const [offline, setOffline] = useState(false);
  const [wait, setWait] = useState(0);
  const delay = useRef(3);
  const { reload } = useServices();

  useEffect(() => {
    const down = () => setOffline(true);
    const up = () => setOffline(false);
    window.addEventListener("hub:offline", down);
    window.addEventListener("hub:online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("hub:offline", down);
      window.removeEventListener("hub:online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  useEffect(() => {
    if (!offline) {
      delay.current = 3;
      return;
    }
    setWait(delay.current);
    const t = setInterval(() => setWait((w) => Math.max(0, w - 1)), 1000);
    return () => clearInterval(t);
  }, [offline]);

  useEffect(() => {
    if (!offline || wait > 0) return;
    checkConnection().then((ok) => {
      if (ok) {
        reload().catch(() => {});
        return;
      }
      delay.current = Math.min(30, Math.round(delay.current * 1.6));
      setWait(delay.current);
    });
  }, [offline, wait, reload]);

  if (!offline) return null;
  return (
    <div className="conn-banner" role="status">
      <WifiOff />
      <span className="grow">Can't reach the hub. {wait > 0 ? `Trying again in ${wait}s.` : "Trying again…"}</span>
      <button className="ghost sm" onClick={() => setWait(0)} disabled={wait === 0}>
        Retry now
      </button>
    </div>
  );
}
