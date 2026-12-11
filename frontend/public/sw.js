/* global self, URL */
// Service worker for app notifications (Settings → Account → "This device"). It only shows
// pushes from the hub and opens the hub when one is tapped; it caches nothing.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Homelab Hub", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Homelab Hub";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: data.url || "/" },
      requireInteraction: data.severity === "bad",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin);
  if (target.origin !== self.location.origin) return; // only ever open the hub itself
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const open = wins.find((w) => new URL(w.url).origin === target.origin);
      if (open) return open.focus().then((w) => (w && "navigate" in w ? w.navigate(target.href) : undefined));
      return self.clients.openWindow(target.href);
    }),
  );
});
