# Changelog

Images are published to GHCR on every push to `main`, tagged `latest` and with the short
commit SHA. See the README's **Updating** section for how to upgrade a running hub.

## 2026-12-12 — Turn off 2FA for one account

### Added
- **Require 2FA** switch per user (Settings → Users → edit a user). Turn it off and that
  viewer or editor signs in with just their password: no code, no authenticator setup. Good
  for family accounts that only look at the dashboard. The Users list shows *Not required*.
- Turning it off or back on is audited (`user.totp_exempted` / `user.totp_required`) and sent
  to notification channels subscribed to security events.

### Changed
- Admins always need 2FA: the switch is greyed out for them, and making an exempt user an
  admin turns the requirement back on. Turning it back on signs that user out, and their next
  sign-in asks for a code (or to set up their authenticator if they never did). Any 2FA they
  already set up is kept while it's off.

### Upgrade
- Database migration `0013` runs by itself on start. Every existing account keeps requiring 2FA.

## 2026-12-12 — Documents and Passwords with tags

### Added
- **Documents** in the sidebar: every doc in one place, apart from the services. Write a doc
  once, tag it (for example `docker`), and it shows on the Docs tab of every service tagged
  `docker`, under *From tags*. Tag or untag a service and its docs follow. Filter by tag,
  service or text; `g d` jumps there. A doc can still be written for one service, and can be
  moved between a service and the library.
- **Passwords** (the Vault page, renamed in the sidebar) get tags too: a password tagged
  `docker` shows on the Vault tab of every docker service, marked *via docker*. Filter by tag.
- **Link passwords to a document**: the logins a runbook needs show under it, with reveal and
  copy (audited as always). Editors only; viewers still can't see the vault.
- `[[Doc title]]` links to a library document.

### Changed
- Existing docs and passwords stay where they are and work as before. Deleting a service now
  keeps its tagged docs (they move to the library); untagged ones are deleted as before.

### Upgrade
- Database migration `0012` runs by itself on start.

## 2026-12-11 — Phase 7: filling the gaps

### Added
- **Backup coverage** (Proxmox › Backups): every guest's newest backup, guests that were never
  backed up or whose backup is too old (8 days by default), guests outside every backup job,
  and failed backup tasks. A *Health* notification goes out when one fails.
- **Nodes view** (Proxmox › Nodes): CPU model, load, RAM, swap, root disk, versions, kernel,
  subscription, and warnings such as the enterprise repository being on without a subscription.
  Disks with SMART state and wear, and ZFS pools with their state, scrub and fill (warns above
  80%). Read only: the hub never changes disks, pools or packages.
- **Updates page**: which containers (from Docker or Portainer widgets) run an older image than
  their registry tag, checked twice a day, plus each Proxmox host's upgradable packages.
- **Recurring maintenance windows** (Settings › Notifications), for the whole hub or some
  services, with a banner while one is open.
- **Heartbeat monitors**: a check-in URL for cron jobs and backup scripts; down when the job
  reports a failure or doesn't check in on time.
