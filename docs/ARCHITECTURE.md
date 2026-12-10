# Homelab Hub — How It Works

This document explains every part of Homelab Hub: what each piece does, how the pieces
talk to each other, and *why* they were built that way. Read it before changing the code.
For installation, see the [README](../README.md); for the rules agents must follow, see
[AGENTS.md](../AGENTS.md).

**Contents**

1. [The big picture](#1-the-big-picture)
2. [Containers and startup](#2-containers-and-startup)
3. [Secrets and configuration](#3-secrets-and-configuration)
4. [Authentication and sessions](#4-authentication-and-sessions)
5. [Roles and permissions](#5-roles-and-permissions)
6. [Encryption at rest](#6-encryption-at-rest)
7. [Data model](#7-data-model)
8. [Services, groups and the dashboard layout](#8-services-groups-and-the-dashboard-layout)
9. [Docs](#9-docs)
10. [Vault](#10-vault)
11. [Widgets](#11-widgets)
12. [Monitors](#12-monitors)
13. [Proxmox integration](#13-proxmox-integration)
14. [Settings, search and audit log](#14-settings-search-and-audit-log)
15. [Frontend](#15-frontend)
16. [CI, images and releases](#16-ci-images-and-releases)
17. [API reference](#17-api-reference)
18. [Design decisions and trade-offs](#18-design-decisions-and-trade-offs)
19. [Known limitations](#19-known-limitations)
20. [Extending the hub](#20-extending-the-hub)

---

## 1. The big picture

```
 Browser (tailnet / LAN)
     │  http://10.2.2.130:8080
     ▼
┌──────────────┐   /api/*  (HTTP + WebSocket)   ┌──────────────┐        ┌──────────────┐
│ web          │ ─────────────────────────────▶ │ api          │ ─────▶ │ db           │
│ nginx + SPA  │                                │ FastAPI      │  SQL   │ Postgres 16  │
└──────────────┘                                │ + monitor    │        └──────────────┘
                                                │   scheduler  │
                                                └──────┬───────┘
                                                       │ HTTPS (API token / ticket)
                     ┌─────────────────────────────────┼────────────────────────────┐
                     ▼                                 ▼                            ▼
              Proxmox VE :8006                Sonarr, Jellyfin,            Monitored hosts
              (inventory, power,              Pi-hole... (widget           (HTTP/TCP/TLS/
               termproxy console)              data)                        domain checks)
```

- The **browser** only ever talks to the `web` container. It never contacts Proxmox or
  your apps directly, so API keys and Proxmox credentials never reach the browser.
- **`web`** (nginx) serves the compiled React app and forwards everything under `/api/`
  (including WebSockets for the console) to `api`.
- **`api`** (FastAPI) holds all logic: auth, CRUD, encryption, widget fetching, the
  Proxmox client, and a background scheduler that runs health checks.
- **`db`** (Postgres) stores everything. Secrets in it are encrypted (section 6).

**Why this shape:** one backend that owns every outbound connection keeps secrets
server-side, makes a single place to enforce roles and audit, and lets the frontend stay a
pure UI. Postgres was chosen over SQLite because several users and the scheduler write
concurrently.

---

## 2. Containers and startup

Defined in [`docker-compose.yml`](../docker-compose.yml). Images come prebuilt from
GitHub Container Registry; [`docker-compose.build.yml`](../docker-compose.build.yml) swaps
in local builds.

| Service | Image | Role | Restart |
|---|---|---|---|
| `init` | `…-api` | generates missing secrets, then exits | never |
| `db` | `postgres:16-alpine` | database | unless-stopped |
| `api` | `…-api` | FastAPI app + scheduler | unless-stopped |
| `web` | `…-web` | nginx serving the SPA, proxy to `api` | unless-stopped |

**Startup order** (enforced with `depends_on` conditions):

1. `init` runs `python -m app.bootstrap` and must exit successfully.
2. `db` starts, reading its password from `/secrets/db_password`
   (`POSTGRES_PASSWORD_FILE`), and becomes healthy (`pg_isready`).
3. `api` starts: `alembic upgrade head` applies migrations, then uvicorn serves on :8000.
   The lifespan hook starts the monitor scheduler.
4. `web` starts and publishes `${HUB_BIND:-0.0.0.0}:${HUB_PORT:-8080}`.

**Volumes**

| Volume | Mounted in | Holds |
|---|---|---|
| `db-data` | `db` | the Postgres cluster |
| `secrets` | `init` (rw), `db` (ro), `api` (ro) | `db_password`, `secret_key`, `vault_key` |

**Why a separate `init` service:** Postgres needs its password *before* it initialises,
and the API needs its keys before it can import its config. A one-shot container that
runs first is the simplest way to create those files exactly once, without an `.env` or any
manual step. It reuses the API image (no extra image to build) and uses only the Python
standard library, because the app's own config would fail to load without the files it
is about to create.

**Why nginx in front:** it serves static files efficiently, handles the WebSocket upgrade
for the console, and adds security headers. It forwards `Host` as `$http_host` (with the
port), which the console's origin check relies on, and passes an upstream
`X-Forwarded-Proto` through so HTTPS set by `tailscale serve` is visible to the API.

---

## 3. Secrets and configuration

### Generated secrets — [`app/bootstrap.py`](../backend/app/bootstrap.py)

| File | Format | Mode | Used for |
|---|---|---|---|
| `db_password` | 48 hex chars | 0644 | Postgres password (must be readable by the postgres user, uid 70) |
| `secret_key` | 64 hex chars | 0600 | signing session cookies (HS256 JWT) |
| `vault_key` | base64 of 32 random bytes | 0600 | AES-256-GCM key for all encrypted data — the **recovery key** |

Files are written atomically (temp file + rename) and **never overwritten** if they already
contain a value. That is what makes restarts and image updates safe: the CI pipeline
checks that a `down`/`up` cycle prints "secrets already present".

The API image creates `/secrets` owned by uid 10001 (`hub`). A brand-new named volume
copies that ownership the first time it is mounted, which is how the non-root `init`
container can write into it.

### Runtime settings — [`app/config.py`](../backend/app/config.py)

`Settings` (pydantic-settings) reads environment variables, then a validator fills any
missing `db_password`, `secret_key`, `vault_key` from files in `SECRETS_DIR`
(default `/secrets`). Environment variables always win, which is handy in development.
It builds `DATABASE_URL` from `db_host/db_port/db_user/db_name` + the password unless one is
given. If something is still missing it fails with a message pointing at the `init`
service.

| Variable | Default | Effect |
|---|---|---|
| `SECRETS_DIR` | `/secrets` | where generated secrets live |
| `DATABASE_URL` | built | override the DB connection |
| `SESSION_HOURS` | 12 | lifetime of a full session |
| `COOKIE_SECURE` | false | force Secure cookies (otherwise automatic on HTTPS) |
| `SETUP_TOKEN` | none | if set, first-run setup requires it |
| `MONITOR_TICK_SECONDS` | 5 | how often the scheduler looks for due checks |
| `LOG_LEVEL` | info | Python log level |

Compose-level options (`HUB_PORT`, `HUB_BIND`, `HUB_VERSION`) only affect ports and the
image tag. **None are required.**

---

## 4. Authentication and sessions

Code: [`routers/auth.py`](../backend/app/routers/auth.py),
[`security.py`](../backend/app/security.py), [`deps.py`](../backend/app/deps.py).

### Session cookie

One HttpOnly cookie, `hh_session`, holds an HS256 JWT signed with `secret_key`:

```json
{ "sub": "<user id>", "sv": <session_version>, "stage": "mfa|enroll|full", "iat": …, "exp": … }
```

| Stage | Meaning | Lifetime | Can reach |
|---|---|---|---|
| `mfa` | password correct, waiting for a TOTP code | 5 min | `/auth/login/totp` |
| `enroll` | password correct, account has no 2FA yet | 15 min | `/auth/totp/setup`, `/auth/totp/enable` |
| `full` | signed in | `SESSION_HOURS` | everything the role allows |

`get_current_user` accepts only `full`. On every request the user is reloaded from the
database and the token's `sv` must equal `users.session_version`, and the account must be
active. Bumping `session_version` (password change, 2FA reset, deactivation) therefore
signs out every other session immediately, without a session table.

Cookies are `SameSite=Lax`, `Path=/`, and `Secure` when the request arrived over HTTPS
(uvicorn runs with `--proxy-headers`, so it sees nginx's `X-Forwarded-Proto`).

### Flows

```
First visit (no users)          Normal sign-in                 New user / reset 2FA
──────────────────────          ──────────────                 ────────────────────
GET  /auth/status               POST /auth/login               POST /auth/login
 → setup_required               (password)                     → stage=enroll
GET  /auth/setup/recovery-key    → stage=mfa                   POST /auth/totp/setup
 (show + confirm saved)         POST /auth/login/totp           → secret + otpauth URI (QR)
POST /auth/setup                 (code) → stage=full           POST /auth/totp/enable
 → admin, stage=enroll                                          (code) → stage=full
POST /auth/totp/setup → QR
POST /auth/totp/enable → full
```

**2FA is mandatory.** There is no code path that issues a `full` session to an account
without confirmed TOTP. *Why:* the hub holds root-level power over your lab; a password
alone is not enough even inside a tailnet.

### TOTP details

- Secrets: 32-char base32 from `pyotp.random_base32()`, stored encrypted
  (`purpose="user-totp"`). Compatible with Google/Microsoft Authenticator (SHA1, 6 digits, 30 s).
- `verify_totp` accepts the current step and ±1 step (clock drift) and compares in
  constant time.
- **Replay protection:** the matched time-step is stored in `users.totp_last_counter`; a
  code from the same or an earlier step is rejected. *Why:* stops a shoulder-surfed or
  intercepted code from being reused within its 30–90 s window.
- `/auth/totp/setup` is only callable while 2FA is not yet enabled. The frontend guards
  it with a ref so React StrictMode cannot fire it twice and desync the QR code from the
  stored secret.

### Passwords and brute force

- Argon2id via `argon2-cffi` defaults. Minimum length 10.
- Unknown usernames are verified against a dummy hash so response time doesn't reveal
  which usernames exist; the error message is identical.
- In-memory throttle: 10 attempts per 5 minutes per IP and per username for login, and
  per user for TOTP and recovery-key checks. *Trade-off:* it resets when the API restarts
  and is per-process; fine for a single-container homelab app.

### First-run setup

`POST /auth/setup` only works while the `users` table is empty. It creates the admin,
seeds two groups ("Infrastructure", "Media") and a clock widget, and returns an `enroll`
session. If `SETUP_TOKEN` is set it must match. *Why no token by default:* the hub is
reachable only from your tailnet/LAN and you are the one opening it first; the token exists
for setups where that isn't true.

### CSRF

Middleware in [`main.py`](../backend/app/main.py) rejects any `POST/PUT/PATCH/DELETE`
under `/api/` that lacks `X-Requested-With: homelab-hub` (403). Browsers cannot add a
custom header cross-site without a CORS preflight, which the API never approves. Combined
with `SameSite=Lax` cookies this blocks cross-site request forgery. The frontend's
[`lib/api.ts`](../frontend/src/lib/api.ts) adds the header to every call.

---

## 5. Roles and permissions

Three roles, ranked `viewer < editor < admin`, enforced with
`require_role("<role>")` dependencies.

| Capability | viewer | editor | admin |
|---|:-:|:-:|:-:|
| Dashboard, service pages, docs (read), monitors (read), search | ✓ | ✓ | ✓ |
| Proxmox inventory and guest status | ✓ | ✓ | ✓ |
| Create/edit services, groups, layout, docs, widgets, monitors | | ✓ | ✓ |
| Vault: list, add, edit, reveal, TOTP codes | | ✓ | ✓ |
| Proxmox power actions | | ✓ | ✓ |
| Console (LXC, VM serial, node shell) | | | ✓ |
| Proxmox connections, users, appearance, audit log, recovery key | | | ✓ |

*Why viewers can't see the vault at all:* a viewer account is meant for family or a
wall display; secrets should never be one click away for them. *Why consoles are
admin-only:* a console is effectively root on a guest.

Admins cannot demote, disable or delete themselves (prevents locking the hub out).

---

## 6. Encryption at rest

Code: [`app/crypto.py`](../backend/app/crypto.py).

- **Algorithm:** AES-256-GCM (authenticated encryption) from `cryptography`.
- **Key:** `vault_key` (32 bytes). Loaded once at import; the app refuses to start if it
  doesn't decode to exactly 32 bytes.
- **Format:** `v1:` + base64(12-byte random nonce ‖ ciphertext+tag). The `v1` prefix
  leaves room for key rotation or algorithm changes later.
- **Purpose binding:** every call passes a purpose string used as GCM associated data:

| Purpose | What it protects | Column |
|---|---|---|
| `user-totp` | users' 2FA secrets | `users.totp_secret_enc` |
| `vault` | vault item payloads | `vault_items.encrypted_value` |
| `widget` | widget API keys / passwords | `widgets.secret_config_enc` |
| `proxmox` | Proxmox token secret / password | `proxmox_connections.secret_enc` |

  *Why:* a ciphertext copied from one column to another fails to decrypt, so a bug or an
  attacker with write access can't, say, swap a vault blob into the Proxmox password field
  and have it used.

**The recovery key** shown on first visit *is* `vault_key`. If the server is rebuilt, the
database backup plus this key restores every secret. Losing it means those secrets are
gone (passwords and sessions still work, since those are hashed/signed, not encrypted).

---

## 7. Data model

Code: [`app/models.py`](../backend/app/models.py); migration
[`alembic/versions/0001_initial.py`](../backend/alembic/versions/0001_initial.py).

```
users ─┐
       ├─< audit_log
       │
service_groups ─< services ─┬─< docs
                    │       ├─< vault_items
proxmox_connections ┘       ├─< widgets      (service_id NULL = dashboard header widget)
 (optional link)            └─< monitors ─< monitor_results
                                 (service_id NULL = standalone monitor)
app_settings (key → JSONB)
```

| Table | Key columns | Notes |
|---|---|---|
| `users` | username (unique), password_hash, totp_secret_enc, totp_enabled, totp_last_counter, role, is_active, session_version, preferences (JSONB) | |
| `service_groups` | name, icon, position, collapsed, columns | `columns` = cards per row (1–8) |
| `services` | name, slug (unique), icon, url, description, ip, notes, tags (JSONB), position, show_on_dashboard, proxmox_connection_id/node/kind/vmid, created_by | deleting a group sets `group_id` NULL |
| `docs` | service_id, title, content (markdown), position, updated_by | cascade-deleted with the service |
| `vault_items` | service_id, type (password/totp/note), name, encrypted_value | everything but name/type is inside the ciphertext |
| `widgets` | service_id?, type, title, area (card/header), config (JSONB), secret_config_enc, position | |
| `monitors` | service_id?, name, type, target, interval/timeout, expected_status, config (JSONB), enabled, status, last_checked, last_latency_ms, last_message | latest result denormalised for fast dashboards |
| `monitor_results` | monitor_id, checked_at, status, latency_ms, message | 7-day history, indexed on (monitor_id, checked_at) |
| `proxmox_connections` | name, base_url, auth_mode, token_id, username, secret_enc, verify_tls | |
| `app_settings` | key, value (JSONB) | currently `appearance` |
| `audit_log` | user_id, action, target, detail (JSONB), ip, created_at | |

**Why JSONB for `config`, `tags`, `preferences`:** widget and monitor options differ per
type and grow over time. Storing them as JSONB avoids a migration for every new
integration while the core, queryable fields stay real columns.

**Migrations** run on every API start (`alembic upgrade head`). Schema changes must update
`models.py` and add a migration in the same commit.

---

## 8. Services, groups and the dashboard layout

Code: [`routers/services.py`](../backend/app/routers/services.py).

- A **service** is a "site": metadata plus its docs, vault, widgets, monitors and an
  optional link to a Proxmox guest.
- **Slugs** are generated from the name (`Smoke Test` → `smoke-test`, then `-2`, `-3` on
  collisions) and regenerated on rename. URLs are `/s/<slug>`; the API accepts either the
  slug or the numeric id.
- `GET /dashboard` returns all groups, all services (with their monitors' latest status and
  their widgets) and the header widgets in **one request**. *Why:* the dashboard is the most
  visited page; one round trip keeps it fast and avoids N+1 queries (relationships are
  loaded with `selectinload`).
- `PUT /layout` saves a whole drag-and-drop result at once:
  `{groups: [{id, service_ids: [...]}, ...], ungrouped: [...]}`. Array order becomes
  `position`; a service listed under a group gets that `group_id`. *Why one call:* a drag
  can change positions in two groups; saving the full picture atomically is simpler and
  can't leave half-applied orderings.
- The dashboard card shows the **worst** status among a service's monitors
  (down > warn > unknown > up), its first latency, and the first stats widget.

---

## 9. Docs

Code: [`routers/docs.py`](../backend/app/routers/docs.py),
[`components/DocsPanel.tsx`](../frontend/src/components/DocsPanel.tsx).

Markdown pages per service (runbooks). The editor is a side-by-side textarea + live
preview, `⌘S`/`Ctrl+S` saves. The first page is pre-filled with a runbook template
(access, restart, update, backups, known issues). Rendering uses `react-markdown` +
`remark-gfm` (tables, task lists); raw HTML is **not** rendered, so a doc can't inject
scripts. Docs are searchable (title and content).

---

## 10. Vault

Code: [`routers/vault.py`](../backend/app/routers/vault.py),
[`components/VaultPanel.tsx`](../frontend/src/components/VaultPanel.tsx).

**Item types**

| Type | Secret field holds | Extra |
|---|---|---|
| `password` | the password | username, URL, notes |
| `totp` | base32 seed **or** an `otpauth://` URI | issuer/digits/period/algorithm parsed from the URI |
| `note` | the note body | |

**Storage:** the whole payload `{username, url, notes, secret, totp}` is one AES-GCM
ciphertext; only `name` and `type` are plaintext (so lists and search work).

**Access rules**

- List (`GET /services/{id}/vault`) returns metadata and usernames, **never** secrets or
  TOTP seeds.
- `POST /vault/{id}/reveal` returns the secret and writes `vault.reveal` to the audit log.
  It's a POST so it goes through the CSRF guard and can't be triggered by a link or image.
- `GET /vault/{id}/totp` returns only the current code and seconds remaining, computed
  server-side; the seed never leaves the server. Not audited, because the UI refreshes it
  every 30 s.
- Updating with `secret: null` keeps the existing secret, so editing a username doesn't
  require re-typing the password.

**Copy to clipboard:** `navigator.clipboard` only works on HTTPS or localhost. Over plain
HTTP (e.g. `http://10.2.2.130:8080`) the UI falls back to a hidden textarea +
`document.execCommand("copy")`.

---

## 11. Widgets

Code: [`widgets/registry.py`](../backend/app/widgets/registry.py),
[`widgets/engine.py`](../backend/app/widgets/engine.py),
[`routers/widgets.py`](../backend/app/routers/widgets.py),
[`components/WidgetView.tsx`](../frontend/src/components/WidgetView.tsx),
[`components/WidgetEditor.tsx`](../frontend/src/components/WidgetEditor.tsx).

### Three kinds

| Kind | Where it runs | Examples |
|---|---|---|
| `api` | backend fetches the app's API | Sonarr, Jellyfin, Pi-hole, custom API |
| `internal` | backend computes from hub data | Proxmox summary, monitor summary |
| `frontend` | browser only | clock & greeting, web search, markdown, iframe |

Widgets attached to a service show on its card (first one) and its page (all);
widgets with no service are **header widgets** across the top of the dashboard.

### Declarative integrations

Each integration is a `WidgetDef`: the form fields to ask for, how to authenticate, which
requests to make, and which values to pull out. Example:

```python
WidgetDef(
    "sonarr", "Sonarr", "media", icon="sonarr",
    fields=[URL, api_key(), INSECURE],
    auth={"type": "header", "name": "X-Api-Key", "field": "key"},
    requests={"wanted": "/api/v3/wanted/missing?pageSize=1",
              "queue":  "/api/v3/queue/status",
              "series": "/api/v3/series"},
    stats=[Stat("Wanted", "wanted.totalRecords"),
           Stat("Queued", "queue.totalCount"),
           Stat("Series", "series", "count")],
)
```

- **Paths** are dotted: the first segment is the request id, the rest walks the JSON;
  numeric segments index lists (`endpoints.0.Snapshots.0.RunningContainerCount`).
- **Functions:** `value`, `count` (list length), `sum:<field>`, `count_where:<field>=<value>`
  (value coerced to bool/number when it looks like one).
- **Formats** (applied in the browser): `number` (compact above 10 000), `text`, `bytes`,
  `bytes_per_sec`, `percent`, `duration_s`.
- **Auth styles:** `none`, `header`, `query`, `bearer`, `basic`, plus two login flows:
  `pihole6` (POST `/api/auth` → `X-FTL-SID`, session deleted afterwards because Pi-hole
  limits sessions) and `npm` (POST `/api/tokens` → bearer).

*Why declarative:* Homepage supports dozens of apps; writing a Python class per app would
be a lot of near-identical code. With definitions, adding an app is ~10 lines, and the
**editor form is generated from the same definition** (`GET /widgets/types`), so no
frontend change is needed.

**Built-ins:** Sonarr, Radarr, Lidarr, Readarr, Prowlarr, Bazarr, Overseerr/Jellyseerr,
Jellyfin, Emby, Plex, Tautulli, Immich, SABnzbd, Pi-hole v6, AdGuard Home, Nginx Proxy
Manager, Portainer, Home Assistant, Speedtest Tracker, Custom API, Proxmox summary,
Monitor summary, Clock, Web search, Markdown, Iframe.

**Custom API widget:** you give a full endpoint URL, optional method and headers (headers
are stored encrypted), and a JSON list of `{"label", "path", "fn", "fmt"}`. It runs through
the same engine with a single request named `main`.

### Data flow and secrets

1. Editor submits all field values. `_split` moves fields marked `secret=True` into
   `secret_config_enc` (encrypted, `purpose="widget"`); the rest go to `config`.
2. Responses only include `secrets_set: ["key", …]`, never values. Leaving a secret field
   blank on edit keeps the stored value.
3. `GET /widgets/{id}/data` merges config + decrypted secrets, defaults `url` to the
   service's URL, runs the definition, and returns `{items: [{label, value, fmt}], error}`.
   Results are cached in memory for **15 s** per widget, so many open dashboards don't
   hammer your apps.
4. Errors (bad key → "401: check the API key", timeouts, wrong URL) come back as `error`
   and are shown on the card instead of breaking the page.
5. The browser polls each stats widget every 30 s while the tab is visible.

---

## 12. Monitors

Code: [`app/monitoring.py`](../backend/app/monitoring.py),
[`routers/monitors.py`](../backend/app/routers/monitors.py).

### Check types

| Type | Target | Up when | Warn | Message |
|---|---|---|---|---|
| `http` | full URL | status < 400, or equals `expected_status`; body contains `keyword` if set | — | `HTTP 200` |
| `tcp` | `host:port` | connection opens | — | `connected to host:port` |
| `tls` | `host[:port]` (443) | certificate valid | expires in < `warn_days` (14) | days to expiry |
| `domain` | domain | DNS resolves and registration not expired (RDAP via rdap.org) | expires in < `warn_days` (30) | DNS + days to expiry |

Options live in `monitors.config`: `method`, `keyword`, `verify_tls` (http);
`warn_days` (tls/domain). Every failure (exception, timeout, unknown type) becomes `down`
with a readable message, so the scheduler never crashes on one bad target.

### Scheduler

`MonitorRunner` starts in the FastAPI lifespan:

1. Every `MONITOR_TICK_SECONDS` (5 s) it loads enabled monitors whose
   `last_checked + max(interval, 10 s)` has passed.
2. Each due check runs as an asyncio task, at most **20 concurrently** (semaphore). An
   in-flight set prevents a slow check from being started twice; tasks are kept in a set so
   they aren't garbage-collected mid-run.
3. The result updates the monitor's `status/last_*` columns and appends a
   `monitor_results` row. Roughly 1 in 50 saves prunes history older than 7 days.
4. DB work runs in threads (`asyncio.to_thread`) because the ORM is synchronous.

*Why in-process instead of a separate worker:* one less container to run and monitor.
The trade-off is that you should run a single `api` replica (which is the default).

Editing a monitor clears `last_checked`, so the new settings are checked on the next tick.
`POST /monitors/{id}/run` checks immediately.

---

## 13. Proxmox integration

Code: [`app/proxmox.py`](../backend/app/proxmox.py),
[`routers/proxmox.py`](../backend/app/routers/proxmox.py),
[`pages/ProxmoxPage.tsx`](../frontend/src/pages/ProxmoxPage.tsx),
[`components/GuestPanel.tsx`](../frontend/src/components/GuestPanel.tsx),
[`pages/ConsolePage.tsx`](../frontend/src/pages/ConsolePage.tsx).

### Connections and auth

Several Proxmox hosts/clusters can be added (Settings → Proxmox, admin). Secrets are
encrypted with `purpose="proxmox"`. Saving runs `GET /version` as a connection test.

| Mode | Header sent | Notes |
|---|---|---|
| `token` | `Authorization: PVEAPIToken=<user@realm!id>=<secret>` | recommended; no CSRF token needed |
| `password` | `Cookie: PVEAuthCookie=<ticket>` (+ `CSRFPreventionToken` on writes) | ticket from `/access/ticket`, cached 1 h (they last 2 h), dropped on 401 or when the connection is edited |

Recommended privileges (see README): `VM.Audit`, `Sys.Audit`, `Datastore.Audit`,
`VM.PowerMgmt`, `VM.Console` on `/`.

TLS verification is off by default because Proxmox ships a self-signed certificate.

### Inventory and actions

- `GET /proxmox/resources` calls `/cluster/resources` on every connection in parallel and
  splits the result into nodes, guests (sorted by VMID) and storage. A failing connection
  returns `error` instead of failing the whole response. The Proxmox page polls it every
  10 s.
- `GET /proxmox/{conn}/{node}/{kind}/{vmid}` fetches `status/current`, `config` and one
  hour of `rrddata` in parallel (used by the service page's guest panel).
- `POST …/action` with `start|stop|shutdown|reboot|suspend|resume` calls
  `status/<action>`, returns the task UPID, and is audited. The UI asks for confirmation on
  stop/shutdown/reboot.
- Node names are validated against `^[A-Za-z0-9.-]{1,64}$` and kinds against `lxc|qemu`
  before they are put into a Proxmox URL.

### Console

The console reuses the protocol of Proxmox's own xterm.js console (termproxy):

```
Browser (xterm.js)             api                              Proxmox
──────────────────             ───                              ───────
WS /api/proxmox/…/console ──▶  check cookie: full session,
                               admin, same Origin as Host
                               POST …/termproxy ─────────────▶  {port, ticket, user}
                               WS …/vncwebsocket?port&vncticket
                                 (subprotocol "binary",
                                  same auth header) ──────────▶
                               send "<user>:<ticket>\n" ─────▶  "OK"
{"type":"data","data":"ls"} ─▶ "0:<bytelen>:ls" ─────────────▶
                          ◀─── raw terminal bytes ◀──────────── output
{"type":"resize",cols,rows} ─▶ "1:<cols>:<rows>:" ───────────▶
                               every 30 s: "2" (keepalive) ──▶
```

- *Why proxy instead of embedding Proxmox's console page:* the browser would need its own
  Proxmox login and direct network access to :8006, and Proxmox's cookies/CSRF don't work
  across origins. Proxying keeps one login (the hub's, with 2FA) and keeps Proxmox
  credentials server-side.
- The browser↔hub protocol is JSON so it's easy to read and extend; the hub translates to
  termproxy's framing (byte length is UTF-8 length).
- Each console session is audited (`proxmox.console`).
- Kinds: `lxc` (works out of the box), `qemu` (needs a serial console in the VM:
  `qm set <id> -serial0 socket` + `console=ttyS0`), `node` (host shell; needs `Sys.Console`,
  and Proxmox only gives a root shell to `root@pam`).
- Some PVE versions reject API tokens on `vncwebsocket`; the hub then prints a hint to use
  password auth for that connection.

### Linking guests to services

A service can store `{connection_id, node, kind, vmid}`. Its page then shows a live guest
panel (status, CPU/RAM/disk meters, uptime) with the same power buttons and a console link.

---

## 14. Settings, search and audit log

Code: [`routers/settings.py`](../backend/app/routers/settings.py).

- **Appearance** (`app_settings["appearance"]`): title, theme (auto/light/dark), accent
  colour, wallpaper (preset or image URL), glass blur and opacity, card density, show
  descriptions. Readable by everyone, editable by admins. Unknown keys are dropped. The
  frontend applies changes live as a preview before saving.
- **Per-user preferences** (`PUT /me/preferences`): JSONB merged into `users.preferences`,
  reserved for per-user UI options.
- **Search** (`GET /search?q=`): case-insensitive `ILIKE` over service name/description/
  IP/URL, doc title/content, and vault item **names** (editors+ only). The quick-search
  palette adds Proxmox guests client-side from one inventory fetch and the app's pages.
  *Why ILIKE, not full-text search:* a homelab has hundreds of rows at most; simple and
  predictable beats tuned ranking here.
- **Audit log** (`GET /audit`, admin): sign-ins and failures, setup, password/2FA changes,
  recovery-key views, user changes, service create/update/delete, vault create/update/
  delete/reveal, Proxmox connection changes, power actions, console sessions. Each row
  stores user, action, target, details and client IP.

---

## 15. Frontend

React 18 + TypeScript, built by Vite into static files; plain CSS, no UI framework.

```
src/
  main.tsx          router + AuthProvider
  App.tsx           unauthenticated → AuthScreen; otherwise ThemeProvider + Shell + routes
  auth.tsx          AuthProvider: GET /auth/status, re-checks on any 401 ("hub:unauthorized" event)
  theme.tsx         ThemeProvider: loads appearance, sets CSS variables, light/dark; Wallpaper
  lib/api.ts        fetch wrapper (same-origin cookies, CSRF header, error messages) + all types
  lib/format.ts     bytes, durations, percentages, "time ago"
  components/       Shell (sidebar, phone tab bar, ⌘K), QuickSearch, ServiceCard, ServiceEditor,
                    WidgetView/WidgetEditor, MonitorEditor, GuestPanel, DocsPanel, VaultPanel, common
  pages/            AuthScreen, Dashboard, ServicePage, ProxmoxPage, ConsolePage, MonitorsPage, SettingsPage
  styles.css        theme variables, glass surfaces, layout
```

| Route | Page |
|---|---|
| `/` | Dashboard |
| `/s/:slug` (`?tab=docs\|vault`, `&doc=<id>`) | Service page |
| `/proxmox` | Nodes and guests |
| `/console/:conn/:node/:kind/:vmid` | Full-page console |
| `/monitors` | All monitors with history sparkline |
| `/settings/{appearance,account,proxmox,users,audit}` | Settings |

**Look and feel.** The "liquid glass" style is one `.glass` class:
`rgba(var(--glass-rgb), var(--glass-opacity))` background + `backdrop-filter: blur(var(--glass-blur)) saturate(180%)`
+ a light inner top edge + soft shadow, over a gradient wallpaper. Every value is a CSS
variable that `ThemeProvider` sets from the appearance settings, which is what makes the
look customisable from the UI without rebuilding. System font stack starts with SF Pro.

**Dashboard editing** uses `@dnd-kit`: each group is a `SortableContext` with a droppable
zone (so empty groups accept drops), `onDragOver` moves a card between groups live,
`onDragEnd` reorders within a group, and the result is saved with `PUT /layout`. Groups are
reordered with up/down buttons (nested drag-and-drop was not worth the complexity).
Polling pauses while editing so a refresh can't undo a drag in progress.

**Polling, not push.** `usePoll` runs a function on an interval only while the tab is
visible: dashboard 30 s, widgets 30 s, Proxmox page 10 s, guest panel 10 s, monitors 15 s.
*Why:* simpler than WebSockets for every view, and the server caches widget data anyway.

**Service icons** accept an image URL or a [dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
name (fetched from jsDelivr), falling back to a coloured letter.

**Mobile.** Below 760 px the sidebar becomes a bottom tab bar with only Home, Status and
Search; Proxmox actions and admin pages are hidden (`.desktop-only`). This matches the
goal "mobile for status and quick links, desktop for control".

**Type checking** runs in CI (`npm run typecheck`) but not in the Docker build
(`vite build` only), so a type error can't block deploying a fix; CI still catches it.

---

## 16. CI, images and releases

Workflow: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). Runs on every push to
`main`, every pull request, and manually.

| Job | Steps |
|---|---|
| **Frontend typecheck** | `npm install`, `npm run typecheck` |
| **Build, smoke test, publish images** | build both images → start the stack with **no configuration** → run [`scripts/smoke_test.py`](../scripts/smoke_test.py) → `down`/`up` and confirm secrets persisted → on `main`, push images to GHCR |

The smoke test walks the real first-visit flow and every major API: SPA served, setup
required, recovery key offered, CSRF guard, admin creation, enrol-only session blocked,
TOTP enrolment (computes real codes with `pyotp`), setup endpoints closed afterwards,
dashboard seed data, services by slug, docs, vault (secret absent from list, reveal works,
TOTP codes), HTTP and TCP monitors, widget types, a custom API widget and the monitor
widget returning data, search, Proxmox inventory, appearance settings, the audit log, and
logout → password → TOTP prompt.

**Images:** `ghcr.io/iancrowder23-ship-it/homelab-management-hub-api` and `…-web`, tagged
`latest` and the short commit SHA. They carry an
`org.opencontainers.image.source` label linking them to the repo. Pin a version with
`HUB_VERSION=<sha>`; update with `docker compose pull && docker compose up -d`.

---

## 17. API reference

All paths are under `/api`. Interactive docs: `http://<hub>:8080/api/docs`.
"Role" is the minimum role; "—" means no sign-in needed.

### Auth

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/auth/status` | — | setup required?, current stage and user |
| GET | `/auth/setup/recovery-key` | — | recovery key, only while no users exist |
| POST | `/auth/setup` | — | create first admin (only while no users exist) |
| POST | `/auth/login` | — | password step → `totp` or `enroll` |
| POST | `/auth/login/totp` | mfa stage | code → full session |
| POST | `/auth/totp/setup` | enroll stage | new secret + otpauth URI |
| POST | `/auth/totp/enable` | enroll stage | confirm code → full session |
| POST | `/auth/logout` | — | clear cookie |
| GET | `/auth/me` | viewer | current user |
| POST | `/auth/password` | viewer | change own password (signs out other sessions) |
| POST | `/auth/totp/reset` | viewer | password + code → re-enrol 2FA |
| POST | `/auth/recovery-key` | admin | password + code → recovery key (audited) |

### Users

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/users` | admin | list |
| POST | `/users` | admin | create (user enrols 2FA at first sign-in) |
| PATCH | `/users/{id}` | admin | name, role, active, password, `reset_totp` |
| DELETE | `/users/{id}` | admin | delete |
| PUT | `/me/preferences` | viewer | merge own preferences |

### Dashboard, groups, services

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/dashboard` | viewer | groups + services + header widgets |
| PUT | `/layout` | editor | save group order and card placement |
| POST | `/groups` | editor | create group |
| PATCH | `/groups/{id}` | editor | rename, columns, collapsed, icon |
| DELETE | `/groups/{id}` | editor | delete (services become ungrouped) |
| GET | `/services` | viewer | all services |
| GET | `/services/{id or slug}` | viewer | one service with notes |
| POST | `/services` | editor | create |
| PUT | `/services/{id}` | editor | update (slug follows the name) |
| DELETE | `/services/{id}` | editor | delete with its docs, vault, widgets, monitors |

### Docs and vault

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/services/{id}/docs` | viewer | list pages |
| POST | `/services/{id}/docs` | editor | create page |
| PUT | `/docs/{id}` | editor | update page |
| DELETE | `/docs/{id}` | editor | delete page |
| GET | `/services/{id}/vault` | editor | list items (no secrets) |
| POST | `/services/{id}/vault` | editor | add item |
| PUT | `/vault/{id}` | editor | update (`secret: null` keeps it) |
| DELETE | `/vault/{id}` | editor | delete |
| POST | `/vault/{id}/reveal` | editor | secret value (audited) |
| GET | `/vault/{id}/totp` | editor | current code + seconds left |

### Widgets and monitors

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/widgets/types` | viewer | registry (drives the editor form) |
| POST | `/widgets` | editor | create |
| PUT | `/widgets/order` | editor | reorder by id list |
| PUT | `/widgets/{id}` | editor | update (blank secrets kept) |
| DELETE | `/widgets/{id}` | editor | delete |
| GET | `/widgets/{id}/data` | viewer | live values (cached 15 s) |
| GET | `/monitors` (`?service_id=`) | viewer | list |
| POST | `/monitors` | editor | create |
| PUT | `/monitors/{id}` | editor | update (re-checks next tick) |
| DELETE | `/monitors/{id}` | editor | delete |
| GET | `/monitors/{id}/results` (`?limit=`) | viewer | history, oldest first |
| POST | `/monitors/{id}/run` | editor | check now |

### Proxmox

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/proxmox/connections` | viewer | list (no secrets) |
| POST | `/proxmox/connections` | admin | add |
| PUT | `/proxmox/connections/{id}` | admin | update (blank secret kept) |
| DELETE | `/proxmox/connections/{id}` | admin | remove |
| POST | `/proxmox/connections/{id}/test` | admin | `GET /version` |
| GET | `/proxmox/resources` | viewer | nodes, guests, storage for all connections |
| GET | `/proxmox/{conn}/{node}/{kind}/{vmid}` | viewer | status, config, 1 h RRD |
| POST | `/proxmox/{conn}/{node}/{kind}/{vmid}/action` | editor | power action (audited) |
| WS | `/proxmox/{conn}/{node}/{kind}/{vmid}/console` | admin | terminal (audited); `kind=node` for host shell |

### Settings, search, audit, health

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/settings` | viewer | appearance |
| PUT | `/settings/appearance` | admin | update appearance |
| GET | `/search?q=` | viewer | services, docs, vault names (editor+) |
| GET | `/audit` (`?limit=`) | admin | latest audit entries |
| GET | `/health` | — | liveness (used by healthchecks and CI) |

---

## 18. Design decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| FastAPI + sync SQLAlchemy | clear code, typed request models, automatic API docs; sync ORM is simpler than async | async endpoints hop to threads for DB work |
| React + plain CSS | full control over the glass look; no framework theme to fight | more CSS to maintain by hand |
| Postgres | concurrent writers (users + scheduler), JSONB for flexible config | one more container than SQLite |
| Generated secrets in a volume | zero manual setup, no secrets in git or `.env` | the `secrets` volume must be backed up with the database |
| Recovery key = vault key | one thing to save; restoring needs only DB + key | anyone with the key and a DB dump can decrypt the vault |
| Mandatory TOTP for everyone | the hub controls your infrastructure | every user needs an authenticator app |
| Stateless JWT + `session_version` | no session table; instant "sign out everywhere" | can't list or revoke one single session |
| Custom-header CSRF guard | simple and robust for a same-origin SPA | API clients must send the header too |
| Declarative widgets | dozens of integrations with little code; auto-generated forms | complex APIs (multi-step, cookies) need a new auth type |
| In-process scheduler | no extra worker container | run one `api` replica |
| Polling instead of push | simple, cache-friendly | updates are up to 10–30 s old |
| Proxied console | one login with 2FA, credentials stay server-side | depends on Proxmox's termproxy protocol |
| Prebuilt GHCR images | paste one file and run; CI proves each image works | public images (the code is public anyway; no secrets are baked in) |

---

## 19. Known limitations

- **Not yet built:** webhooks/automations, alerts/notifications for monitors, ICMP ping
  checks, a graphical (noVNC) console for VMs, per-user dashboards, vault key rotation,
  Proxmox storage/task/backup views, backup/restore from the UI.
- Login throttling is in memory and resets on API restart.
- Widget API paths for some apps vary by version (Speedtest Tracker, Immich, Portainer);
  the error on the card says what failed.
- The console's token auth depends on the PVE version; password mode is the fallback.
- One `api` replica is assumed (scheduler, widget cache, throttle are per process).
- Domain monitors call the public `rdap.org` service with the domain name being checked.

---

## 20. Extending the hub

**Add an integration widget:** append a `WidgetDef` to `DEFS` in
`backend/app/widgets/registry.py` (fields, auth, requests, stats). If the app needs a
login step, add an auth type to `_auth()` in `engine.py`. No frontend change needed.

**Add a monitor type:** write `async def check_<type>(m: Snapshot) -> Result` in
`monitoring.py`, add it to `CHECKS`, allow it in `MonitorIn.type`'s pattern, and add the
option + hint in `MonitorEditor.tsx`.

**Add a column or table:** edit `models.py`, then `alembic revision --autogenerate -m "…"`
in a dev environment, review the generated file, and commit both together.

**Store a new kind of secret:** use `encrypt_str`/`encrypt_json` with a new purpose
string; never return it from a list endpoint; add an explicit, audited reveal if users
need to see it.

**Add an API route:** put it in the matching router with a `require_role(...)` dependency;
call it from the frontend through `lib/api.ts`; add a check to `scripts/smoke_test.py` so CI
covers it.

**Run the full check locally:**
`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`, then
`pip install pyotp && python scripts/smoke_test.py`.
