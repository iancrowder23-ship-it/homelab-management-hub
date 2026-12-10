# Homelab Hub

A self-hosted portal for a Proxmox homelab: a Homepage-style dashboard, a "site" per service
(docs, encrypted vault, monitors, live widgets), and day-to-day Proxmox control (resources,
power actions, web console). Multi-user with mandatory TOTP 2FA. Built to live **inside your
tailnet only**.

**How it works:** see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for every component, data flow, API route and design decision.

| Layer    | Choice                                                                 |
|----------|------------------------------------------------------------------------|
| Backend  | FastAPI, SQLAlchemy 2, Alembic, Postgres 16                            |
| Frontend | React 18 + Vite + TypeScript, dnd-kit, xterm.js, plain CSS (glass UI)  |
| Runtime  | Docker Compose: `db` (Postgres), `api` (uvicorn), `web` (nginx + SPA)  |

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

**Updating:** `docker compose pull && docker compose up -d`.

**Tailnet only:** to keep the hub off your LAN, create `/opt/homelab-hub/.env` with
`HUB_BIND=<the LXC's tailscale ip>` and run `docker compose up -d` again.

**Backups:** back up the Docker volumes `homelab-hub_db-data` and `homelab-hub_secrets`
(or Proxmox-backup the whole LXC).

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
  pveum role add HomelabHub -privs "VM.Audit VM.PowerMgmt VM.Console Sys.Audit Datastore.Audit"
  pveum user add hub@pve --comment "Homelab Hub"
  pveum aclmod / -user hub@pve -role HomelabHub
  pveum user token add hub@pve hub --privsep 0     # prints the secret once
  ```

  Token ID `hub@pve!hub`. With privilege separation on, assign the role to the token itself.
  Read-only: use `PVEAuditor` instead.
- **User + password**: a dedicated user such as `hub@pve`. Some PVE versions only accept
  ticket (password) auth for the console websocket; use this mode if the console says so.

Leave *Verify TLS* off for Proxmox's default self-signed certificate.

**Console** (admins only): LXC consoles and node shells use the same termproxy/xterm.js
protocol as the Proxmox GUI. VMs need a serial console (`qm set <id> -serial0 socket` and
`console=ttyS0` in the guest). The node shell requires `Sys.Console` on the node.

---

## Using it

- **Dashboard**: click **Edit** to add services/groups/widgets, drag cards between groups,
  change a group's column count, reorder groups. `⌘K` / `Ctrl+K` / `/` opens quick search
  (services, docs, vault item names, Proxmox guests, pages).
- **Service pages** (`/s/<slug>`): overview with widgets, monitors and the linked Proxmox
  guest; **Docs** (markdown runbooks, `⌘S` to save); **Vault** (passwords, TOTP codes, secure
  notes; editors and admins only, reveals are audited).
- **Widgets**: built-in integrations for Sonarr, Radarr, Lidarr, Readarr, Prowlarr, Bazarr,
  Overseerr/Jellyseerr, Jellyfin, Emby, Plex, Tautulli, Immich, SABnzbd, Pi-hole v6, AdGuard
  Home, Nginx Proxy Manager, Portainer, Home Assistant, Speedtest Tracker, plus Proxmox and
  monitor summaries, clock, web search, markdown and iframe. **Custom API** turns any JSON
  endpoint into a widget: give the URL and a list of `{"label", "path", "fn", "fmt"}`.
  API keys are encrypted at rest and never sent back to the browser.
- **Monitors**: HTTP (status + optional keyword), TCP, TLS-certificate expiry, and domain
  (DNS + registration expiry via RDAP). Results are kept 7 days.
- **Roles**: viewer (dashboard, docs, status) · editor (+ edit, vault, power actions) ·
  admin (+ users, Proxmox connections, consoles, appearance, audit log).
- **Phones**: the dashboard, monitors and search work on mobile; Proxmox and settings are
  desktop-first and hidden from the phone tab bar.

---

## Security model

- Reachable only over Tailscale (bind `HUB_BIND` to the tailnet IP); never expose it publicly.
- Every account must enrol TOTP before it can do anything. Codes cannot be replayed.
- Passwords: Argon2id. Sessions: signed, HttpOnly, SameSite=Lax cookies; changing a password
  or resetting 2FA invalidates other sessions.
- State-changing API calls require an `X-Requested-With` header (CSRF guard).
- Secrets at rest: AES-256-GCM with the generated vault (recovery) key, purpose-bound (a vault ciphertext can't be
  swapped in as, say, a Proxmox password).
- Audit log for sign-ins, vault reveals/changes, power actions, consoles and admin changes.

---

## Development

```bash
# whole stack from this checkout
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
pip install pyotp && python scripts/smoke_test.py    # end-to-end check, same as CI

# frontend with hot reload (proxies /api to a backend on :8000)
cd frontend && npm install && npm run dev
npm run typecheck
```

CI (`.github/workflows/ci.yml`) builds both images, starts the stack with no configuration,
runs the smoke test, and on `main` publishes the images to GitHub Container Registry.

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
    crypto.py          AES-GCM for secrets at rest
    proxmox.py         Proxmox API client
    monitoring.py      health checks + scheduler
    widgets/           registry (definitions) + engine (fetch & extract)
    routers/           auth, users, services, docs, vault, widgets, monitors, proxmox, settings
  alembic/             migrations
frontend/
  src/
    pages/             Dashboard, ServicePage, ProxmoxPage, ConsolePage, MonitorsPage, Settings, AuthScreen
    components/        cards, editors, vault, docs, widgets, quick search, shell
    styles.css         theme variables + glass styles
```

## Roadmap

Webhooks and automations, ping (ICMP) monitors and notifications, backup/restore of the hub
database, noVNC graphical console for VMs, per-user dashboards, vault key rotation, storage
and task views for Proxmox, more integrations (qBittorrent, UniFi, Uptime Kuma, …).