- **Incidents** (Status › Incidents and each service's Activity tab): opened and resolved by
  monitors, or logged by hand, with cause and Markdown notes.
- **Your own notifications** (Settings › Account): personal channels for any role, limited to
  the events your role can see, with a service filter, quiet hours (down alerts can still come
  through) and a daily summary. Hub channels get the same options.
- **App notifications** on phones and computers (Web Push), from Settings › Account › *Turn on
  app notifications for this device*. Needs the hub opened over HTTPS (for example with
  `tailscale serve`); on iPhone, add the hub to the home screen first.
- **New container wizard** (Proxmox › New container): template, disk, CPU, memory, network,
  root password or SSH key, then updates, tools, time zone, Docker and any saved recipes, and a
  service page for it.
- **Run a recipe on each new tagged guest**, a new automation kind.
- **Deploy a compose stack** from a guest's page: writes `/opt/stacks/<name>`, installs Docker
  if needed, starts it, and adds a service page with the compose file as a doc.
- **Guest notes and tags** editable from the guest page, and **config history** with what
  changed between versions.
- **Discover** (Network › Discover): guests without a service page with their addresses, and a
  port scan of one address that guesses what runs there.
- **Reverse proxy** (Network › Reverse proxy): every Nginx Proxy Manager host, the service it
  points at, certificates close to expiry, and services without a proxy host.
- **Hardware page**: machines and what's inside them, with serials, purchase and warranty dates
  (reminder a month before a warranty ends).
- **Widgets**: MeTube, FlareSolverr, Vaultwarden, Mailcow, Wallos, Actual Budget and AMP.
- **Vault**: a password generator in the editor, *Import* from a Bitwarden or Vaultwarden JSON
  export (preview first, duplicates skipped), and *Check passwords* for reused, weak and old ones.
- **Signed-in devices** in Settings › Account, each with its own *Sign out*.
- **Wall displays**: open `/display` on a tablet and enter the code it shows in Settings ›
  Users, with your password and 2FA code. The display only sees service names, logos and states,
  and removing it ends it at once.

### Changed
- Sign-in throttling and notification retries are kept in the database, so a restart doesn't
  reset a lockout or drop a retry. A failed send is retried three times (after 10 seconds, 1 minute and 5 minutes).
- Proxmox › Backups starts with the coverage summary.

### Upgrade notes
- Database migration 0011 runs automatically. **Everyone signs in once more** after the
  update, because sessions now have their own records.
- For host package updates without extra Proxmox privileges, open Settings › Proxmox › *Set up
  command access* and paste the commands again (the helper gained an `apt-list` action).
  Otherwise give the hub's role `Sys.Modify` on `/nodes`.
- The new container wizard needs `VM.Allocate`, `VM.Config.*`, `Datastore.AllocateSpace`,
  `Datastore.AllocateTemplate` and `SDN.Use`; editing notes and tags needs `VM.Config.Options`.
  Everything else works with the existing read-only role.
- For image update checks through a Docker socket proxy, add `IMAGES=1` to it (faster and more
  exact); without it the hub compares image IDs instead.

## 2026-12-11 — Recipes: run commands on containers

### Added
- **Recipes** (Settings › Automations › Recipes): named lists of steps the hub runs on a
  Proxmox container or VM, with the output live on screen. Run one from a guest's page (or a
  service's Infrastructure tab, or ⌘K: "recipe web"), on several guests at once, on every guest
  with a Proxmox tag, or on a schedule.
- **Ten starter recipes** to copy and edit: *New container: update + Docker*, update and
  upgrade, Docker host, common tools, time zone, automatic security updates, add my SSH key,
  join Tailscale, Prometheus node exporter, and clean up disk space.
- **Container changes on the host**: turn on Docker features (nesting, keyctl, optional
  AppArmor unconfined) or pass through /dev/net/tun, then restart the guest, all as recipe steps.
- **Variables** asked for at run time; secrets can come from the vault and are hidden in the
  output.
- **Snapshot first**, with one-click or automatic roll back if a step fails, and a button to
  delete the snapshot once you're happy.
- **Run history** with each run's full output.
- **Scheduled recipes** as a new automation kind, e.g. weekly updates for everything tagged
  `debian`.

### Upgrade notes
- Recipes on containers need **command access**: in Settings › Proxmox, choose *Set up command
  access* and paste the commands shown into the Proxmox host's shell once. They install a small
  helper and add the hub's own SSH key, locked to that helper (it can't open a shell). VMs need
  only the QEMU guest agent. Database migration 0010 runs automatically.

## 2026-12-11 — Readability and your own look

### Added
- **Your own look.** Settings › Appearance now has **Mine** and **Hub defaults** tabs. Under
  Mine, each person can pick their own theme, accent (with a separate dark-mode accent), font,
  text size, density, corner style, service layout and clock format, or leave any of them on
  the hub's default. A live preview shows the change before you save.
- **Bundled fonts**, so the hub looks the same on every computer: Inter (default), Geist, IBM
  Plex Sans, Atkinson Hyperlegible (made for readability) or your system font. All are served
  by the hub itself; nothing loads from the internet.
- **Text size** (Small, Default, Large, Extra large) scales all text together.
- **Theme presets**: Nord, Catppuccin, Solarized and High contrast, each with a matching accent.
- **Spacious density** and **corner style** (Rounded, Soft, Sharp).
- **Tile layout** for services: a big icon with the name under it.
- **12- or 24-hour clock**, or follow your browser.
- **Custom CSS** for admins, applied after the built-in styles.

### Changed
- Cleaner type: six text sizes instead of ten, nothing smaller than 12 px, four font weights,
  and faint grey text is now dark or light enough to pass the WCAG AA contrast minimum.
- Services that are down or warning get a coloured edge and tint, so they stand out at a glance.
- The pin star no longer overlaps card descriptions; pin and open buttons appear on hover over a
  solid backing, and a pinned service shows a small star by its status dot.
