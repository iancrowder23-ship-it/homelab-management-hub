# Changelog

Images are published to GHCR on every push to `main`, tagged `latest` and with the short
commit SHA. See the README's **Updating** section for how to upgrade a running hub.

## 2026-12-10 — Services as full sites (roadmap Phase 2)

### Added
- **Service sites have tabs:** Overview · Docs · Vault · Monitors · Infrastructure ·
  Activity · Settings, each with its own address (`/services/<slug>/monitors`, …). Vault and
  Settings are for editors and admins.
- **Overview:** status with **uptime over 24 h, 7 d and 30 d**, quick actions (open the app,
  check all monitors now, maintenance, the guest's start/shut down/reboot), widgets, notes,
  links, pinned credentials and details.
- **Several links per service** (Web UI, Admin, API docs…). The first one is what the card's
  ↗ button opens.
- **Connection info:** host, IP, ports and copy-ready commands (`ssh root@…`,
  `docker compose … logs -f`) with copy buttons on the Infrastructure tab.
- **Maintenance mode:** an editor switches it on with an optional end time and reason.
  Monitors keep running but don't alert, cards show a maintenance badge and the site a
  banner. It ends by itself at the end time; if the service is still down then, you're
  alerted.
- **Dependencies:** "runs on" and "depends on" between services. A service whose dependency
  is down shows as **degraded** ("Degraded, because the NAS is down") instead of a plain dot,
  and counts under "Needs attention".
- **Activity tab:** one timeline of edits, vault changes and reveals, doc edits, power
  actions, consoles, backups, monitor outages and recoveries, maintenance, and the guest's
  Proxmox tasks, with filters. Viewers don't see vault entries.
- **Owner and lifecycle:** owner (a hub user), version, last-updated date and a "how to
  update" note.
- **Service templates:** Add service → From template for 31 common apps (the *arrs,
  Jellyfin, Plex, Pi-hole, Home Assistant, Immich…). A template adds the icon, a widget of
  the right type (add its API key afterwards), an HTTP monitor on the usual port and a
  runbook doc.
- **Pin vault items to Overview:** name and username are shown with a copy button; copying is
  audited like a reveal (`vault.copy`).

### Changed
- Editing a service moved from a pop-up to the site's **Settings** tab, with delete in a
  danger zone at the bottom. The Services page's edit dialog uses the same form.
- Monitor history is kept for **31 days** instead of 7, so 30-day uptime can be worked out.
  The database grows accordingly (about 1,500 rows per monitor per day at the default 60 s
  interval).
- Doc changes are now written to the audit log, and Proxmox actions on a linked guest are
  attached to its service.
- Search also matches a service's host.

### Upgrading
- Pull and restart as usual. Migration `0003` runs on start: it adds the new columns and the
  `service_dependencies` table, turns each service's URL into its first link, and attaches
  existing service and vault audit entries to their services so Activity starts with some
  history. Backups made before this version still restore.

## 2026-12-10 — Navigation and the Services page (roadmap Phase 1)

### Changed
- **The dashboard is now the Services page** at `/services`, and it's the landing page.
  Clicking a card opens the service's site; a separate ↗ button opens the app itself.
  Middle-click and ⌘/Ctrl-click open a new tab.
- **New addresses:** service sites are `/services/<slug>` (with `/docs` and `/vault` tabs),
  and Monitors is now **Status** at `/status`. Old `/`, `/s/<slug>?tab=…` and `/monitors`
  links and bookmarks redirect, and notifications link to the new addresses.
- **Sidebar:** Search · Services · Status · Vault · Proxmox · your pinned services ·
  Settings. The lone "Infrastructure" heading is gone. The phone tab bar is
  Services · Status · Search.
- Groups are added, edited and deleted in proper dialogs instead of browser pop-ups, and
  reordered by dragging (the up/down buttons are gone). Column count moved into the group
  dialog. Deleting a service or a widget asks in an in-app dialog too.
- The service form's "Show on dashboard" is now **Hide from Services list** (same setting,
  inverted label).
- Quick search shows where each result lives (`Sonarr › Docs`, `Proxmox`, `Page`), and a
  Proxmox guest opens its linked service, or the Proxmox page filtered to that guest.
