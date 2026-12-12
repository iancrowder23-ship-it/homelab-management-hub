# Homelab Hub

A self-hosted portal for a Proxmox homelab: a Homepage-style dashboard, a "site" per service
(docs, encrypted vault, monitors, live widgets), and day-to-day Proxmox control (resources,
power actions, backups, storage and task views, text and graphical consoles), alerting and
encrypted backups of the hub itself. Multi-user with TOTP 2FA (required by default; admins
can waive it for viewers and editors). Built to live **inside your tailnet only**.

**How it works:** see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for every component, data flow, API route and design decision.
**What's new:** see [CHANGELOG.md](CHANGELOG.md). **What's next:** see [docs/ROADMAP.md](docs/ROADMAP.md).

| Layer    | Choice                                                                 |
|----------|------------------------------------------------------------------------|
| Backend  | FastAPI, SQLAlchemy 2, Alembic, Postgres 16                            |
| Frontend | React 18 + Vite + TypeScript, dnd-kit, xterm.js, noVNC, plain CSS (glass UI) |
| Runtime  | Docker Compose: `db` (Postgres), `api` (uvicorn), `web` (nginx + SPA)  |

![Services page, dark](docs/screenshots/services-dark.webp)

| A service's docs | Status | Tablet | Phone |
|---|---|---|---|
| ![Service docs, light](docs/screenshots/service-light.webp) | ![Status page, dark](docs/screenshots/status-dark.webp) | ![A service on a tablet](docs/screenshots/tablet-dark.webp) | ![Services on a phone](docs/screenshots/phone-light.webp) |

CI regenerates screenshots of every page at phone, tablet, laptop and wide sizes in both themes
(the `visual-checks` artifact of each run).

---

## Quick start (Proxmox LXC)

### Container specs

| Setting  | Recommended | Why |
|----------|-------------|-----|
| Template | Debian 12 (bookworm), unprivileged | Docker's install script supports it; small footprint |
| Features | `nesting=1,keyctl=1` | required for Docker in an unprivileged LXC |
| CPU      | 2 cores | headroom for Postgres, the monitor scheduler and console sessions |
| Memory   | 2048 MB + 512 MB swap | idle use is ~400 MB; room for Postgres cache and image pulls |
| Disk     | 16 GB on SSD/NVMe storage | images ~700 MB, database grows slowly (monitor history kept 7 days) |
| Network  | static IP or DHCP reservation, `onboot=1` | the hub is your entry point, so it should come up first |

1 core / 1 GB works for a small lab; give it more only if you add many monitors.

### 1. Create the LXC

On the Proxmox host (`pveam update && pveam available | grep debian-12` shows the current
template name; adjust ID, storage and bridge):

```bash
pveam download local debian-12-standard_12.7-1_amd64.tar.zst
pct create 120 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname hub --cores 2 --memory 2048 --swap 512 \
  --rootfs local-lvm:16 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --unprivileged 1 --features nesting=1,keyctl=1 --onboot 1
pct start 120
pct enter 120
```

### 2. Install Docker (and Tailscale) inside the LXC

```bash
apt update && apt install -y curl
curl -fsSL https://get.docker.com | sh
curl -fsSL https://tailscale.com/install.sh | sh    # skip if the Proxmox host routes your tailnet
```

Tailscale in an unprivileged LXC needs the TUN device. On the **Proxmox host**, add to
`/etc/pve/lxc/120.conf`, then `pct reboot 120` and run `tailscale up` inside:

```
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

### 3. Start the hub

Nothing to configure. Paste [`docker-compose.yml`](docker-compose.yml) and start it:

```bash
mkdir -p /opt/homelab-hub && cd /opt/homelab-hub
curl -fsSLO https://raw.githubusercontent.com/iancrowder23-ship-it/homelab-management-hub/main/docker-compose.yml
docker compose up -d
```

On first start the `init` container generates the database password, session key and vault
key into the `secrets` volume. Open `http://<lxc-ip>:8080` and the site walks you through:

1. **Recovery key**: copy or download it. It decrypts the vault, 2FA secrets, API keys and
   Proxmox credentials; admins can show it again in Settings → Account.