- The clock widget takes one short row, without a leading zero.
- Dropdowns and sliders look the same in every browser; filter dropdowns are sized to their
  options.
- Monitor errors are in plain language ("Can't find db: the name doesn't resolve in DNS"), with
  the original message on hover.
- Status history bars show empty slots for checks that haven't run yet, instead of one solid
  block.
- Bookmarks show the site's own icon where it has one.
- The "0 up" count is hidden on the Services page.
- Vault: clearer type icons and a copy button for usernames. Network: empty columns are hidden.
- Phones: the status dot sits on the service icon's corner, so cards are shorter, and the clock
  and status counts are smaller.

### Upgrading
- Nothing to do: no migration. Everyone keeps the hub's current look until they choose their own.

## 2026-12-11 — Cloudflare

### Added
- **Cloudflare integration.** Connect it in Settings › Integrations with a read-only Cloudflare
  API token; the page lists exactly which permissions to give it, and Save & test checks each
  one. The token is stored encrypted with the recovery key and never sent back to a browser.
- A **Cloudflare page** in the sidebar: every zone's status, Under Attack mode, SSL/TLS
  settings, edge-certificate expiry and 24-hour traffic (requests, cache rate, bandwidth,
  threats); a Traffic tab with a chart, top countries and response codes over 24 hours, 7 or 30
  days; Tunnels with each connector and the public hostnames it serves; Certificates; and
  Security events (blocks and challenges, with the latest requests).
- **DNS checked against your services.** Records are matched to services by host name or IP,
  and the hub flags proxied records pointing at private addresses, hostnames routed to a tunnel
  that's down, IPs that differ from the service's, and services with no record at all.
- **Purge cache** for editors (everything or specific URLs), recorded in the audit log.
- **Cloudflare traffic** and **Cloudflare Tunnels** widgets, and a **Cloudflare Tunnel** monitor
  type that alerts when a tunnel goes down (one click from the Tunnels tab).

### Upgrading
- Nothing to do: no migration. The hub only reads from Cloudflare (apart from purging) and
  stays as private as before.

## 2026-12-11 — Custom backgrounds and a right-click menu

### Added
- **Your own background images.** Settings › Appearance has a background library: upload,
  drag in or paste a picture (huge photos are resized to 5K and compressed in the browser), or
  use an image URL. Admins set the hub's background for everyone; under **Your background**
  anyone can pick their own, just for them. Either can use a different image in dark mode.
- **Smart scaling and positioning.** *Smart* fills the screen when that keeps most of the
  picture, and fits it over a soft blurred copy when filling would crop too much (a portrait
  photo on a wide monitor) or make a small image blurry. Tiny pattern images are tiled. Fill,
  Fit, Stretch, Center and Tile are there too.
- Each image gets a **focal point** found automatically (drag it to change it): it stays on
  screen whatever the window shape, and the preview shows the crop on this screen, a phone or an
  ultrawide. Also zoom, blur, colour, a backdrop choice, gentle parallax, **automatic dimming**
  from the image's brightness so text stays readable, a warning when an image is too small for
  your screen, and **Match accent to image**.
- **Right-click menu.** Right-click a service for open app, site page, docs, copy URL/IP/SSH
  command, pin, hide, check monitors, wake, maintenance and edit; a Proxmox guest for
  start/shut down/reboot/console and copying its VMID; a bookmark to open, copy, edit or delete
  it; a link or selected text to copy or search the hub. On empty space: back/forward/reload,
  search, go to any page, next background, glass or solid panels, the hub theme (admins), the
  Services page's own actions, and keyboard shortcuts. Shift + right-click (and text fields)
  still give the browser's menu, and you can turn the hub's menu off in Appearance.

### Upgrading
- Migration 0009 (a `backgrounds` table) runs on start. Existing wallpapers keep working.

## 2026-12-11 — Official service logos, found automatically

### Added
- **Every service gets its official logo without you picking it.** Like gethomepage's icons,
  logos come from dashboard-icons, but the hub works out what each service is: from its widget,
  its name ("Plex Media Server"), its address (`pve1.home.arpa`, `jellyfin.lan`) or its port
  (8989 is Sonarr). If none of that works, it asks the site itself: its page title, or else its
  own favicon. Existing services without an icon get one when the hub starts.
- **Find logos** (Services page, while editing) fills in every service that has no logo yet,
  checking the sites too.
- The service form's **Logo** field shows what was detected and why, offers other matches, and
  lets you turn **Find the official logo automatically** off to type a name (with suggestions)
  or paste an image URL. Logos you pick by hand are never changed.