- The Proxmox page keeps its view and filter in the URL through the app's router.

### Added
- **Pinned services:** star a service (on its card, its page or in the service form) to
  keep it in your sidebar with its status dot. Pins are per user.
- **Services toolbar:** filter box, tag and group filters, a **Needs attention** toggle
  (down or warn only), manual / name / status sorting, and grid or compact list view. The
  view and sort are remembered per user; filters are kept in the URL.
- **Status summary** at the top of Services (`14 up · 1 warn · 1 down`); click a part to
  filter by it.
- **Collapsible groups with icons.** Editors set a group's icon and whether it starts
  collapsed; each person's own collapsed/expanded choice is remembered.
- **Header widgets** (clock, search, markdown…) are a strip at the top of Services that each
  person can hide.
- **Breadcrumbs** on service sites and consoles, e.g. `Services › Media › Sonarr › Docs`.
- A placeholder **Vault** page (editors and admins) that links to each service's Vault tab
  until the full vault page arrives.
- The empty Status page mentions ping checks.

### Upgrading
- Nothing to do: there is no database migration. Per-user choices are stored in the
  existing `users.preferences` column.

## 2026-12-10

### Added
- **Notifications**: ntfy, Gotify, Discord, Slack/Mattermost, Telegram, generic webhook and
  email (SMTP) channels in Settings → Notifications. Each channel chooses its events:
  monitor down / degraded / recovered, security events and Proxmox actions. Channel
  secrets are encrypted at rest; each channel has a **Test** button and shows its last
  error.
- **Monitor alerting**: an alert fires after *N* consecutive failures (default 2, set per
  monitor) and a recovery message only follows a sent alert. Monitors can be muted.
- **Ping (ICMP) monitors** with packet loss and average latency (`count`, `warn_ms`),
  running as the non-root API user.
- **Proxmox Storage, Backups and Tasks views**, live task logs, and **Back up now**
  (vzdump: snapshot / suspend / stop, zstd) on guests and service pages.
- **Graphical VM console (noVNC)** with Ctrl+Alt+Del and fullscreen; the serial (xterm.js)
  console is still one click away. The Proxmox ticket stays on the hub.
- **18 widget integrations** (44 types in total): qBittorrent, Transmission, UniFi
  Network, Traefik, Gluetun, Uptime Kuma, Healthchecks.io, Prometheus, Glances, Scrutiny,
  changedetection.io, Proxmox Backup Server, TrueNAS, Nextcloud, Syncthing, Paperless-ngx,
  Frigate, Miniflux.
- **Widget engine**: `*` wildcards and negative indexes in paths; `avg`, `sum`,
  `count_where` on objects, `first_where`; POST requests with JSON bodies; `ratio` format;
  qBittorrent, Transmission and UniFi login flows.
- **Hub backup and restore** in Settings → Backup: a gzipped JSON snapshot of the database
  (monitor history optional). Restoring a backup made under an older recovery key asks
  for that key and re-encrypts everything under the current one.
- **Recovery key rotation** in Settings → Account: re-encrypts every stored secret in one
  transaction; an interrupted rotation is finished on the next start.
- New audit events: hub backup download/restore, key rotation, Proxmox backups,
  notification channel changes.

### Changed
- `docker-compose.yml`: the `api` container sets `net.ipv4.ping_group_range` to
  `0 65535` (for ping monitors) and mounts the `secrets` volume read-write (for key
  rotation). **Existing installs must download the new compose file** — pulling images
  alone is not enough.
- Database migration `0002` (notification channels, monitor alert state) runs
  automatically on start.
- Starting backups from the hub needs two more Proxmox privileges: `VM.Backup` and
  `Datastore.AllocateSpace`.
- The frontend builds for ES2022 (current Chrome, Firefox, Edge; Safari 15+).
- nginx accepts uploads up to 64 MB (for restores).

### Fixed
- Status dots were invisible in table cells.
- Dialogs opened inside glass panels were clipped; they now render above the page.
- `api` failed to start in an unprivileged LXC (`failed to write sysctl
  net.ipv4.ping_group_range ... invalid argument`): the range is now `0 65535`, which an
  unprivileged LXC maps.
