# Homelab Hub

A self-hosted portal for a Proxmox homelab: a Homepage-style dashboard, a "site" per service
(docs, encrypted vault, monitors, live widgets), and day-to-day Proxmox control (resources,
power actions, web console). Multi-user with mandatory TOTP 2FA. Built to live **inside your
tailnet only**.

| Layer    | Choice                                                                 |
|----------|------------------------------------------------------------------------|
| Backend  | FastAPI, SQLAlchemy 2, Alembic, Postgres 16                            |
| Frontend | React 18 + Vite + TypeScript, dnd-kit, xterm.js, plain CSS (glass UI)  |
| Runtime  | Docker Compose: `db` (Postgres), `api` (uvicorn), `web` (nginx + SPA)  |

---

## Quick start (Proxmox LXC)

### 1. Create the LXC

On the Proxmox host (adjust ID, storage and bridge):

```bash
pct create 120 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
  --hostname hub --cores 2 --memory 2048 --swap 512 \
  --rootfs local-lvm:16 --net0 name=eth0,bridge=vmbr0,ip=dhcp \
  --unprivileged 1 --features nesting=1,keyctl=1 --onboot 1
pct start 120
pct enter 120
```

`nesting=1,keyctl=1` is what Docker needs inside an unprivileged container.

### 2. Install Docker and Tailscale inside the LXC

```bash
apt update && apt install -y curl git
curl -fsSL https://get.docker.com | sh
curl -fsSL https://tailscale.com/install.sh | sh
```

Tailscale in an unprivileged LXC needs the TUN device. On the **Proxmox host**, add to
`/etc/pve/lxc/120.conf` and restart the container:

```
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

Then inside the LXC: `tailscale up`.

### 3. Configure and start

```bash
git clone <this repo> /opt/homelab-hub && cd /opt/homelab-hub
cp .env.example .env
sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" .env
sed -i "s|^SECRET_KEY=.*|SECRET_KEY=$(openssl rand -hex 32)|" .env
sed -i "s|^VAULT_KEY=.*|VAULT_KEY=$(openssl rand -base64 32)|" .env
# Listen only on the tailnet:
sed -i "s|^HUB_BIND=.*|HUB_BIND=$(tailscale ip -4)|" .env
docker compose up -d --build
```

Open `http://<tailscale-ip>:8080`, create the first admin, and scan the QR code with Google
Authenticator or Microsoft Authenticator.

> **Back up `.env`.** `VAULT_KEY` encrypts every vault item, TOTP secret, integration API key
> and Proxmox credential. Without it they cannot be recovered.

### Optional: HTTPS with `tailscale serve`

```bash
tailscale serve --bg 8080          # https://hub.<tailnet>.ts.net
# then in .env: COOKIE_SECURE=true and HUB_BIND=127.0.0.1
docker compose up -d
```

HTTPS also enables the browser clipboard API (the vault falls back to a legacy copy method on
plain HTTP).

---

## Connecting Proxmox

Settings → Proxmox → Add. Two auth modes:

- **API token** (recommended): Datacenter → Permissions → API Tokens. For full day-to-day
  control give the token (or its user, with privilege separation off) the `PVEVMAdmin` role on `/`
  plus `Sys.Audit`; `PVEAuditor` is enough for read-only. Example: `root@pam!hub`.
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
- Secrets at rest: AES-256-GCM with `VAULT_KEY`, purpose-bound (a vault ciphertext can't be
  swapped in as, say, a Proxmox password).
- Audit log for sign-ins, vault reveals/changes, power actions, consoles and admin changes.

---

## Development

```bash
# backend (needs a Postgres; easiest: docker compose up -d db and publish 5432)
cd backend && python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
export DATABASE_URL=postgresql+psycopg://hub:<pw>@localhost:5432/hub SECRET_KEY=... VAULT_KEY=...
alembic upgrade head && uvicorn app.main:app --reload

# frontend (proxies /api to :8000)
cd frontend && npm install && npm run dev
npm run typecheck
```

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
