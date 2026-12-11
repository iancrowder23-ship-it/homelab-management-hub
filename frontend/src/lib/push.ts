// App notifications (Web Push): this browser subscribes with the hub's VAPID key and the
// subscription is stored as a personal "webpush" channel. Needs HTTPS (or localhost).
import { api } from "./api";

const keyBytes = (b64url: string): Uint8Array<ArrayBuffer> => {
  const b64 = b64url
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** Why this browser can't get app notifications, or null when it can. */
export function pushUnavailable(): string | null {
  if (!window.isSecureContext) return "App notifications need the hub opened over HTTPS (for example with tailscale serve).";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window))
    return "This browser can't receive app notifications. On an iPhone or iPad, add the hub to the home screen first.";
  return null;
}

/** Asks for permission and subscribes; returns the subscription as JSON for the channel. */
export async function subscribePush(): Promise<string> {
  const why = pushUnavailable();
  if (why) throw new Error(why);
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  if ((await Notification.requestPermission()) !== "granted")
    throw new Error("Notifications are blocked for this site in the browser's settings.");
  const { public_key } = await api.get<{ public_key: string }>("/notifications/push-key");
  const existing = await reg.pushManager.getSubscription();
  if (existing) await existing.unsubscribe(); // the hub's key may have changed (restore from backup)
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(public_key) });
  return JSON.stringify(sub.toJSON());
}

/** "Firefox on Android": a default name for this device's channel. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const system = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return system ? `${browser} on ${system}` : browser;
}