2. **Admin account**.
3. **Two-factor**: scan the QR code with Google Authenticator or Microsoft Authenticator.

Then add your Proxmox connection in Settings → Proxmox.

**Updating:** see [CHANGELOG.md](CHANGELOG.md) for what changed. Images are published when
a change reaches `main`. Download the compose file again in case it changed, then pull and
restart (migrations run automatically):

```bash
cd /opt/homelab-hub
curl -fsSLO https://raw.githubusercontent.com/iancrowder23-ship-it/homelab-management-hub/main/docker-compose.yml
docker compose pull
docker compose up -d
```

Your `.env` is a separate file and is kept. If you created the Proxmox role before backups
were added, give it the two new privileges on the Proxmox host:
`pveum role modify HomelabHub -privs "VM.Backup Datastore.AllocateSpace" -append`.

*`api` won't start with "failed to write sysctl net.ipv4.ping_group_range … invalid
argument":* your compose file is from before the fix for unprivileged LXCs; download it
again as above (or change that value to `"0 65535"`).

**Tailnet only:** to keep the hub off your LAN, create `/opt/homelab-hub/.env` with
`HUB_BIND=<the LXC's tailscale ip>` and run `docker compose up -d` again.

**Backups:** back up the Docker volumes `homelab-hub_db-data` and `homelab-hub_secrets`
(or Proxmox-backup the whole LXC), or download a hub backup from Settings → Backup.

### Optional: HTTPS with `tailscale serve`

```bash
echo "HUB_BIND=127.0.0.1" > /opt/homelab-hub/.env && docker compose up -d
tailscale serve --bg 8080          # https://hub.<tailnet>.ts.net
```

Cookies are marked Secure automatically over HTTPS, and the browser clipboard API works (the
vault falls back to a legacy copy method on plain HTTP).

---

## Connecting Proxmox

Settings → Proxmox → Add. Two auth modes:

- **API token** (recommended). On the Proxmox host:

  ```bash
  pveum role add HomelabHub -privs "VM.Audit VM.PowerMgmt VM.Console VM.Backup VM.Snapshot VM.Snapshot.Rollback Sys.Audit Datastore.Audit Datastore.AllocateSpace"
  pveum user add hub@pve --comment "Homelab Hub"
  pveum aclmod / -user hub@pve -role HomelabHub
  pveum user token add hub@pve hub --privsep 0     # prints the secret once
  ```

  `VM.Backup` and `Datastore.AllocateSpace` are only needed for **Back up now**, and
  `VM.Snapshot` / `VM.Snapshot.Rollback` for snapshots; leave them out if you don't want the
  hub to do those.

  Optional, for Phase 7 features: `VM.Config.Options` to edit a guest's notes and tags;
  `Sys.Modify` to list host package updates (or set up command access instead); and for the
  **new container wizard** `VM.Allocate VM.Config.Disk VM.Config.CPU VM.Config.Memory
  VM.Config.Network VM.Config.Options Datastore.AllocateTemplate SDN.Use`. Add them with
  `pveum role modify HomelabHub -privs "<privileges>" -append`.

  Token ID `hub@pve!hub`. With privilege separation on, assign the role to the token itself.
  Read-only: use `PVEAuditor` instead.
- **User + password**: a dedicated user such as `hub@pve`. Some PVE versions only accept
  ticket (password) auth for the console websocket; use this mode if the console says so.

Leave *Verify TLS* off for Proxmox's default self-signed certificate.

**Console** (admins only): VMs open on a graphical **Display** (noVNC, with Ctrl+Alt+Del and
fullscreen); the Proxmox VNC ticket stays on the hub, which relays the stream. LXC consoles,
node shells and a VM's **Serial** view use the same termproxy/xterm.js protocol as the
Proxmox GUI. A VM's serial view needs `qm set <id> -serial0 socket` and `console=ttyS0` in
the guest. The node shell requires `Sys.Console` on the node.

**Storage, backups and tasks**: the Proxmox page has Guests · Storage · Backups · Tasks views.
Backups lists vzdump/PBS backups on every backup-capable storage; editors can start a backup
of any guest (snapshot, suspend or stop mode, zstd). Click a task to follow its log.