- Logos follow the theme: services whose logo has a light and a dark version (Proxmox, GitHub…)
  use the one that reads on the current theme.

### Changed
- Logos are now fetched and cached by the hub (`/api/icons/…`), so phones and laptops that only
  reach the hub over Tailscale see them too.

### Upgrading
- Migration 0008 runs on start. Services that already had an icon keep it as a hand-picked logo.

## 2026-12-11 — Deeper dark mode

### Changed
- Dark mode has a deeper, more grown-up look: near-black wallpapers with only a faint glow
  (Aurora, Sonoma, Ocean and Graphite all have new dark versions), darker and calmer glass panels,
  quieter borders and fills, softer white text and slightly muted green/amber/red status colours.
- In dark mode the current page in the sidebar and the selected search (Cmd/Ctrl K) result are tinted with your
  accent colour instead of a solid block of it, and dialogs dim the page more.
- The browser and installed-app (PWA) theme colour is now near-black to match.
- Light mode, custom wallpaper images and your accent colour are unchanged. No upgrade steps.

## 2026-12-11 — Final polish and cleanup (roadmap Phase 6)

### Added
- **Keyboard shortcuts, shown the way your computer spells them:** `Cmd K` on a Mac or iPad,
  `Ctrl K` on Windows and Linux. Press **`?`** for the full list: `G` then `S`/`T`/`P`/`N`/`V`
  jumps to Services, Status, Proxmox, Network or Vault, `,` opens Settings, `E` edits (the
  Services layout, a service's settings, the open doc), `Cmd/Ctrl S` saves a doc, `Esc` closes.
- **Tab titles name the page** (`Docs · Jellyfin · Homelab Hub`), and while monitors are down
  the title shows how many (`(2) …`) and the favicon gets a red badge.
- **Connection banner:** if the hub stops answering, a thin banner says so and retries on its
  own. If your session expires, the sign-in screen says so and you land back on the same page.
- **Solid panels** (Settings › Appearance › Just for you): glass or solid, per user. Automatic
  follows your system's "reduce transparency" setting.
- **A proper 404 page** for addresses that don't exist, instead of jumping to Services.
- A **⋯ menu** on each service page (Wake, maintenance, add monitor, edit settings, copy link).

### Changed
- **Every screen** has a loading placeholder, an empty state that says what to do next, and an
  error with **Try again**. Browser pop-ups (`confirm()`, `alert()`) are gone: confirmations use
  in-app dialogs and results show as toasts at the bottom of the screen.
- **Phones and tablets:** tablets get an icon-only sidebar; tap targets are at least 44 px on
  touch screens and nothing is hover-only; card buttons sit beside the text instead of over it;
  notches and home indicators are respected; nothing scrolls sideways (checked in CI).
- **System settings respected:** reduced motion turns animations off, increased contrast
  strengthens borders and grey text, and secondary text is a little darker for readability.
- **Accessibility:** visible focus rings, a "Skip to content" link, labels and tooltips on every
  icon button, and status dots that differ by shape (down ◆, warning ▲, unknown ○) as well as
  colour. Long names truncate with a tooltip showing the whole name.
- "5m ago" labels keep themselves current, and numbers and dates follow your browser's locale.
- Browser fixes: Safari's glass prefix everywhere, lighter blur on Firefox, slim themed
  scrollbars on Windows, and a Segoe UI font fallback.

### Developers
- A small component kit in `frontend/src/ui/` (Dialog, ConfirmDialog/useConfirm, Toast, Tabs,
  Menu, Tooltip/IconButton, Kbd, Skeleton, EmptyState, ErrorState, TimeAgo), shared hooks
  (`useApi`, `usePoll` with error state, `useShortcut`, `usePageTitle`) and design tokens
  (spacing, type, icon sizes, radii) as CSS variables with utility classes.
- `routers/proxmox.py` is now a package with one file per area.
- CI runs ESLint, Prettier and Ruff, and Playwright visual checks of every main page at phone,
  tablet, laptop and wide sizes in light and dark (screenshots kept as an artifact).

### Upgrading
- Nothing to do: no database migration. `docker compose pull && docker compose up -d`.

## 2026-12-11 — Add-ons, the rest (roadmap Phase 5)

### Added
- **Network page** (sidebar → Network):
  - **Inventory:** every service's IP, host, ports and MAC in one table. Services sharing an
    address and two services on the same address and port are flagged. **Fill in from Proxmox
    and UniFi** (editors) suggests missing IPs and MACs from linked Proxmox guests and the UniFi
    widget's client list, and changes nothing until you apply.
  - **Certificates and domains:** every TLS and domain monitor on one page, sorted by days left.
  - **Dependency map:** the runs-on and depends-on links drawn as a graph, coloured by status.
- **Wake-on-LAN:** give a service a MAC address (and optionally a broadcast address) and a
  **Wake** button appears on its site and in ⌘K. Editors only, audited.
- **Status board** (`/board`, from the Status page): a full-screen page of big up/down tiles for
  a wall tablet or family. Still needs a signed-in user; keeps the screen awake.
- **Installable app:** a web app manifest and icons, so phones can "Add to Home Screen" and the
  hub opens full-screen.
- **Customize my view** on the Services page: each user can hide services and reorder groups for
  themselves without changing the shared layout. The status board follows it.
- **Docs:** version history with a diff and restore (the last 50 versions per page),
  `[[Service/Doc]]` links between pages, file attachments (up to 5 MB each and 25 MB per page,
  stored in the database, included in backups, always downloaded rather than opened) and a
  Print button with print styles.
- **Passkeys** (Settings → Account): add a passkey with a TOTP code, then use it instead of the
  code after your password. TOTP stays required on every account. Passkeys need the hub to be
  opened over HTTPS (or on `localhost`).
- **Docker containers:** new **Docker** (Docker Engine API through a socket proxy or TLS) and
  **Portainer containers** widgets, and a container list on a site's Infrastructure tab. The hub
  never mounts its own Docker socket.
- **Automations** (Settings → Automations, admins): call a URL when a monitor goes down or
  recovers (secret headers are stored encrypted and never shown again), or back up a Proxmox
  guest daily or weekly. Every run is in the audit log, and there's a Run now button.

### Fixed
- Editing a service from the Services page could clear its notes, ports, commands, owner and
  "how to update" fields, because the dialog started from the card's short data. It now loads
  the whole service first.

### Upgrade notes
- Adds migration `0007_add_ons`, applied automatically on start.
- Wake-on-LAN broadcasts from the api container go out through Docker's bridge network, which
  usually doesn't reach your LAN's broadcast address. Sending to the device's own IP works on
  many networks; otherwise set the broadcast address to a relay or run the api with
  `network_mode: host`.
- `cryptography` is now 51.0.1 and the backend adds `webauthn` 3.0.1.

## 2026-12-11 — Add-ons, part 1: switching from Homepage (roadmap Phase 5)

### Added
- **Import from Homepage** (Settings → Import & export, editors and admins): paste or upload
  `services.yaml`, `widgets.yaml` and `bookmarks.yaml`. A preview shows the groups, services,
  widgets, monitors and bookmarks that would be created before anything changes. Homepage
  widgets are matched to the hub's (about 35 types, including `customapi`), `siteMonitor`
  becomes an HTTP monitor and `ping` a ping monitor. Widgets with no match are listed, not
  dropped. Nothing is overwritten: existing groups are reused and existing services and
  bookmarks are skipped, so importing twice is safe. API keys written as
  `{{HOMEPAGE_VAR_…}}` can't be read, so those widgets are marked "needs key".
- **Export** the hub's services, header widgets and bookmarks as Homepage YAML. Secrets are
  never included; each becomes a `{{HOMEPAGE_VAR_…}}` placeholder.
- **Bookmarks:** quick links that aren't services, grouped by category, in their own section
  under the services and in ⌘K search. Add, edit and reorder them in edit mode.

### Upgrade notes
- Adds migration `0006_bookmarks`, applied automatically on start.

## 2026-12-11 — Finishing what's started (roadmap Phase 4)

### Added
- **Vault page** (`/vault`, editors and admins): every credential across services in one
  list, filtered by text, type and service, with reveal, copy and edit. **Shared** items
  belong to no service (Wi-Fi, router, ISP, domain registrar); add them here, or move an
  item between services. The list still never contains secrets and every reveal or copy is
  audited.
- **Proxmox guest page** (`/proxmox/<connection>/<node>/<lxc|qemu>/<vmid>`, click a guest's
  name): status, a config summary, power and console, backups, the linked service's Grafana
  dashboard, and **Create service from this guest** (name, IP and Proxmox link filled in).
- **Snapshots** on the guest page and a service's Infrastructure tab: list, take (VMs can
  include RAM), roll back and delete. Editors only, audited, and sent to Proxmox
  notification channels. Needs `VM.Snapshot` (and `VM.Snapshot.Rollback`) in Proxmox.
