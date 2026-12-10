# Changelog

Images are published to GHCR on every push to `main`, tagged `latest` and with the short
commit SHA. See the README's **Updating** section for how to upgrade a running hub.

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