**Guest page**: click a guest's name for its own page: status, a config summary, power and
console, **snapshots** (take, roll back, delete; editors), backups, the linked service's
Grafana dashboard, and **Create service from this guest**, which fills in the name, IP and
Proxmox link. (VMs need the QEMU guest agent for the hub to read their IP.)

## Connecting Grafana

Grafana draws the graphs; the hub's own monitors still decide what's up or down and send the
alerts. Once Grafana is connected you get Grafana panel widgets, a **Metrics** tab on every
service, a **Metrics** page in the sidebar, PromQL widgets and monitors, and Grafana alerts on
your services.

**1. Prometheus and Grafana** (for example in their own LXC). Have Prometheus scrape:

- `node_exporter` on each host or LXC
- [prometheus-pve-exporter](https://github.com/prometheus-pve/prometheus-pve-exporter) for
  Proxmox (nodes, guests, storage)
- `cadvisor` on Docker hosts, and optionally `blackbox_exporter` for probes
- the hub itself (step 4)

Add Prometheus as a data source in Grafana. Build dashboards with an `instance` or `job`
**variable** so one dashboard serves many services. Good starting points from grafana.com:
*Node Exporter Full* (1860), *Proxmox via Prometheus* (10347), *cAdvisor* (14282).

**2. A token for the hub.** In Grafana: Administration → Users and access → Service accounts
→ Add, role **Viewer**, then Add service account token.

**3. Connect it.** Settings → Integrations → Grafana: Grafana's URL (as the hub reaches it,
e.g. `http://10.0.0.30:3000`) and the token. Pick how browsers load Grafana:

- **Through the hub (recommended):** the hub serves Grafana at `/grafana/` after checking your
  hub session, so there's one login with the hub's 2FA. In `grafana.ini` (or the matching
  `GF_…` environment variables):

  ```ini
  [server]
  root_url = http://<hub address>:8080/grafana/
  serve_from_sub_path = true

  [auth.proxy]
  enabled = true
  header_name = X-WEBAUTH-USER
  header_property = username
  auto_sign_up = true
  headers = Name:X-WEBAUTH-NAME Role:X-WEBAUTH-ROLE
  whitelist = <IP of the hub's LXC>
  ```

  The `whitelist` is essential: Grafana must only accept the sign-in header from the hub,
  otherwise anyone who can reach Grafana could claim to be any user. Hub users appear in
  Grafana as `hub-<username>` with the Viewer role (hub admins can be Editors, an option on
  the connection).
- **Direct, anonymous viewer:** panels load from Grafana's own address. Set
  `[security] allow_embedding = true` and `[auth.anonymous] enabled = true`,
  `org_role = Viewer`. Simpler, but anyone who can reach Grafana can view its dashboards.

**Save & test** checks Grafana's health, the token and that Prometheus answers. PromQL goes
through Grafana's Prometheus data source unless you fill in a Prometheus URL.

**4. The hub's data in Prometheus.** Settings → Integrations → *Show scrape token and webhook
URL* gives a ready scrape job for `/api/metrics` (monitor up/down, latency, certificate
expiry, maintenance, failed notifications), protected by a generated token:

```yaml
scrape_configs:
  - job_name: homelab-hub
    metrics_path: /api/metrics
    authorization:
      credentials: <scrape token>
    static_configs:
      - targets: ["<hub address>:8080"]
```

**5. Grafana alerts in the hub (optional).** Add a **Webhook** contact point in Grafana with
the webhook URL from the same place, and put a `service="<hub slug>"` label on alert rules
(or scrape jobs). Firing alerts then show on that service and in its Activity, and go to
notification channels that subscribe to *Grafana alerts*.

**Using it:**
- *Metrics tab:* on a service, **Link a dashboard** and map its variables, e.g.
  `instance` = `{{ip}}:9100`. `{{ip}}`, `{{host}}`, `{{slug}}`, `{{name}}`, `{{vmid}}` and
  `{{node}}` are filled from the service.
- *Grafana panel widget:* Add widget → Grafana panel, then pick a dashboard and panel.
- *PromQL widget:* e.g. label `CPU`, query
  `100 - avg(rate(node_cpu_seconds_total{mode="idle",instance="{{ip}}:9100"}[5m]))*100`,
  format `percent`. Shows on the card.