- **Actions in ⌘K:** start, shut down, reboot or force stop a guest, open its console, run a
  monitor, check all of a service's monitors, start or end a service's maintenance, and copy
  a password, note or current 2FA code. Type a verb first (`restart plex`, `copy wifi`) to
  see only those actions. Same role checks as the buttons; shut down, reboot and force stop
  ask for a second Enter.
- **Scheduled hub backups** (Settings → Backup): daily or weekly at an hour in your time
  zone, keeping the newest *N*, written to a folder you mount into the hub (a NAS share, for
  example). Download (with password and 2FA) or delete stored backups there, or back up now.
  A failed backup sends a security notification.
- **Notification retries:** a failed send is retried three times (after 10 s, 1 min and
  5 min). Each channel has a **delivery log** of its last 50 sends.
- **Hub-wide maintenance** (Settings → Notifications, admins): silence every monitor and
  Grafana alert, optionally until a time, for example during a Proxmox host upgrade. A
  banner shows on every page. Security and Proxmox notifications are still sent.
- **Audit log** filters (user, action, date), paging through older entries, a detail view
  per entry, and **CSV export**.
- **Account:** your recent sign-ins (time and IP) and **Sign out everywhere else**.

### Changed
- **Settings** has a list of sections on the left, like macOS System Settings, and each
  section is its own file in the code.
- Search: a guest without a linked service opens its guest page; shared vault items open
  the Vault page.
- Notification errors from HTML error pages show the page's text, not its markup.
- `GET /api/audit` now returns `{entries, next_before}` instead of a bare list.

### Upgrade notes
- Migration `0005` runs on start (adds `notification_deliveries`). Nothing else is needed.
- To use scheduled backups, mount a folder for the api service, for example
  `- /mnt/nas/hub-backups:/backups` (a commented line is in `docker-compose.yml`), make it
  writable by user id 10001, and run `docker compose up -d`. Then switch the schedule on in
  Settings → Backup.
- For snapshots, add `VM.Snapshot VM.Snapshot.Rollback` to the hub's Proxmox role (see the
  README).

## 2026-12-10 — Grafana and Prometheus (roadmap Phase 3)

### Added
- **Grafana connection** in Settings → Integrations (admins): Grafana's URL and a Viewer
  service-account token (stored encrypted), an optional Prometheus URL, and **Save & test**
  (health, token, Prometheus).
- **Grafana through the hub** (the default): the hub serves Grafana at `/grafana/` after
  checking your hub session and signs you in with Grafana's auth proxy, so there's one login
  with the hub's 2FA. Grafana Live works through it too. Hub users appear in Grafana as
  `hub-<username>`, with the Viewer role (hub admins can be Editors). **Direct, anonymous
  viewer** mode is the simple fallback. The settings page shows the `grafana.ini` lines for
  the mode you pick.
- **Grafana panel widget:** pick a dashboard and panel from your Grafana instead of pasting
  URLs. Time range switch (1 h / 6 h / 24 h / 7 d), follows the hub's light or dark theme, and
  dashboard variables can use the service's values (`{{ip}}`, `{{host}}`, `{{slug}}`,
  `{{name}}`, `{{vmid}}`, `{{node}}`).
- **Metrics tab** on every service (once Grafana is connected): a whole Grafana dashboard in
  kiosk mode with its variables filled from the service, plus "Open in Grafana".
- **Metrics page** in the sidebar (once Grafana is connected): dashboards an admin picks, one
  per tab.
- **PromQL widget:** label + query + format (for example CPU %), with optional extra values.
  Works on cards and in the header strip.
- **PromQL monitor:** up when a Prometheus query is above a threshold, so things Prometheus
  already watches can drive a service's status dot and alerts.
- **`/api/metrics`** for Prometheus: monitor up/down, latency, last check, certificate expiry,
  maintenance, firing Grafana alerts and failed notifications. Protected by a generated scrape
  token that admins can view and rotate; Settings shows a ready scrape job.
- **Grafana alerts in the hub:** a Grafana webhook contact point posts to the hub; alerts
  with a `service="<hub slug>"` label show as a banner on that service and in its Activity,
  and go to notification channels subscribed to the new **Grafana alerts** event.

### Upgrade notes
- Migration `0004` runs on start (adds `integrations`, `grafana_alerts` and
  `services.grafana`). Nothing else to do; Grafana is optional.
- If you put your own reverse proxy in front of the hub's web container, also forward
  `/grafana/` (with websocket upgrades) to it, the same as `/api/`.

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