- *PromQL monitor:* "up when the query is above x", e.g. `up{job="sonarr"}` above 0, so
  something Prometheus already watches drives the status dot and alerts.

---

## Connecting Cloudflare

If your domains are on Cloudflare, the hub can show their traffic, DNS, edge certificates,
security events and Cloudflare Tunnel health. It only reads from Cloudflare (plus a Purge cache
button) and doesn't expose the hub itself.

**1. Make a token.** In Cloudflare: My Profile → API Tokens → Create Token → Custom token, with
these permissions (Settings → Integrations lists them too):

- Zone → Zone → Read, Zone → Zone Settings → Read, Zone → DNS → Read,
  Zone → SSL and Certificates → Read, Zone → Analytics → Read
- Account → Cloudflare Tunnel → Read
- optional: Zone → Cache Purge → Purge, for the Purge cache button

Zone Resources: all zones, or just the ones you want. Account Resources: your account.

**2. Connect it.** Settings → Integrations → Cloudflare: paste the token (and, for an
account-owned token, your account ID), then **Save & test**. Each permission gets a check
mark or the reason it failed. The token is encrypted with the recovery key and never shown
again. Pick which zones to show if you don't want all of them.

A **Cloudflare** page then appears in the sidebar. Add the **Cloudflare traffic** or
**Cloudflare Tunnels** widget to the Services page, and a **Cloudflare Tunnel** monitor (one click
from the Tunnels tab) to get an alert when a tunnel drops.

## Using it

- **Services** (the home page): click a card to open its site, or ↗ to open the app. Filter
  by text, tag, group or status ("Needs attention"), switch between grid and list, sort by
  name or status, and collapse groups; star a service to pin it in your sidebar. Click
  **Edit** to add services, groups and header widgets, drag cards between groups and drag
  groups to reorder them. `Cmd+K` (Mac) / `Ctrl+K` / `/` opens quick search (services, docs, vault
  item names, Proxmox guests, pages) and **actions**: type `restart plex`, `stop nas`,
  `console plex`, `run <monitor>`, `maintenance sonarr` or `copy wifi` (editors; consoles are
  for admins). Shut down, reboot and force stop ask for a second Enter. **Bookmarks** (links
  that aren't services) sit in their own section under the groups, by category.
- **Coming from Homepage?** Settings → Import & export takes your `services.yaml`,
  `widgets.yaml` and `bookmarks.yaml`, shows a preview, then creates the groups, services,
  widgets, monitors and bookmarks. It can also export the hub back out in Homepage's format,
  without secrets.
- **Service sites** (`/services/<slug>`): overview with widgets, monitors and the linked Proxmox
  guest; **Docs** (markdown runbooks, `Cmd+S`/`Ctrl+S` to save); **Vault** (passwords, TOTP codes, secure
  notes; editors and admins only, reveals are audited).
- **Documents** page: every doc apart from the services. Tag a doc (`docker`, `media`…) and it
  shows on every service with that tag; link the passwords it needs and copy them from the doc.
- **Passwords** page (the vault; editors and admins): every credential across services in one
  list, filtered by text, type, service and tag, plus **shared** items that belong to no
  service (Wi-Fi, router, ISP, domain registrar). Tagged items show on every matching service.
- **Network** page: an inventory of every service's IP, ports and MAC with duplicate addresses
  and port clashes flagged (and filled in from Proxmox and UniFi on request), every
  certificate and domain sorted by days left, and a dependency map. A service with a MAC gets
  a **Wake** button (Wake-on-LAN).
- **Docs extras:** version history with diff and restore, `[[Service/Doc]]` links, file
  attachments (compose files, configs) and print styles.
- **Status board** (`/board`): full-screen up/down tiles for a wall tablet. The hub is also an
  installable app on phones (Add to Home Screen), and each user can hide services and reorder
  groups for themselves (**Customize my view**).
- **Recipes** (admin): run a list of commands on a container or VM from its page, with live
  output: update it, install Docker, join Tailscale. Ten starter recipes, variables (secrets from
  the vault), snapshot first with roll back, run on every guest with a Proxmox tag, or on a
  schedule. Containers need a one-time paste on the Proxmox host (a helper plus the hub's own
  SSH key, locked to that helper); VMs use the QEMU guest agent.
- **Automations** (admin): call a URL when a monitor goes down or recovers, back up a Proxmox
  guest every night, or run a recipe on a schedule. Every run is audited.
- **Widgets**: built-in integrations for Sonarr, Radarr, Lidarr, Readarr, Prowlarr, Bazarr,
  Overseerr/Jellyseerr, Jellyfin, Emby, Plex, Tautulli, Immich, SABnzbd, Pi-hole v6, AdGuard
  Home, Nginx Proxy Manager, Portainer, Home Assistant, Speedtest Tracker, qBittorrent,
  Transmission, UniFi Network, Traefik, Gluetun, Uptime Kuma, Healthchecks, Prometheus,
  Glances, Scrutiny, changedetection.io, Proxmox Backup Server, TrueNAS, Nextcloud,
  Syncthing, Paperless-ngx, Frigate, Miniflux, Docker and Portainer containers, plus Proxmox and
  monitor summaries, clock, web search, markdown and iframe. **Custom API** turns any JSON
  endpoint into a widget: give the URL and a list of `{"label", "path", "fn", "fmt"}`
  (paths support `*` wildcards and negative indexes; functions include `count`, `sum`, `avg`,
  `count_where` and `first_where`).
  API keys are encrypted at rest and never sent back to the browser.
- **Monitors**: HTTP (status + optional keyword), TCP, ICMP ping (loss and latency), TLS
  certificate expiry, and domain (DNS + registration expiry via RDAP). Results are kept 7 days.
- **Notifications** (Settings → Notifications, admin): ntfy, Gotify, Discord, Slack/Mattermost,
  Telegram, generic webhook and email (SMTP). Each channel picks its events: monitor down /
  degraded / recovered (after *N* consecutive failures, default 2, set per monitor), security
  events (failed-sign-in lockouts, user and 2FA changes, key rotation, restores) and Proxmox
  actions. Set the hub's own URL there so messages link back. A failed send is retried three
  times; each channel's **delivery log** shows the last 50 sends. **Hub-wide maintenance**
  silences every monitor and Grafana alert for a while (say, a Proxmox host upgrade), with a
  banner on every page.
- **Backup & restore** (Settings → Backup, admin): download a gzipped snapshot of the hub
  database (optionally with monitor history). Secrets stay encrypted in the file, so keep the
  recovery key with it. Restoring a backup made with an older key asks for that key and
  re-encrypts everything under the current one. Both need your password and a TOTP code.
  **Scheduled backups** run daily or weekly and keep the newest *N*. They're written to a
  folder you mount into the api container, such as a NAS share: uncomment the
  `/backups` line under `api: volumes:` in `docker-compose.yml`, point it at a host folder,
  `sudo chown 10001` that folder, and run `docker compose up -d`. A failed backup sends a
  security notification.
- **Settings** has a list of sections on the left (Appearance, Account, Users, Proxmox,
  Integrations, Notifications, Automations, Import & export, Backup, Audit log). The audit log filters by user, action and
  date, pages through older entries and exports CSV. Under Account you see your recent
  sign-ins, can **sign out everywhere else**, and can add **passkeys** to use instead of the
  TOTP code (TOTP stays required; passkeys need HTTPS).
- **Your own look** (Settings → Appearance → Mine): theme, accent, font (Inter, Geist, IBM Plex
  Sans, Atkinson Hyperlegible or system, all bundled), text size, density, corners, cards or
  tiles, 12/24-hour clock and presets such as Nord or High contrast. Admins set the hub's
  defaults under Hub defaults, plus optional custom CSS.
- **Backgrounds** (Settings → Appearance): upload, drop or paste your own images (or use a
  URL), for the whole hub (admins) or just for yourself, with an optional dark-mode image.
  *Smart* scaling fills the screen around an automatically found focal point, or fits the
  picture over a soft blurred copy when filling would crop too much or blur it; dimming adapts
  to the image so text stays readable. Fill, Fit, Stretch, Center, Tile, zoom, blur and
  parallax are there too.
- **Right-click menu**: quick actions on services, Proxmox guests, bookmarks, links and
  selected text, and a general menu (go to, search, next background, panels) on empty space.
  Shift + right-click gives the browser's menu; turn the hub's off in Appearance.
- **Roles**: viewer (services, docs, status) · editor (+ edit, vault, power actions) ·
  admin (+ users, Proxmox connections, consoles, appearance, audit log).
- **Phones**: Services, Status and search work on mobile; Proxmox and settings are
  desktop-first and hidden from the phone tab bar.

---

## Security model

- Reachable only over Tailscale (bind `HUB_BIND` to the tailnet IP); never expose it publicly.
- Every account must enrol TOTP before it can do anything, unless an admin turns the
  requirement off for a viewer or editor (Settings → Users → Require 2FA). Admins always need
  it. Codes cannot be replayed.
- Passwords: Argon2id. Sessions: signed, HttpOnly, SameSite=Lax cookies; changing a password
  or resetting 2FA invalidates other sessions.
- State-changing API calls require an `X-Requested-With` header (CSRF guard).
- Secrets at rest: AES-256-GCM with the generated vault (recovery) key, purpose-bound (a vault ciphertext can't be
  swapped in as, say, a Proxmox password).
- **Key rotation** (Settings → Account → Rotate key): re-encrypts every stored secret under a
  new recovery key in one transaction; an interrupted rotation is finished on the next start.
  Old backups still restore with the old key.
- Audit log for sign-ins, vault reveals/changes, power actions, consoles and admin changes.

---

## Development

```bash
# whole stack from this checkout
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
pip install pyotp && python scripts/smoke_test.py    # end-to-end check, same as CI

# frontend with hot reload (proxies /api to a backend on :8000)
cd frontend && npm install && npm run dev
npm run typecheck && npm run lint && npm run format:check
ruff check .                                          # backend lint, from the repo root

# visual checks: a fresh stack, seeded, then Playwright at four sizes in light and dark
python scripts/visual_seed.py http://127.0.0.1:8080 frontend/e2e/.auth/state.json
cd frontend && npx playwright install chromium && npx playwright test
```

CI (`.github/workflows/ci.yml`) lints both halves, builds both images, starts the stack with no
configuration, runs the smoke test and the Playwright visual checks (screenshots of every page
at every size are kept as an artifact), and on `main` publishes the images to GitHub Container
Registry.

API docs: `http://<hub>/api/docs`.

**Schema changes:** edit `backend/app/models.py`, then
`alembic revision --autogenerate -m "..."`, review the file, commit it. Migrations run
automatically when the `api` container starts.

**New integration widget:** add a `WidgetDef` to `backend/app/widgets/registry.py`: requests,
auth style, and the values to extract. No frontend change needed; the editor form is generated
from the definition.

### Layout

```
backend/
  app/
    main.py            app, CSRF guard, router wiring, monitor runner
    bootstrap.py       first-start secret generation (the `init` service)
    models.py          SQLAlchemy models
    security.py        Argon2, session tokens, TOTP
    crypto.py          AES-GCM keyring for secrets at rest
    keys.py            registry of encrypted columns + vault key rotation
    backup.py          hub database export / restore
    notify.py          notification channels and delivery
    proxmox.py         Proxmox API client
    monitoring.py      health checks + scheduler
    widgets/           registry (definitions) + engine (fetch & extract)
    routers/           auth, users, services, docs, vault, widgets, monitors, proxmox/ (one
                       file per area), notifications, backup, settings, network, automations
  alembic/             migrations
frontend/
  src/
    pages/             ServicesPage, ServicePage, StatusPage, VaultPage, ProxmoxPage, NetworkPage, ConsolePage, Settings, AuthScreen
    components/        cards, editors, vault, docs, widgets, quick search, shell
    ui/                the component kit: Dialog, Toast, Tabs, Menu, Tooltip, Kbd, Skeleton, Empty/Error states
    lib/               API client, hooks (useApi, usePoll), shortcuts, page titles
    styles.css         design tokens, theme variables, glass styles
  e2e/                 Playwright visual checks
```

## Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md): navigation and the Services page, services as full
sites, Grafana and Prometheus integration, finishing existing features, add-ons, and a final
polish pass.
