# Homelab Hub — How It Works

This document explains every part of Homelab Hub: what each piece does, how the pieces
talk to each other, and *why* they were built that way. Read it before changing the code.
For installation, see the [README](../README.md); for what changed between versions, see
the [CHANGELOG](../CHANGELOG.md); for the rules agents must follow, see
[AGENTS.md](../AGENTS.md).

**Contents**

1. [The big picture](#1-the-big-picture)
2. [Containers and startup](#2-containers-and-startup)
3. [Secrets and configuration](#3-secrets-and-configuration)
4. [Authentication and sessions](#4-authentication-and-sessions)
5. [Roles and permissions](#5-roles-and-permissions)
6. [Encryption at rest](#6-encryption-at-rest)
7. [Data model](#7-data-model)
8. [Services, groups and the Services page](#8-services-groups-and-the-services-page)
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
21. [Grafana and Prometheus](#21-grafana-and-prometheus)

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
              (inventory, power,              Pi-hole... (widget           (HTTP/TCP/ping/
               backups, consoles)              data)                        TLS/domain checks)

  api also sends alerts to notification channels (ntfy, Discord, email, webhooks, …).
```

- The **browser** only ever talks to the `web` container. It never contacts Proxmox or
  your apps directly, so API keys and Proxmox credentials never reach the browser.
- **`web`** (nginx) serves the compiled React app and forwards everything under `/api/`
  (including WebSockets for the console) to `api`.
- **`api`** (FastAPI) holds all logic: auth, CRUD, encryption, widget fetching, the
  Proxmox client, notifications, backup/restore, and a background scheduler that runs
  health checks.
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
| `secrets` | `init` (rw), `db` (ro), `api` (rw, for key rotation) | `db_password`, `secret_key`, `vault_key` |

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
It also routes `/grafana/` to the API, which serves Grafana through the hub (§21).

---

## 3. Secrets and configuration

### Generated secrets — [`app/bootstrap.py`](../backend/app/bootstrap.py)

| File | Format | Mode | Used for |
|---|---|---|---|
| `db_password` | 48 hex chars | 0644 | Postgres password (must be readable by the postgres user, uid 70) |
| `secret_key` | 64 hex chars | 0600 | signing session cookies (HS256 JWT) |
| `vault_key` | base64 of 32 random bytes | 0600 | AES-256-GCM key for all encrypted data — the **recovery key** |
| `vault_key.new` | same | 0600 | only exists while a key rotation is in progress (see §6) |

Files are written atomically (temp file + rename) and **never overwritten** if they already
contain a value. That is what makes restarts and image updates safe: the CI pipeline
checks that a `down`/`up` cycle prints "secrets already present".

The API image creates `/secrets` owned by uid 10001 (`hub`). A brand-new named volume
copies that ownership the first time it is mounted, which is how the non-root `init`
container can write into it. The `api` container mounts the volume read-write (only `db`
mounts it read-only) because key rotation replaces `vault_key`.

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
| `CLOUDFLARE_API_URL` | `https://api.cloudflare.com/client/v4` | where Cloudflare calls go (the smoke test points it at a mock) |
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
{ "sub": "<user id>", "sv": <session_version>, "stage": "mfa|enroll|full", "sid": "<session id>", "iat": …, "exp": … }
```

| Stage | Meaning | Lifetime | Can reach |
|---|---|---|---|
| `mfa` | password correct, waiting for a TOTP code | 5 min | `/auth/login/totp` |
| `enroll` | password correct, account has no 2FA yet | 15 min | `/auth/totp/setup`, `/auth/totp/enable` |
| `full` | signed in | `SESSION_HOURS` | everything the role allows |

`get_current_user` accepts only `full`. On every request the user is reloaded from the
database and the token's `sv` must equal `users.session_version`, and the account must be
active. Bumping `session_version` (password change, 2FA reset, deactivation) therefore
signs out every other session immediately.

**Signed-in devices** ([`app/sessions.py`](../backend/app/sessions.py)): a `full` sign-in also
creates a row in `sessions` (random id, user agent, IP, created/last-seen, expiry) and puts its
id in the token as `sid`. A `full` token is only accepted while its row exists, so Settings →
Account can list devices and sign out one of them (`DELETE /auth/sessions/{sid}`, audited as
`auth.session_revoked`). `last_seen_at` is written at most every 5 minutes. Password changes,
2FA resets, "sign out everywhere" and deactivation delete the rows too. Sessions and login
attempts are never in hub backups; a restore keeps the current admin's row.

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

**2FA is mandatory, except where an admin turns it off for one viewer or editor.** The only
code path that issues a `full` session without confirmed TOTP is `POST /auth/login` for an
account with `users.totp_required = false`: it returns `{"next": "done"}` and signs them straight
in (audited as `auth.login` with `{"second_step": "exempt"}`). *Why mandatory by default:* the
hub holds root-level power over your lab; a password alone is not enough even inside a tailnet.
*Why the exception (owner's call, 2026-12-12):* family members on a viewer account found the
authenticator a barrier for a dashboard they only look at.

- Set with `PATCH /users/{id}` (or `POST /users`) `{"totp_required": false}`, admin only.
  Audited as `user.totp_exempted` / `user.totp_required`, both sent to "security" channels.
- **Admins can never be exempt:** they hold the recovery key, backups, user management and
  every step-up check (`reauthenticate` needs a TOTP code). The API refuses
  `totp_required: false` for an admin, and refuses promoting an exempt user to admin unless the
  same request sets `totp_required: true`. The login check also tests the role.
- Turning the requirement off keeps any TOTP they already enrolled (it is just not asked
  for), so turning it back on doesn't force a new QR scan. Turning it back on bumps
  `session_version` and ends their sessions, so their next sign-in asks for a code, or for
  enrolment if they never set one up.
- An exempt account without TOTP can't add passkeys (adding one needs a code, and a passkey
  only ever replaces the code).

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

### Passkeys — [`routers/passkeys.py`](../backend/app/routers/passkeys.py)

A passkey (WebAuthn, via `py_webauthn`) can stand in for the TOTP code **at the second step
only**. After the password, `POST /auth/login` returns `{"next": "totp", "passkey": true}` when
the user has one, and the sign-in screen offers "Use a passkey". Adding a passkey needs a
current TOTP code, and TOTP stays enrolled on every account, so the 2FA rule doesn't change.

- The relying party ID is the host the browser used and the origin is
  `scheme://Host` (nginx passes the Host header with its port). Browsers only allow WebAuthn
  on HTTPS or `localhost`, so the API refuses other origins with a clear message.
- Challenges are kept in memory for 120 seconds, one per user and purpose (one api replica).
- The sign counter is checked and stored, so a replayed assertion is refused. Adding,
  removing and failed passkey sign-ins are security events.

### Passwords and brute force

- Argon2id via `argon2-cffi` defaults. Minimum length 10.
- Unknown usernames are verified against a dummy hash so response time doesn't reveal
  which usernames exist; the error message is identical.
- Throttle: 10 attempts per 5 minutes per IP and per username for login, and per user for
  TOTP and recovery-key checks. Attempts are rows in `login_attempts` (pruned now and then),
  so a restart doesn't reset a lockout.

### Wall displays — [`routers/display.py`](../backend/app/routers/display.py)

A tablet can show the status board without an account. `/display` (outside the sign-in flow)
asks `POST /display/pair/start` for an 8-character code and a poll secret, and polls
`/display/pair/poll`. An admin enters the code in Settings → Users with their **password and a
fresh TOTP code** (`POST /display/pair/approve`, the same re-authentication as recovery-key
reveals). The display then gets an `hh_display` cookie (HttpOnly, path `/api/display`, 400
days); only a SHA-256 of it is stored in `display_devices`. `GET /display/board` is the only
thing it opens: service names, slugs, logos, states and maintenance, plus the hub title. No
URLs, IPs, docs or secrets. Removing the display deletes its row, which ends it at once.
Pending codes live in memory for 10 minutes. *Why pairing:* it keeps "every account has TOTP"
true, because the display is not an account and a human with 2FA approved it.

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
| Services page, service sites, docs (read), Status page (read), search | ✓ | ✓ | ✓ |
| Service Activity (without vault events), uptime | ✓ | ✓ | ✓ |
| Proxmox inventory and guest status | ✓ | ✓ | ✓ |
| Create/edit services, groups, layout, docs, widgets, monitors | | ✓ | ✓ |
| Site Settings and Vault tabs, maintenance mode, "check all monitors", templates | | ✓ | ✓ |
| Vault: list, add, edit, reveal, copy, pin to Overview, TOTP codes | | ✓ | ✓ |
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
- **Key:** `vault_key` (32 bytes). The app refuses to start if it doesn't decode to exactly
  32 bytes. Keys live in a `Keyring`: new data is encrypted with the primary key, and
  decryption tries each key in turn (normally there is only one).
- **Format:** `v1:` + base64(12-byte random nonce ‖ ciphertext+tag).
- **Purpose binding:** every call passes a purpose string used as GCM associated data:

| Purpose | What it protects | Column |
|---|---|---|
| `user-totp` | users' 2FA secrets | `users.totp_secret_enc` |
| `vault` | vault item payloads | `vault_items.encrypted_value` |
| `widget` | widget API keys / passwords | `widgets.secret_config_enc` |
| `proxmox` | Proxmox token secret / password | `proxmox_connections.secret_enc` |
| `notification` | notification channel secrets (tokens, webhook URLs, SMTP password) | `notification_channels.secret_config_enc` |
| `integration` | the Grafana service-account token; the `/api/metrics` scrape token and Grafana webhook token | `integrations.secret_config_enc` |
| `cloudflare` | the Cloudflare API token | `integrations.secret_config_enc` (the `cloudflare` row) |

  The list of encrypted columns lives in `ENCRYPTED_COLUMNS` in
  [`app/keys.py`](../backend/app/keys.py); rotation and restore both walk it, so a new
  encrypted column must be added there. A purpose there can also be a function of the row
  (`purpose_of`): `integrations` uses `cloudflare` for the Cloudflare row and `integration`
  for the others.

  *Why:* a ciphertext copied from one column to another fails to decrypt, so a bug or an
  attacker with write access can't, say, swap a vault blob into the Proxmox password field
  and have it used.

**The recovery key** shown on first visit *is* `vault_key`. If the server is rebuilt, the
database backup plus this key restores every secret. Losing it means those secrets are
gone (passwords and sessions still work, since those are hashed/signed, not encrypted).

### Key rotation — [`app/keys.py`](../backend/app/keys.py)

`POST /auth/recovery-key/rotate` (admin, password + TOTP) generates a new key and:

1. writes it to `vault_key.new`;
2. in one transaction, locks every table in `ENCRYPTED_COLUMNS` (`EXCLUSIVE` mode, so
   reads continue but writers wait), decrypts each value with the old key and re-encrypts
   it with the new one, then commits;
3. atomically renames `vault_key.new` over `vault_key` and drops the old key from the
   keyring.

If the process dies between 1 and 3, the next start sees `vault_key.new`, loads both keys
and finishes the job (`finish_pending_rotation`, run before the monitor scheduler starts);
re-encrypting is idempotent because decryption accepts either key. A failure before the
commit rolls back and discards `vault_key.new`. Rotation is refused when the key comes from
the `VAULT_KEY` environment variable, since the hub can't rewrite that.

---

## 7. Data model

Code: [`app/models.py`](../backend/app/models.py); migration
[`alembic/versions/0001_initial.py`](../backend/alembic/versions/0001_initial.py),
[`0002_notifications.py`](../backend/alembic/versions/0002_notifications.py),
[`0003_service_sites.py`](../backend/alembic/versions/0003_service_sites.py),
[`0004_grafana.py`](../backend/alembic/versions/0004_grafana.py),
[`0005_finishing.py`](../backend/alembic/versions/0005_finishing.py),
[`0006_bookmarks.py`](../backend/alembic/versions/0006_bookmarks.py),
[`0007_add_ons.py`](../backend/alembic/versions/0007_add_ons.py) and later ones up to
[`0012_tags_library.py`](../backend/alembic/versions/0012_tags_library.py) (doc and vault tags,
library docs, doc ↔ vault links).

```
users ─┐
       ├─< audit_log >── services (service_id, for Activity)
       │
users ─< passkeys
service_groups ─< services ─┬─< docs ─┬─< doc_versions
                    │       │         └─< doc_attachments
                    │       ├─< service_dependencies >── services (depends_on_id)
                    │       ├─< vault_items ─< doc_vault_links >── docs
proxmox_connections ┘       ├─< widgets      (service_id NULL = dashboard header widget)
 (optional link)            └─< monitors ─< monitor_results
                                 (service_id NULL = standalone monitor)
app_settings (key → JSONB)
notification_channels ─< notification_deliveries (last 50 per channel)
integrations       (one row per type: grafana, hub_metrics)
grafana_alerts >── services (firing alerts from the Grafana webhook)
bookmarks          (quick links that aren't services, grouped by category)
automations        (monitor webhooks, scheduled guest backups and scheduled recipes)
recipes ─< recipe_runs (one row per guest per run; the newest 500 kept)
```

| Table | Key columns | Notes |
|---|---|---|
| `users` | username (unique), password_hash, totp_secret_enc, totp_enabled, totp_last_counter, totp_required, role, is_active, session_version, preferences (JSONB) | |
| `service_groups` | name, icon, position, collapsed, columns | `columns` = cards per row (1–8) |
| `services` | name, slug (unique), icon, icon_auto, url, links (JSONB), description, ip, host, ports (JSONB), commands (JSONB), notes, tags (JSONB), position, show_on_dashboard, proxmox_connection_id/node/kind/vmid, maintenance_since/until/reason, owner_id, version, last_updated_on, update_notes, grafana (JSONB), mac, wol_broadcast, created_by | deleting a group sets `group_id` NULL; `url` mirrors the first link |
| `service_dependencies` | service_id, depends_on_id (composite key), kind (`runs_on`/`depends_on`) | both sides cascade-delete; a service can't depend on itself |
| `docs` | service_id (nullable), title, content (markdown), tags (JSONB), position, updated_by | `service_id` NULL = library doc. Deleting the service deletes its untagged docs; tagged ones move to the library |
| `doc_vault_links` | doc_id, vault_item_id (composite key) | vault items linked to a doc; both sides cascade-delete |
| `doc_versions` | doc_id, title, content, created_by, created_at | the text before each change; newest 50 kept per doc |
| `doc_attachments` | doc_id, filename, content_type, size, data (bytea), created_by | 5 MB per file, 25 MB per doc; base64 in backups |
| `passkeys` | user_id, name, credential_id (base64url, unique), public_key, sign_count, transports (JSONB), last_used_at | WebAuthn credentials; an extra second step, never a replacement for TOTP |
| `automations` | name, kind (`guest_backup`/`recipe`/`monitor_webhook`), enabled, config (JSONB), schedule (JSONB), secret_config_enc, since, last_run_at, last_ok, last_message, created_by | webhook headers, or a scheduled recipe's secret variable values, are in `secret_config_enc` (purpose `automation`) |
| `recipes` | name, description, applies_to (`any`/`lxc`/`qemu`), steps (JSONB), variables (JSONB), library_key, created_by | steps `{name, type: run/host/restart, run, action, options}`; variables `{name, label, default, secret, required, help}`; secrets never have a saved default |
| `recipe_runs` | batch, recipe_id?, recipe_name, automation_id?, connection_id, node, kind, vmid, guest_name, trigger, status, step, step_count, message, snapshot, rolled_back, log, user_id, started_at, finished_at | output masked and capped at 2 MB; optional in backups, like monitor history |
| `vault_items` | service_id? (NULL = shared), type (password/totp/note), name, encrypted_value, pinned | everything but name/type/pinned is inside the ciphertext |
| `widgets` | service_id?, type, title, area (card/header), config (JSONB), secret_config_enc, position | |
| `monitors` | service_id?, name, type, target, interval/timeout, expected_status, config (JSONB), enabled, status, last_checked, last_latency_ms, last_message, consecutive, alert_state | latest result denormalised for fast dashboards; `consecutive`/`alert_state` drive alerting (§12) |
| `monitor_results` | monitor_id, checked_at, status, latency_ms, message | 31-day history (for 30-day uptime), indexed on (monitor_id, checked_at) |
| `proxmox_connections` | name, base_url, auth_mode, token_id, username, secret_enc, verify_tls, ssh_enabled, ssh_host, ssh_port, ssh_user, ssh_host_key | `ssh_*` is command access for recipes; `ssh_host_key` is pinned on first connection |
| `app_settings` | key, value (JSONB) | `appearance`, `notifications` (hub base URL), `maintenance` (hub-wide window), `backup_schedule`, `backup_state` |
| `notification_channels` | name, type, config (JSONB), secret_config_enc, events (JSONB list), enabled, last_sent_at, last_error | |
| `notification_deliveries` | channel_id, event, title, ok, attempts, error, created_at, finished_at | one row per event sent to a channel; `finished_at` NULL while retries are due; optional in backups, like monitor history |
| `audit_log` | user_id, action, target, service_id, detail (JSONB), ip, created_at | `service_id` puts an entry on that service's Activity tab |
| `integrations` | type (unique), url, config (JSONB), secret_config_enc | `grafana`: the connection and the Metrics page's dashboards; `hub_metrics`: generated tokens (§21) |
| `bookmarks` | category, name, url, icon, abbr, description, position | one `position` across all bookmarks; a category is ordered by its first bookmark |
| `icon_cache` | key, content_type, data, source_url, fetched_at | logo files fetched by the API: `di:<file>` (dashboard-icons) and `site:<sha256>` (a service's own favicon); in backups so favicon logos survive a restore |
| `backgrounds` | scope (`hub`/`personal`), owner_id, name, content_type, width, height, size, data (bytea), thumb, thumb_type, meta (JSONB) | background images (§14); `meta` = brightness, busyness, main colour and focal point measured in the browser; in backups |
| `grafana_alerts` | fingerprint (unique), service_id?, name, summary, severity, labels (JSONB), url, starts_at | firing alerts only; resolved ones are deleted (their history is in the audit log) |

**Why JSONB for `config`, `tags`, `preferences`:** widget and monitor options differ per
type and grow over time. Storing them as JSONB avoids a migration for every new
integration while the core, queryable fields stay real columns.

**Migrations** run on every API start (`alembic upgrade head`). Schema changes must update
`models.py` and add a migration in the same commit.

---

## 8. Services, groups and the Services page

Code: [`routers/services.py`](../backend/app/routers/services.py).

- A **service** is a "site": metadata plus its docs, vault, widgets, monitors and an
  optional link to a Proxmox guest.
- **Slugs** are generated from the name (`Smoke Test` → `smoke-test`, then `-2`, `-3` on
  collisions) and regenerated on rename. Sites live at `/services/<slug>` (tabs at
  `/services/<slug>/docs` and `/vault`); the API accepts either the slug or the numeric id.
  Old `/s/<slug>?tab=…` links redirect in the browser.
- `GET /dashboard` returns all groups, all services (with their monitors' latest status and
  their widgets) and the header widgets in **one request**. *Why:* the dashboard is the most
  visited page; one round trip keeps it fast and avoids N+1 queries (relationships are
  loaded with `selectinload`).
- `PUT /layout` saves a whole drag-and-drop result at once:
  `{groups: [{id, service_ids: [...]}, ...], ungrouped: [...]}`. Array order becomes
  `position`; a service listed under a group gets that `group_id`. *Why one call:* a drag
  can change positions in two groups; saving the full picture atomically is simpler and
  can't leave half-applied orderings.
- The card shows the **worst** status among a service's monitors
  (down > warn > unknown > up), its first latency, and the first stats widget.
- **The Services page** (`/services`, the landing page; `/` redirects there) is the old
  dashboard. Clicking a card opens the service's site; the ↗ button opens the app's URL.
  A status summary (`14 up · 1 warn · 1 down`) and the toolbar filter the list by text, tag,
  group or status ("Needs attention" = down or warn); filters live in the URL query
  (`?q=&tag=&group=&status=`) so they survive reloads and can be linked to (breadcrumbs
  link to `/services?group=<id>`). Sorting (manual, name, status) and the grid/list view are
  per user. Services with `show_on_dashboard = false` ("Hide from Services list") only show
  while editing.
- **Groups** have an optional `icon` (same format as service icons) and a `collapsed`
  default set by editors. Each user's own expanded/collapsed choice overrides that default
  (`preferences.collapsed_groups`). Groups are added, edited and deleted in dialogs and
  reordered by dragging; the new order is saved with `PUT /layout`.
- **Per-user state lives in `users.preferences`** (JSONB, no migration), validated by
  `PreferencesIn` in [`routers/users.py`](../backend/app/routers/users.py): `pinned`
  (service ids shown in the sidebar, in pin order), `collapsed_groups` (`{"<group id>": bool}`),
  `services_view` (`grid`/`list`), `services_sort` (`manual`/`name`/`status`),
  `hide_header_widgets`, `hidden_services`, `group_order`, `surfaces`, `background` (the
  user's own background, §14) and `context_menu` (false = the browser's own right-click menu). `PUT /me/preferences` merges the keys sent; unknown keys and bad
  values get a 422. Ids of deleted services or groups are simply ignored by the UI.
- **Header widgets** (no service) are an optional strip at the top of the Services page; each
  user can hide it.
- **Bookmarks** ([`routers/bookmarks.py`](../backend/app/routers/bookmarks.py)) are links
  that aren't services (docs, the router, a wiki), shown in their own section under the
  groups, one card per category, and returned by `GET /dashboard` with everything else. They
  follow the text filter and are hidden by the other filters. Editors add, edit and delete
  them (audited) and move them up or down within a category while editing; there is no
  drag-and-drop, which keeps a small list simple. A new bookmark in an existing category goes
  to the end of that category. *Why one `position` and a text category instead of a
  categories table:* it's the same shape as Homepage's `bookmarks.yaml`, so import and export
  are direct, and an empty category simply disappears.

### Service logos — [`app/logos.py`](../backend/app/logos.py), [`routers/icons.py`](../backend/app/routers/icons.py)

Like gethomepage's `icon:`, a service's `icon` is a [dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
name (`plex`, `proxmox.svg`), an image URL, or empty (a letter). The difference: the hub
works out the logo itself.

- **`icon_auto`** (default on) means the hub picks and may update the logo; choosing or typing a
  logo by hand turns it off, and hand-picked logos are never changed. Migration 0008 set it off
  for services that already had an icon. API clients that leave `icon_auto` out get it on when
  they send no icon.
- **Detection** (`detect_local`, offline, against the bundled `logo_catalog.json` of names,
  aliases and light/dark variants) tries in order: the service's widget types, its name (whole,
  then runs of words: "Plex Media Server" → plex), host names in its links and host field
  (`pve1.home.arpa` → proxmox, with a small nickname table: pve, npm, ha…), well-known unique
  ports (8989 → sonarr), and a description that starts with an app name. Generic words
  ("Media", "Backup", "NAS") never match on their own, and dashboard-icons aliases only count
  when they spell the logo's name, not describe it ("Media Server" isn't serviio).
- **Asking the service** (`probe`): when nothing matched and the service has a link, the API
  fetches the page (4 s timeout, TLS not verified, 256 KB max) and matches its `<title>`,
  `og:site_name`/`application-name` and web manifest name; failing that it saves the site's own
  SVG/apple-touch/favicon into `icon_cache` and sets `icon` to `/api/icons/site/<key>`. This runs
  after saving (a background task, so saves stay fast), from **Ask the site** in the form, and
  from **Find logos**.
- **When it runs:** on every create/update of an auto service (offline), at API start for auto
  services without a logo (offline), on Homepage import for services without an icon, and from
  **Find logos** on the Services page while editing (`POST /icons/detect-all`, with probing,
  audited as `service.logos`). The form previews detection live (`POST /icons/detect`) and shows
  other matches to pick from; manual mode suggests names from `GET /icons/search`.
- **Serving:** the browser loads `/api/icons/logo/<name>?theme=light|dark`. The API picks the
  variant that reads on the theme (dashboard-icons' `-light` files are light-coloured, for dark
  themes), fetches it once from jsDelivr (falling back to raw.githubusercontent.com) and caches
  it in `icon_cache`, so phones on Tailscale with no internet still see logos. Responses carry a
  sandboxing CSP, since favicons come from arbitrary sites. If the hub can't fetch a logo the
  browser tries jsDelivr directly, then shows the letter. Homepage's `sh-`/`si-`/`mdi-` names
  map to the dashboard-icons logo of the same name when there is one.
- **Refreshing the catalog:** `python3 scripts/update_logo_catalog.py` rewrites
  `backend/app/logo_catalog.json` from dashboard-icons' `metadata.json`.

### Import from and export to Homepage

Code: [`app/homepage.py`](../backend/app/homepage.py),
[`routers/transfer.py`](../backend/app/routers/transfer.py); UI in Settings → Import & export
(editors and admins).

- **Import** takes any of Homepage's `services.yaml`, `widgets.yaml` and `bookmarks.yaml`
  (pasted or uploaded, up to 1 MB each). `build_plan` parses them with `yaml.safe_load` and
  works out what would be created; `POST /import/homepage/preview` returns that plan and
  changes nothing, `POST /import/homepage` builds the same plan again and applies it in one
  transaction (audited as `import.homepage` with the counts).
- **Nothing is overwritten.** A group with the same name (ignoring case) is reused; a service
  or bookmark that already exists is skipped and shown as such. Importing the same files
  twice creates nothing the second time. Homepage's nested groups become groups of their
  own, with a warning.
- **Services:** `href` becomes the first link, `icon` and `description` are copied,
  `siteMonitor` becomes an HTTP monitor and `ping` a ping monitor. `server`/`container`
  (Docker status) isn't imported yet and is noted on the service.
- **Widgets** go through `WIDGETS`, a table of Homepage type → hub type plus any field
  renames (`proxmoxbackupserver`'s `username`/`password` → `token_id`/`key`,
  `transmission`'s `rpcUrl` → `rpc_path`, `customapi`'s `mappings` → our `stats`, …). Secret
  fields are encrypted exactly as the widget editor does. A widget with no match is listed
  under **Not imported** rather than dropped. Values written as Homepage substitutions
  (`{{HOMEPAGE_VAR_…}}`, `{{HOMEPAGE_FILE_…}}`) can't be resolved here: the widget is created
  without them and the plan marks it "needs key". **The preview never contains secret values.**
- **widgets.yaml** → header widgets: `datetime` → Clock, `search` → Web search (provider →
  search URL), `greeting` → a Markdown note, `glances` and `unifi_console` → those widgets.
  A type already in the header (the default clock, say) is skipped.
- **Export** (`POST /export/homepage {file: services|widgets|bookmarks}`) writes the hub back
  out in Homepage's format. Secret widget fields become `{{HOMEPAGE_VAR_<SLUG>_<FIELD>}}`
  placeholders, so **no secrets leave the hub**; the first HTTP and ping monitors become
  `siteMonitor` and `ping`; hub-only widgets (PromQL, Grafana panel, Markdown, monitors,
  Proxmox) are left out. An export imports cleanly into the hub it came from (everything is
  skipped). For a full copy with secrets, use a hub backup (§14).
  *Why Homepage's format and not our own:* it's what people switching already have, it can be
  read and edited by hand, and one format serves both directions.

### Service sites

Code: [`routers/services.py`](../backend/app/routers/services.py),
[`routers/sites.py`](../backend/app/routers/sites.py),
[`widgets/templates.py`](../backend/app/widgets/templates.py),
[`pages/ServicePage.tsx`](../frontend/src/pages/ServicePage.tsx) and
[`components/site/`](../frontend/src/components/site/).

A site has tabs at `/services/<slug>/<tab>`: **Overview · Docs · Vault · Monitors ·
Infrastructure · Activity · Settings**. Vault and Settings are only shown to editors and
admins (a viewer typing their address is sent to Overview, and the API refuses them anyway).

- **Overview:** status, uptime (24 h / 7 d / 30 d), quick actions (open the app, check all
  monitors, start/change maintenance, the guest's power buttons), widgets, notes, links,
  pinned credentials (editors) and details (host, owner, version, last updated, how to update).
- **Monitors:** the service's checks with their history bars, last result and per-monitor
  uptime. **Infrastructure:** the linked guest panel and its backups, connection info with
  copy buttons (host, IP, ports, commands) and dependencies both ways ("Runs on", "Depends
  on", "Hosts", "Used by"). **Settings:** the service form (the same `ServiceForm` the
  Services page's dialog uses) and a danger zone.
- **Links** are `[{label, url, icon}]` in `services.links`; the first one is the card's ↗
  target and is copied into `services.url`, so widgets (which default to the service URL),
  search and older code keep working. Link URLs must have a `scheme://`, which rules out
  `javascript:` links. Older clients that send only `url` get a single "Web UI" link.
- **Status and dependencies.** The API works out each service's `status` (worst enabled
  monitor) and `degraded_by`: the names of services it depends on, directly or further
  down, whose own status is down (breadth-first, cycles ignored). The UI shows a hollow amber
  dot and "Degraded, because the NAS is down" instead of a plain dot; "Needs attention"
  includes degraded services.
- **Maintenance mode** (`POST /services/{id}/maintenance`, editor): on while
  `maintenance_since` is set, with an optional end time and reason. Monitors keep running
  but don't alert (see §12); the card shows a badge and the site a banner. The monitor
  scheduler switches it off at `maintenance_until`. Start, change and end are audited with
  the service id, so they show in Activity.
- **Uptime** (`GET /services/{id}/uptime`) is the share of checks that were up or warn,
  counted in SQL from `monitor_results` (kept 31 days), per monitor and for the whole service
  (enabled monitors). There's no separate storage; detailed graphs are Grafana's job (Phase 3).
- **Activity** (`GET /services/{id}/activity`) merges, newest first, the audit entries with
  this `service_id` (service edits, vault changes, reveals and copies, doc edits, Proxmox
  power actions, backups and consoles on the linked guest, maintenance, and monitor outages
  and recoveries, which the scheduler writes when `alert_state` changes) with the linked
  guest's tasks from Proxmox's `/cluster/tasks`. Vault entries are left out for viewers. If
  Proxmox can't be reached the hub entries still load and `proxmox_error` says why.
- **Owner and lifecycle:** optional owner (a hub user, picked from `GET /users/directory`,
  which returns names only), version, last-updated date and free-text "how to update".
- **Templates** (`GET /service-templates`, `POST /services/from-template`) live next to the
  widget registry. A template fills in the icon, description, tags, a link and a port (from
  a host plus the usual port, or a URL), a widget of the right type with an empty config (the
  user adds the API key), an HTTP monitor on a health path that answers without signing in,
  a "Runbook" doc and the "how to update" note. Adding one is a `ServiceTemplate(...)` line;
  a template naming an unknown widget type fails at startup.

### Network page — [`routers/network.py`](../backend/app/routers/network.py)

`/network` has three tabs ([`pages/NetworkPage.tsx`](../frontend/src/pages/NetworkPage.tsx)):

- **Inventory:** every service's IP, host, ports and MAC. Two services on the same IP are
  "shared"; the same IP, port and protocol is a **port clash** (a host name is compared the
  same way). The same MAC on two services is flagged too. **Fill** (`POST /network/fill`,
  editor) suggests missing IPs from linked Proxmox guests (the guest agent or LXC interfaces,
  as on the guest page) and IPs or MACs from UniFi widgets' client lists, matched by MAC,
  host name or service name. `apply: false` only previews; applying is audited
  (`network.fill`).
- **Certificates and domains:** the TLS and domain monitors with days left, parsed from the
  monitor's last message, soonest first and never-checked ones last.
- **Dependency map:** an SVG drawn in the browser from `/dashboard`. Services are placed in
  layers by how deep their dependencies go; solid arrows are "depends on", dashed are
  "runs on", and each box shows its status colour. Services with no links are left out.

### Discover, reverse proxy and hardware

- [`routers/discover.py`](../backend/app/routers/discover.py) (prefix `/network`):
  `GET /discover` (editor) lists Proxmox guests not linked to any service, with their IPv4
  addresses from the guest agent or LXC interfaces. `POST /scan` (editor) tries ~40 well-known
  ports on **one private address** (refuses public ones) and suggests what runs there.
  `GET /proxy-hosts` reads every Nginx Proxy Manager widget's proxy hosts and matches them to
  services by domain or forward address:port, with certificate expiry and services that have
  no proxy host.
- [`routers/assets.py`](../backend/app/routers/assets.py): hardware records (`assets`) with
  kind, serial, location, purchase and warranty dates; `parent_id` puts a drive inside its
  machine (loops refused). Everyone reads, editors change.
- Container image updates ([`app/image_updates.py`](../backend/app/image_updates.py),
  `/updates/images`, editor): for each Docker / Portainer containers widget, compares the
  local image's `RepoDigests` with the registry's manifest digest for its tag (anonymous token
  for Docker Hub, GHCR and others; HEAD request; 6-hour cache). Without image access through a
  socket proxy it falls back to comparing config digests. Results are stored in
  `app_settings["image_updates"]`.

### Cloudflare — [`app/cloudflare.py`](../backend/app/cloudflare.py), [`routers/cloudflare.py`](../backend/app/routers/cloudflare.py)

One `integrations` row of type `cloudflare` holds an API token (encrypted, purpose
`cloudflare`, write-only: the API only ever says `token_set`), an optional account id, and the
zones to show (empty = all the token can read). Admins set it up in Settings → Integrations,
which lists the read-only permissions to give the token and runs a test that tries each one.
The hub only calls out to `api.cloudflare.com`; it never creates tunnels or DNS records, so the
"local / Tailscale only" rule still holds.

`/cloudflare` appears in the sidebar once connected ([`pages/CloudflarePage.tsx`](../frontend/src/pages/CloudflarePage.tsx)):

- **Overview:** per zone, status (active / paused), Under Attack mode, 24-hour requests, cache
  rate, bandwidth and threats with a sparkline, SSL/TLS mode, Always Use HTTPS, minimum TLS,
  development mode and the soonest edge-certificate expiry; plus tunnel counts. Each piece is
  fetched on its own (`safely`), so a token without one permission still shows the rest with
  the error inline. **Purge cache** (editor, audited `cloudflare.purge`) purges everything or
  up to 30 URLs.
- **Traffic:** GraphQL `httpRequests1hGroups` for 24 hours, `httpRequests1dGroups` for 7 and 30
  days: totals, a requests chart, top countries and response classes.
- **DNS:** every zone's A/AAAA/CNAME records, paired with services by host name (URL, links,
  host field) or IP. Flags: proxied to a private address (Cloudflare can't reach it), a
  CNAME to a tunnel that is down or gone, a DNS-only record whose IP differs from the service's
  IP in the hub, a hostname a tunnel serves while the record points elsewhere, and services
  whose host is inside a zone with no record (wildcards count).
- **Tunnels:** `cfd_tunnel` per account (from the setting, or the zones' accounts), with
  connections, edge locations, cloudflared version and, for dashboard-managed tunnels, the
  public hostnames from `configurations`. Editors can add a `cf_tunnel` monitor in one click.
- **Certificates:** edge certificate packs per zone with expiry.
- **Security:** `firewallEventsAdaptive` and its groups: counts by action and source, latest 50
  events.

Responses are cached in memory for 60 seconds (GraphQL for 120) so a page of zones stays far
under Cloudflare's rate limit; saving or removing the connection clears the cache. Widgets
`cloudflare` (traffic) and `cloudflare_tunnels` read through the same connection.

**Wake-on-LAN:** `POST /services/{id}/wake` (editor, audited `service.wake`) sends a magic packet
(6 × `FF` then the MAC 16 times) over UDP port 9 to the service's broadcast address (or
`255.255.255.255`) and, when the service IP is an address, to that IP too. Inside Docker's
bridge network a broadcast rarely reaches the LAN; the directed IP often does, or run the api
with host networking.

---

## 9. Docs

Code: [`routers/docs.py`](../backend/app/routers/docs.py),
[`components/DocsPanel.tsx`](../frontend/src/components/DocsPanel.tsx).

Markdown pages (runbooks). A doc is either written for one service (`service_id`) or lives in
the **library** (`service_id` null). The **Documents page** (`/documents`, everyone) lists every
doc, filtered by text, tag and service.

- **Tags** ([`app/tags.py`](../backend/app/tags.py)): a doc tagged `docker` shows on the Docs
  tab of every service tagged `docker`, under *From tags*, with `via` (the matching tags).
  Matching ignores case and spaces and is worked out at read time, so tagging or untagging a
  service attaches or detaches docs at once. The same tags apply to vault items (§10).
  `GET /tags` lists every tag in use with counts of services, docs and (editors) vault items.
- **API:** `GET /documents?tag=&service=(id|none)&q=`, `POST /documents` (optional
  `service_id`, `tags`), `GET /docs/{id}`, `GET /services/{id}/docs` (own docs, then tagged
  ones). `PUT /docs/{id}` takes `tags` and `service_id` too; left out = unchanged. Doc rows
  carry `service` and `reaches` (the other services the doc shows on). The list isn't under
  `/docs` because `/api/docs` is the interactive API documentation.
- **Linked passwords:** `GET`/`PUT /docs/{id}/vault` (editors only, `{vault_ids}`) link vault
  items to a doc. They show under the doc with reveal and copy (audited like any reveal);
  viewers can read the doc but never see the links. The Vault page lists each item's docs.

The editor is a side-by-side textarea + live
preview, `Cmd+S`/`Ctrl+S` saves (`E` starts editing). The first page is pre-filled with a runbook template
(access, restart, update, backups, known issues). Rendering uses `react-markdown` +
`remark-gfm` (tables, task lists); raw HTML is **not** rendered, so a doc can't inject
scripts. Docs are searchable (title and content).

- **History:** each save that changes the title or text first stores the old version
  (`doc_versions`, newest 50 per doc). The History dialog diffs a version against the next one
  ([`lib/diff.ts`](../frontend/src/lib/diff.ts), a line LCS) and editors can restore it; the
  current text is saved as a version first, so a restore can be undone.
- **Links:** `[[Service]]`, `[[Service/Doc]]` and `[[Doc]]` become links to `/go/doc?to=…`,
  which calls `GET /docs/resolve` (names are matched case-insensitively, slugs work too) and
  opens the page. `[[Doc]]` (no service of that name) finds a doc by title, library first.
- **Attachments:** uploaded as base64 JSON, at most 5 MB each and 25 MB per doc, kept in the
  database so backups cover them. Downloads are always `application/octet-stream` with
  `Content-Disposition: attachment` and `nosniff`, so an uploaded HTML file can't run in the
  hub's origin. File names lose path separators and leading dots.
- **Print:** a Print button and `@media print` styles hide the app around the doc.

---

## 10. Vault

Code: [`routers/vault.py`](../backend/app/routers/vault.py),
[`components/VaultPanel.tsx`](../frontend/src/components/VaultPanel.tsx),
[`pages/VaultPage.tsx`](../frontend/src/pages/VaultPage.tsx).

Items belong to a service (its Vault tab) or are **shared** (`service_id` null: Wi-Fi,
router, ISP, domain registrar). The **Vault page** (`/vault`, called *Passwords* in the
sidebar, editors+) lists every item with its service, tags and linked docs, filtered by text,
type, service and tag, and adds shared items.

Items have **tags** like docs (§9): an item tagged `docker` also shows on the Vault tab of every
service tagged `docker`, with `via` and the service it belongs to. `GET /services/{id}/vault`
returns the service's own items first, then tagged ones; `?pinned=true` returns only the
service's own pinned items, and only own items can be pinned. `tags` on create/update (left out
on update = unchanged); `GET /vault?tag=` filters.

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
- `POST /vault/{id}/reveal?copy=true` is the same reveal, audited as `vault.copy`; the
  Overview's copy button uses it.
- `PATCH /vault/{id}/pin` shows an item (name and username only) on the service's Overview
  with a copy button. `GET /services/{id}/vault?pinned=true` lists just those.
- `GET /vault` (Vault page) lists every item with `service: {id, name, slug, icon}` or
  `null` for shared ones, optionally filtered by `q`, `type` and `service` (an id or
  `shared`). Same metadata as the per-service list; the text filter runs after decryption
  because usernames and URLs are encrypted.
- `POST /vault` creates an item with an optional `service_id`; `PATCH /vault/{id}/service`
  moves it to another service or makes it shared (which unpins it; shared items can't be
  pinned). Audit targets are `<service id>/<name>` or `shared/<name>`.
- `GET /vault/{id}/totp` returns only the current code and seconds remaining, computed
  server-side; the seed never leaves the server. Not audited, because the UI refreshes it
  every 30 s.
- Updating with `secret: null` keeps the existing secret, so editing a username doesn't
  require re-typing the password.

**Generator, import and check:** the editor's *Generate* makes passwords in the browser with
`crypto.getRandomValues` (no modulo bias, at least one of each character kind, look-alikes
left out). `POST /vault/import` (editor) takes an unencrypted Bitwarden / Vaultwarden JSON
export: without `apply` it returns a preview (where each item goes, duplicates by name and
username), with `apply` it creates the items (logins → passwords plus a TOTP item when the
login has a seed, secure notes → notes), audited as `vault.import`. `GET /vault/hygiene`
(editor, audited as `vault.hygiene` because it decrypts every password) groups reused passwords
by SHA-256 in memory, flags weak ones (length, common, entropy estimate) and ones older than a
year (`changed_at` in the payload, set whenever the secret changes).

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
| `internal` | backend computes from hub data | Proxmox summary, monitor summary, PromQL value |
| `frontend` | browser only | clock & greeting, web search, markdown, iframe, Grafana panel |

Widgets attached to a service show on its card (first one) and its page (all);
widgets with no service are **header widgets** in a strip at the top of the Services page.
Cards skip Grafana panels (an iframe per card would be slow); use a PromQL widget there.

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
  numeric segments index lists (`endpoints.0.Snapshots.0.RunningContainerCount`), negative
  ones count from the end, and `*` maps over every list item or dict value
  (`routers.*.status`).
- **Functions:** `value`, `count` (list length, or number of keys of an object),
  `sum[:<field>]`, `avg[:<field>]`, `count_where:<field>=<value>` (empty field compares the
  item itself; value coerced to bool/number when it looks like one) and
  `first_where:<field>=<value>:<path>`.
- **Formats** (applied in the browser): `number` (compact above 10 000), `text`, `bytes`,
  `bytes_per_sec`, `percent`, `ratio` (0–1 shown as a percentage), `duration_s`.
- **Requests** are a path, or `{path, method, json}` for APIs that need a POST body.
  Paths are templates: `{field}` is filled from the widget's settings (URL-quoted; a
  missing value is a clear error), and `defaults` on the definition supply optional ones.
- **Auth styles:** `none`, `header` (optionally a `template` such as `Token {key}`, or
  `optional`), `query`, `bearer`, `basic` (optionally `optional`), plus login flows:
  `pihole6` (POST `/api/auth` → `X-FTL-SID`, session deleted afterwards because Pi-hole
  limits sessions), `npm` (POST `/api/tokens` → bearer), `qbittorrent` (form login → `SID`
  cookie), `transmission` (fetches the `X-Transmission-Session-Id` from the 409 reply) and
  `unifi` (UniFi OS login → cookie + CSRF token, falling back to the classic controller
  login; the right API prefix is exposed to paths as `{_prefix}`).

*Why declarative:* Homepage supports dozens of apps; writing a Python class per app would
be a lot of near-identical code. With definitions, adding an app is ~10 lines, and the
**editor form is generated from the same definition** (`GET /widgets/types`), so no
frontend change is needed.

**Built-ins:** Sonarr, Radarr, Lidarr, Readarr, Prowlarr, Bazarr, Overseerr/Jellyseerr,
Jellyfin, Emby, Plex, Tautulli, Immich, SABnzbd, Pi-hole v6, AdGuard Home, Nginx Proxy
Manager, Portainer, Home Assistant, Speedtest Tracker, qBittorrent, Transmission, UniFi
Network, Traefik, Gluetun, Uptime Kuma (status page), Healthchecks.io, Prometheus, Glances,
Scrutiny, changedetection.io, Proxmox Backup Server, TrueNAS, Nextcloud, Syncthing,
Paperless-ngx, Frigate, Miniflux, Custom API, Proxmox summary,
Monitor summary, Clock, Web search, Markdown, Iframe.

**Custom API widget:** you give a full endpoint URL, optional method and headers (headers
are stored encrypted), and a JSON list of `{"label", "path", "fn", "fmt"}`. It runs through
the same engine with a single request named `main`.

### Docker containers

The **Docker** widget talks to a Docker Engine API (a socket proxy such as
`tecnativa/docker-socket-proxy` on that host, or TLS); **Portainer containers** goes through
Portainer's API with an access token. Both count running and stopped containers on the card.
A site's Infrastructure tab lists the containers (name, image, state, status) from every
such widget on that service, filtered by the widget's name filter, through
`GET /services/{id}/containers`; one failing source shows its error without hiding the others.
The hub never mounts its own `/var/run/docker.sock`: that would give the web app root on its
host.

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
| `ping` | host or IP | at least one ICMP echo reply | some packets lost, or average > `warn_ms` | loss and average RTT |
| `promql` | PromQL query (`{{ip}}`, `{{slug}}`… filled from the service) | every returned series is above `above` (0) | — | the values; "no data" when the query returns nothing |
| `cf_tunnel` | Cloudflare Tunnel name or id | the tunnel is `healthy` | `degraded` | status, connection count and edge locations |
| `push` | (none, `push`) | the job checked in within `interval + grace_seconds` and didn't report a failure | the job reported `warn` | the job's `msg`, or how long it's been quiet |

**Heartbeat (`push`) monitors** ([`app/heartbeat.py`](../backend/app/heartbeat.py)): the job calls
`GET|POST /api/hooks/push/{id}/{token}?status=up|down|warn&msg=…` (no session, no CSRF header).
The token is `HMAC(secret_key, "push:{id}:{nonce}")[:32]`; the nonce is in `config.nonce`, set by
the server only, so nothing secret is stored and "New URL" (`POST /monitors/{id}/push-url`)
rotates it. A check-in saves `last_push` and a result straight away; the scheduler only runs
the check when the deadline has passed. Editors see `push_path`; viewers don't.

Options live in `monitors.config`: `method`, `keyword`, `verify_tls` (http);
`warn_days` (tls/domain); `count` (1–10, default 3) and `warn_ms` (ping); `above` (promql); `alert_after` and
`notify` (all types, see Alerting).

**Ping without root:** the API runs as uid 10001. It opens an unprivileged ICMP socket
(`SOCK_DGRAM`, `IPPROTO_ICMP`), which Linux allows for groups in
`net.ipv4.ping_group_range`; `docker-compose.yml` sets that sysctl for the `api` container
(namespaced, so the host is unaffected). The range is `0 65535` rather than Linux's "all
groups" because an unprivileged LXC only maps gids 0–65535 and Docker refuses to start the
container with an unmapped range. Running as root it falls back to a raw socket. Without
either, the check reports a clear "ICMP not permitted" message.

Every failure (exception, timeout, unknown type) becomes `down` with a readable message,
so the scheduler never crashes on one bad target.

### Scheduler

`MonitorRunner` starts in the FastAPI lifespan:

1. Every `MONITOR_TICK_SECONDS` (5 s) it loads enabled monitors whose
   `last_checked + max(interval, 10 s)` has passed.
2. Each due check runs as an asyncio task, at most **20 concurrently** (semaphore). An
   in-flight set prevents a slow check from being started twice; tasks are kept in a set so
   they aren't garbage-collected mid-run.
3. The result updates the monitor's `status/last_*` columns and appends a
   `monitor_results` row. Roughly 1 in 50 saves prunes history older than 31 days (30-day
   uptime needs it).
4. DB work runs in threads (`asyncio.to_thread`) because the ORM is synchronous.
5. Each tick also ends maintenance on services whose `maintenance_until` has passed
   (`end_expired_maintenance`), recording `service.maintenance_end` in their Activity.

*Why in-process instead of a separate worker:* one less container to run and monitor.
The trade-off is that you should run a single `api` replica (which is the default).

Editing a monitor clears `last_checked`, so the new settings are checked on the next tick.
`POST /monitors/{id}/run` checks immediately.

### Alerting and notifications

Code: [`app/notify.py`](../backend/app/notify.py),
[`routers/notifications.py`](../backend/app/routers/notifications.py),
[`pages/settings/NotificationSettings.tsx`](../frontend/src/pages/settings/NotificationSettings.tsx).

- Each result updates `monitors.consecutive` (how many results in a row had this status).
  When a non-up status has held for `alert_after` results (default 2) and differs from
  `alert_state`, a `monitor.down`/`monitor.warn` event fires and `alert_state` records it.
  Coming back up only notifies (`monitor.up`) if an alert was sent, so flapping single
  failures stay quiet. `notify: false` on a monitor silences it.
- **Maintenance:** while a monitor's service is in maintenance, `alert_for` counts results
  but leaves `alert_state` alone and sends nothing. So a service that's still down when
  maintenance ends alerts on its next check, and one that recovered stays quiet.
- **Hub-wide maintenance** ([`app/maintenance.py`](../backend/app/maintenance.py)):
  `app_settings["maintenance"] = {since, until, reason, by}`, set from Settings →
  Notifications (`POST /maintenance`, admin; `GET /maintenance` for everyone, which drives
  the banner on every page). While it's on, `alert_for` behaves as if every service were in
  maintenance, and the Grafana webhook still records alerts but doesn't notify. Security and
  Proxmox events are still sent. The monitor runner clears it at `until` and writes
  `hub.maintenance_end` to the audit log.
- Every `alert_state` change (except a new monitor settling into "up") is also written to
  `audit_log` as `monitor.down`/`monitor.warn`/`monitor.up` with the service id, which is
  how outages reach the service's Activity tab.
- `audit()` also turns selected actions into events: `security` (lockouts after repeated
  failed sign-ins, password/2FA/recovery-key changes, user and Proxmox-connection changes,
  backup download/restore) and `proxmox` (power actions, backups, console sessions).
- **Channels** (`notification_channels`, admin): ntfy, Gotify, Discord, Slack/Mattermost,
  Telegram, webhook (JSON body, optional secret headers) and email (SMTP with STARTTLS,
  TLS or plain). Their forms are generated from field definitions like widgets; secret
  fields are encrypted with `purpose="notification"` and returned only as `secrets_set`.
  Each channel subscribes to a list of event kinds.
- Delivery happens on a small thread pool (4 workers) after the DB commit, so a slow
  webhook never delays a check or a request. Each channel records `last_sent_at` or
  `last_error`; **Test** sends a sample and returns the error inline (tests aren't retried).
- **Retries and the delivery log:** every send writes a `notification_deliveries` row
  (event, title, attempts, ok, error, `finished_at` null while retries are due, plus the
  event as `payload` and `next_attempt_at`). A failure is retried three times (10 s, 1 min, 5 min)
  later. The monitor loop calls `process_due()`, which claims due rows with
  `UPDATE … RETURNING` and resends them, so retries survive a restart
  (`recover_on_start()` picks up rows that were mid-send). The last 50 rows per channel are kept (`GET /notifications/channels/{id}/deliveries`, shown from
  the log button on each channel). `hub_notifications_failed_total` counts an event once,
  after its last attempt. HTML error pages are reduced to their text.
- `app_settings["notifications"].base_url` (the hub's own URL) turns event paths into links.
- **Routing per channel:** `service_ids` (only monitor and incident events about those
  services; `event.data["service_id"]`), `quiet` (`{enabled, start, end, timezone, urgent}`:
  events are held, `monitor.down` still goes out when `urgent`) and `digest` (`{enabled, hour,
  timezone}`: everything is held for one message a day). Held events are rows in
  `notification_queue`; the loop flushes them as one summary when quiet hours end or the
  digest hour comes. The delivery log shows how many are held.
- **Personal channels** (`owner_id` set, `/notifications/mine`, any role): the same types, but
  only the event kinds the owner's role may see (`notify.ROLE_KINDS`: viewers get monitor and
  incident events; editors also Proxmox, Grafana and health; admins everything). Deleted with
  the user.
- **App notifications (Web Push)** ([`app/webpush.py`](../backend/app/webpush.py)): a personal-only
  `webpush` channel whose secret field is the browser's push subscription. The hub's VAPID key
  pair is generated on first use and stored in `integrations` (private key encrypted with
  purpose `integration`); `GET /notifications/push-key` serves the public key. Payloads are
  encrypted per RFC 8291 (aes128gcm) and signed with a VAPID ES256 JWT, without extra
  dependencies. A 404/410 from the push service means the browser unsubscribed. The service
  worker is `frontend/public/sw.js` (shows the push, opens the hub on tap; caches nothing).
  Browsers only allow push on HTTPS, so it needs `tailscale serve` or similar.
- **Recurring maintenance windows** (`app_settings["maintenance_windows"]`, Settings →
  Notifications, `GET|PUT /maintenance/windows`): days of the week, a local start time, a length
  and an optional list of services. `maintenance.quiet_scope()` combines them with the one-off
  hub window into "whole hub quiet" plus a set of quiet service ids, which `alert_for` uses.
  `GET /maintenance` also lists the windows open now, for the banner.
- **Incidents** ([`app/incidents.py`](../backend/app/incidents.py), Status → Incidents): an alert
  going down opens one for the monitor (if none is open) and recovery resolves it. Editors log
  incidents by hand and add a cause and Markdown notes; manual logs and resolutions send an
  `incident` event.

### Automations — [`app/automations.py`](../backend/app/automations.py)

Admins add small rules in Settings → Automations:

- **Monitor webhook:** after an alert is decided (so maintenance and thresholds apply, exactly
  like notifications), POST JSON `{automation, event, title, message, severity, monitor,
  service, time}` to a URL, for `monitor.down`, `monitor.warn` and/or `monitor.up`,
  optionally only for one monitor or one service. Headers (for a token) are encrypted with purpose
  `automation`; the API only ever returns `headers_set`.
- **Guest backup:** `vzdump` of one Proxmox guest daily or weekly at a local hour, to a chosen
  storage and mode. The scheduler loop uses the same slot logic as scheduled hub backups
  (`since` is reset when the schedule changes, so enabling one doesn't fire immediately).

- **Recipe:** run a recipe (below) on chosen guests and/or every guest with a Proxmox tag, on
  the same daily/weekly slots. Variable values are in `config.variables` (plain text, or
  `{"vault": id}`), secret ones in `secret_config_enc` (`{"variables": {...}}`, the API returns
  only `secrets_set`). The automation records "N of M guests OK"; each guest's run is in the
  run history.

- **Recipe on new guests** (`recipe_on_new`): every two minutes the health watcher looks for
  guests with one of the rule's tags that it hasn't seen (`config.seen`); guests that existed
  when the rule was saved are seeded as seen. Each new one gets the recipe once it's running.

Each run updates `last_run_at`, `last_ok` and `last_message` and is audited as
`automation.run` or `automation.failed` (with the service, so it shows on its Activity tab).
Creating, changing and deleting automations are security events. **Run now** exists for all
three (a recipe starts in the background).

### Recipes — [`app/recipes.py`](../backend/app/recipes.py), [`app/ssh.py`](../backend/app/ssh.py)

A recipe is a list of steps run on a Proxmox guest, managed in Settings → Automations →
Recipes (admins only, since steps run as root). Starter recipes live in
[`app/recipe_library.py`](../backend/app/recipe_library.py); "Add" copies one into the table.

Steps:

- `run`: a shell script inside the guest, after a prelude that exports the variables and
  `HUB_GUEST_NAME`, `HUB_VMID`, `HUB_GUEST_KIND`, `HUB_NODE`, and defines `hub_install`
  (apt/apk/dnf) and `hub_os`. Bash when the guest has it, else sh.
- `host`: a fixed change to a container's config on the node: `docker-ready` (nesting, plus
  keyctl when unprivileged, merged with the container's other features; optionally
  `lxc.apparmor.profile: unconfined`) or `tun-device` (`/dev/net/tun`). Raw `lxc.*` lines go
  before the first `[snapshot]` section. Skipped on VMs.
- `restart`: shutdown (stop if that fails), start, then wait until the guest runs a command.

**How commands reach a guest.** The Proxmox API has no exec for containers, so for `lxc` the
hub connects to the node over SSH (asyncssh) with its own Ed25519 key, made on first use and
kept in the `ssh` integrations row (purpose `ssh`, so key rotation and backups cover it). The
key's authorized_keys line is `restrict,command="/usr/local/sbin/homelab-hub-helper"`, so sshd
only ever runs the helper, whatever the hub sends. The helper (`ssh.HELPER`, shown with the
install commands in Settings → Proxmox → Command access) takes `ping`, `exec <vmid>` (script on
stdin → `pct push` + `pct exec`), `config <vmid>`, `docker-ready <vmid> [apparmor]` and
`tun-device <vmid>`, and refuses anything else or a non-numeric id. The node's host key is
pinned on the first successful connection (trust on first use); changing host, port or user,
or "Forget host key", re-pins. For `qemu` guests the QEMU guest agent's `agent/exec` runs the
script (on stdin) through the API; its output arrives when the step ends.

**Runs.** `POST /recipes/{id}/run` takes targets and/or tags (resolved against
`/cluster/resources` when it starts), variable values (`{"vault": id}` reads a vault item's
secret) and options: snapshot first, roll back on failure, start a stopped guest. One
`recipe_runs` row per guest, sharing a batch id; at most 4 run at once and one guest only runs
one recipe at a time. Output is stripped of terminal escapes, secret values (typed or from the
vault) become `••••`, and it's appended to the row about once a second; the UI polls
`GET /recipe-runs/{id}?offset=N`. A failing step stops the run; with rollback on, the guest goes
back to the snapshot and starts. Cancel closes the SSH session. Runs that were going when the
API stopped are marked failed on start. Audit: `recipe.start`, `recipe.run`/`recipe.failed`
(also sent to the "proxmox" notification category), `recipe.cancel`; recipe changes and
`proxmox.command_access` are security events.

Test stack: [`scripts/recipe-test`](../scripts/recipe-test/docker-compose.yml) (a mock Proxmox
API whose guest agent really runs commands, and a fake node with sshd and a fake `pct`), with
`SMOKE_RECIPES=1`.

---

## 13. Proxmox integration

Code: [`app/proxmox.py`](../backend/app/proxmox.py),
[`routers/proxmox/`](../backend/app/routers/proxmox/__init__.py) (one router per area:
`connections.py`, `inventory.py` (resources, guest details, addresses, tasks), `actions.py`
(power and snapshots), `backups.py` (storage and vzdump), `consoles.py` (text and noVNC), with
shared helpers in `common.py`; `__init__.py` joins them under `/proxmox`, connections first so
`/connections/{id}/test` is never read as a guest path),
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
`VM.PowerMgmt`, `VM.Console` on `/`, plus `VM.Backup` and `Datastore.AllocateSpace` for
starting backups and `VM.Snapshot`, `VM.Snapshot.Rollback` for snapshots.

TLS verification is off by default because Proxmox ships a self-signed certificate.

### Inventory and actions

- `GET /proxmox/resources` calls `/cluster/resources` on every connection in parallel and
  splits the result into nodes, guests (sorted by VMID) and storage. A failing connection
  returns `error` instead of failing the whole response. The Proxmox page polls it every
  10 s.
- `GET /proxmox/{conn}/{node}/{kind}/{vmid}` fetches `status/current`, `config` and one
  hour of `rrddata` in parallel (used by the guest page and the service page's guest panel).
- **Guest page** (`/proxmox/:conn/:node/:kind/:vmid`,
  [`pages/GuestPage.tsx`](../frontend/src/pages/GuestPage.tsx)): status, a config summary
  (cores, memory, disks, NICs, boot, tags), power and console, snapshots, backups, the
  linked service's Grafana dashboard when it has one, and **Create service from this
  guest**, which makes a service with the guest's name, IP and Proxmox link.
  `GET …/addresses` supplies the IP: containers report it through `/interfaces`, VMs need
  the QEMU guest agent; it never fails, it returns `error` instead.
- **Snapshots** ([`components/Snapshots.tsx`](../frontend/src/components/Snapshots.tsx),
  also on a service's Infrastructure tab): `GET …/snapshots` (newest first, Proxmox's
  "current" entry dropped and its parent marked `current`), `POST …/snapshots` with a name
  (`^[A-Za-z][A-Za-z0-9_-]{1,39}$`), description and, for VMs, `vmstate`; `POST
  …/snapshots/{name}/rollback`; `DELETE …/snapshots/{name}`. Changes are editor-only,
  return the task UPID and are audited (`proxmox.snapshot_create|rollback|delete`, also sent
  to `proxmox` channels). Proxmox needs `VM.Snapshot` (and `VM.Snapshot.Rollback`).
- `POST …/action` with `start|stop|shutdown|reboot|suspend|resume` calls
  `status/<action>`, returns the task UPID, and is audited. The UI asks for confirmation on
  stop/shutdown/reboot.
- Node names are validated against `^[A-Za-z0-9.-]{1,64}$` and kinds against `lxc|qemu`
  before they are put into a Proxmox URL; storage ids and task UPIDs have their own
  patterns, and VMIDs are integers in the route.

### Storage, backups and tasks

Code: [`components/ProxmoxViews.tsx`](../frontend/src/components/ProxmoxViews.tsx).

- `GET /proxmox/{conn}/{node}/storage` → `nodes/{node}/storage` (usage, content types).
- `GET …/storage/{storage}/backups[?vmid=]` → storage `content?content=backup`, newest first.
  The Backups view reads every active backup-capable storage; the service page shows the
  linked guest's backups.
- `POST /proxmox/{conn}/{node}/{kind}/{vmid}/backup` (editor) → `vzdump` with the chosen
  storage and mode (`snapshot`/`suspend`/`stop`), zstd compression and optional notes.
  Returns the task UPID and is audited (`proxmox.backup`).
- `GET /proxmox/{conn}/tasks` → `/cluster/tasks` (recent tasks of all nodes);
  `GET /proxmox/{conn}/{node}/tasks/{upid}` → task status and log. The Tasks view polls
  every 5 s; an open log polls every 2 s while the task runs.

The page's view (Guests · Storage · Backups · Tasks) is kept in `?view=`.

### Health watcher, nodes and backup coverage — [`app/health.py`](../backend/app/health.py)

A task in the monitor runner, read only. On its own timers (`EVERY`): new tagged guests (2 min),
guest config snapshots (30 min), backups and disks (15 min), container images (12 h) and
warranties (daily). Findings are compared with `app_settings["health_state"]` so each problem
sends one `health` event when it appears (failed backup task, guest whose backup is older than
`backup_stale_days`, SMART failure or low wear, pool not ONLINE or above `pool_warn_percent`,
image update, warranty ending within 30 days). Settings in `app_settings["health"]`, edited in
Settings → Proxmox.

- `GET /proxmox/{conn}/backup-coverage`: the newest backup per guest across backup storages,
  guests not in any job (`cluster/backup-info/not-backed-up`), jobs, and failed `vzdump` tasks.
- `GET /proxmox/{conn}/nodes`: status, CPU model, versions, boot mode, subscription and
  repositories, with warnings (enterprise repo without a subscription, no update repo).
- `GET /proxmox/{conn}/{node}/disks`: `disks/list` (SMART health, wear) and `disks/zfs` with
  each pool's detail.
- `GET /proxmox/{conn}/{node}/updates` (editor): `apt/update` from the API (needs
  `Sys.Modify`), else the command-access helper's `apt-list` verb (helper version 2).
- **Config history:** `guest_configs` keeps the last 50 distinct configs per guest (by digest),
  recorded by the watcher and whenever the history is opened. The UI diffs neighbours.
- **Notes and tags:** `PATCH …/{kind}/{vmid}/meta` writes `description` and `tags` through the
  API (needs `VM.Config.Options`), audited as `proxmox.guest_meta`.

### Making things: new containers and compose stacks — [`app/provision.py`](../backend/app/provision.py)

Admin only, as background jobs kept in memory (`GET /proxmox/jobs/{id}`, newest 50; a restart
forgets them). **New container** (`POST /proxmox/{conn}/{node}/lxc`) creates the CT from a
template with nesting/keyctl when asked, starts it, runs a setup plan built from the starter
recipes' steps (updates, tools, time zone, Docker, plus chosen saved recipes) through the recipe
engine, and adds a service page (the DHCP address is read once it's up). The Docker host step
(AppArmor) only runs with command access. **Compose stacks** (`POST /proxmox/stacks`) check the
YAML, write `/opt/stacks/<name>/compose.yaml` and `.env` in the guest, install Docker if it's
missing, run `docker compose up -d`, and add a service page with the compose file as a doc.
Creating is audited as `proxmox.create`.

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

### Graphical console (noVNC)

VMs open on a **Display** view by default (with a **Serial** toggle for the text console):

```
Browser (noVNC)                         api                          Proxmox
───────────────                         ───                          ───────
POST …/qemu/<vmid>/vnc  ─────────────▶  admin check
                                        POST …/vncproxy
                                         websocket=1,
                                         generate-password=1 ──────▶ {port, ticket, password}
                        ◀── {session, password}
                                        keeps {user, conn, path, port, ticket}
                                        under session (single use, 30 s)
WS /api/proxmox/vnc/<session> ───────▶  same user, admin, same Origin;
  (subprotocol "binary")                session popped
                                        WS …/vncwebsocket?port&vncticket ─▶
◀──────────────── raw RFB bytes, relayed both ways ─────────────────────▶
noVNC does the VNC handshake with the one-off password.
```

- The Proxmox ticket never reaches the browser; the password is a one-off VNC password for
  that proxy session only (older PVE without `generate-password` uses the ticket, as the
  Proxmox GUI does).
- Sessions are audited as `proxmox.console` with `{"type": "vnc"}`.
- noVNC is loaded on demand in its own chunk. It uses top-level `await`, so the frontend
  builds for ES2022 (current Chrome, Firefox, Edge; Safari 15+).
- Ctrl+Alt+Del and fullscreen buttons; the display scales to fit the window.

### Linking guests to services

A service can store `{connection_id, node, kind, vmid}`. Its page then shows a live guest
panel (status, CPU/RAM/disk meters, uptime) with the same power buttons and a console link,
followed by that guest's backups and a **Back up now** button (Infrastructure tab). Power
actions, backups and consoles on a linked guest are audited with the service id, and the
guest's Proxmox tasks appear in the service's Activity.

---

## 14. Settings, search and audit log

Code: [`routers/settings.py`](../backend/app/routers/settings.py).

- **Appearance** (`app_settings["appearance"]`): title, wallpaper, glass blur and opacity,
  show descriptions, admin `custom_css` (at most 20,000 characters, applied in a `<style>` after
  the built-in styles), and the hub's **look defaults**. Readable by everyone, editable by
  admins. Unknown keys are dropped. The frontend applies changes live as a preview before saving.
- **Look** ([`app/look.py`](../backend/app/look.py), [`lib/look.ts`](../frontend/src/lib/look.ts)):
  `theme`, `accent`, `accent_dark` ("" = same as accent), `palette` (default, nord, catppuccin,
  solarized, contrast), `font` (inter, geist, plex, atkinson, system), `text_size` (s/m/l/xl),
  `card_style` (density: compact/comfortable/spacious), `corners` (rounded/soft/sharp),
  `card_layout` (card/tile) and `time_format` (auto/12/24). The appearance holds the hub's
  values; each user can override any key in `preferences.look` (`LookIn`, null = the hub's).
  `ThemeProvider` merges them (`effectiveLook`) and sets `data-theme`, `data-palette`,
  `data-font`, `data-density`, `data-layout`, `--accent`, `--text-scale` and `--radius-scale`
  on `<html>`; `styles/themes.css` and the tokens do the rest. Fonts are self-hosted Fontsource
  packages ([`lib/fonts.ts`](../frontend/src/lib/fonts.ts)): Inter and JetBrains Mono load up front, the
  others on demand. Settings › Appearance has **Mine** (the user's look, background, panels)
  and **Hub defaults** tabs, with a live preview.
- **Backgrounds** ([`routers/backgrounds.py`](../backend/app/routers/backgrounds.py),
  [`lib/background.ts`](../frontend/src/lib/background.ts), [`components/Wallpaper.tsx`](../frontend/src/components/Wallpaper.tsx)).
  A background source is a preset name, `bg:<id>` (an uploaded image) or an http(s) image URL;
  `wallpaper_dark` / `source_dark` optionally swap it while the dark theme is on. How it's
  shown is a `BackgroundStyle` (fit, focal point `x`/`y`, zoom, blur, auto or manual dim,
  saturation, backdrop, parallax), validated by the API. The hub's lives in the appearance
  (`wallpaper`, `wallpaper_dark`, `background`); a user's own in `preferences.background`
  (`source` null = use the hub's). Uploads: the browser decodes the file, downscales anything
  over 5K (or over 4 MB) and re-encodes it as WebP, makes a 480 px thumbnail and measures a
  64×64 copy for average brightness, busyness (edge density), main colour (strongest hue) and a
  focal point (detail- and colour-weighted centre, pulled 35% towards the middle). The API
  sniffs the bytes (JPEG/PNG/WebP/GIF/AVIF only, never SVG), caps size (15 MB, 30 personal per
  user, 100 shared) and serves images with the same sandboxing headers as logos. Shared images
  are added by admins; personal ones are visible only to their owner. Deleting one resets the
  hub appearance and every preference that pointed at it. **Smart fit**
  (`computeLayout`): fill the screen around the focal point, unless that crops more than 42%
  of the image or blows it up past 2.6 device pixels per image pixel, then fit it as a box
  over a blurred copy (or its main colour); images of 512 px or less are tiled. The scrim dims
  (dark theme) or lightens (light theme) by an amount derived from brightness and busyness.
- **Right-click menu** ([`ui/ContextMenu.tsx`](../frontend/src/ui/ContextMenu.tsx),
  [`components/HubContextMenu.tsx`](../frontend/src/components/HubContextMenu.tsx)). Components
  add sections with `onContextMenu={menu(sections)}` (`useContextMenu()`); pages add their own
  with `usePageMenu()`. A document-level listener runs after React's handlers and opens one menu
  with the clicked thing's actions (service card/row/pinned link, bookmark, Proxmox guest), then
  link or selected-text actions, or, on empty space, the page's actions plus the general menu
  (back/forward/reload, search, go to, background, panels, hub theme for admins, copy link,
  shortcuts). Shift + right-click, text fields, consoles (`.xterm`, `.novnc`,
  `[data-native-menu]`), touch long-presses and `preferences.context_menu: false` keep the
  browser's menu. Actions reuse the search palette's (`lib/searchActions.ts`), with a confirm
  for risky ones. Keyboard: menu key / Shift+F10, arrows, type-ahead, Right/Left for submenus.
- **Per-user preferences** (`PUT /me/preferences`): validated keys merged into
  `users.preferences`; see §8 for the list.
- **Search** (`GET /search?q=`): case-insensitive `ILIKE` over service name/description/
  IP/URL, doc title/content, bookmark name/URL/category, and vault item **names** (editors+
  only). A bookmark result opens its URL in a new tab. The quick-search
  palette adds Proxmox guests client-side from one inventory fetch and the app's pages, and
  labels each result with where it lives (`Sonarr › Docs`, `Proxmox`, `Page`). A guest opens
  its linked service's Infrastructure tab when one exists, otherwise its guest page. Shared
  vault items open the Vault page.
- **Search actions** ([`lib/searchActions.ts`](../frontend/src/lib/searchActions.ts)): the
  palette also offers actions on what matches: start / shut down / reboot / force stop a
  guest and open its console, run a monitor, check all of a service's monitors, start or end
  a service's maintenance, copy a password, note or current TOTP code. Typing a verb first
  (`restart plex`, `run nas`, `copy wifi`, `maintenance sonarr`) lists only those actions.
  They call the same endpoints as the buttons, so the server checks roles again; the palette
  only offers what the user's role allows (editors: everything but the console, which is
  admin). Shut down, reboot and force stop need a second Enter. The result is shown in the
  palette.
  *Why ILIKE, not full-text search:* a homelab has hundreds of rows at most; simple and
  predictable beats tuned ranking here.
- **Audit log** (`GET /audit`, admin), newest first, 100 at a time: filters `user` (or
  `(system)` for the hub's own entries), `action` (a prefix, so `vault.` matches every vault
  action), `since` and `until`; `next_before` is passed back as `before` for the next page.
  `GET /audit/facets` lists the users and actions present, for the filter menus, and
  `GET /audit.csv` exports the filtered log (up to 100,000 rows). It records sign-ins and failures, setup, password/2FA changes,
  recovery-key views, user changes, service create/update/delete, vault create/update/
  delete/reveal, Proxmox connection changes, power actions, backups, console sessions,
  notification channel changes, hub backup downloads and restores, scheduled backups, hub
  maintenance, key rotations and "sign out everywhere else". Each row stores user, action,
  target, details and client IP.
- **Account:** `GET /auth/sign-ins` lists your recent sign-ins (time and IP) from the audit
  log; `POST /auth/sessions/revoke` bumps `session_version`, which invalidates every cookie
  issued so far, and re-issues this browser's cookie so it stays signed in.

### Hub backup and restore

Code: [`app/backup.py`](../backend/app/backup.py),
[`routers/backup.py`](../backend/app/routers/backup.py),
[`pages/settings/BackupSettings.tsx`](../frontend/src/pages/settings/BackupSettings.tsx).

- **Download** (`POST /backup`, admin, password + TOTP, audited): a gzipped JSON document
  `{"format": "homelab-hub-backup", "version": 1, "schema": <alembic revision>,
  "created_at", "key_fingerprint", "tables": {…}}` with every table's rows. Monitor history
  is included only when asked. Encrypted columns stay encrypted, so the file is only useful
  together with the recovery key; `key_fingerprint` is a hash of the key (not the key) that
  tells a restore which key the file needs.
- **Inspect** (`POST /backup/inspect`): parses an upload and returns counts, schema,
  creation time and whether the file was made with a different key.
- **Restore** (`POST /backup/restore`, admin): the file is validated first (format, schema
  not newer than this hub, and, if the key differs, that the supplied old recovery key
  matches the fingerprint and actually decrypts it) so a bad file doesn't use up a TOTP
  code. Then password + TOTP; then, in one transaction, every table is truncated and
  refilled, values encrypted under an old key are re-encrypted with the current one, and
  sequences are reset. Caches (widget data, Proxmox tickets) are cleared. If your account
  exists in the backup you stay signed in (the TOTP replay counter is carried over);
  otherwise you sign in again with the restored accounts.
- nginx accepts request bodies up to 64 MB for restores.

### Scheduled backups

Code: [`app/backup_schedule.py`](../backend/app/backup_schedule.py).

- Written only to a **folder mounted into the api container** (a NAS share or host folder;
  see the comment in `docker-compose.yml`), never to a Docker volume by default: a backup on
  the database's own disk doesn't survive that disk. `check_directory` requires the folder
  to exist, be writable by uid 10001 and sit on a mount (some parent other than `/` is a
  mount point), so backups can't land on the container's throwaway layer. The schedule
  can't be switched on until that passes.
- Settings in `app_settings["backup_schedule"]`: daily or weekly, an hour (and weekday) in
  an IANA time zone (the browser's, via `zoneinfo` + `tzdata`), keep N, include history,
  folder, and `since` (when the timing last changed). The outcome of the last run is in
  `app_settings["backup_state"]`.
- The monitor runner calls `run_scheduled_backup_if_due` each tick, in its own task so a
  slow write never delays checks. It runs once the most recent scheduled time is newer than
  both the last attempt and `since`. A failed run waits for the next slot.
- Files are `homelab-hub-auto-YYYYMMDD-HHMMSS.json.gz` (the same format as a download),
  written to `.part` and renamed; only files matching that name are pruned to the newest N.
  Success is audited as `backup.scheduled`; failure as `backup.scheduled_failed`, which is
  also a `security` notification.
- `GET/PUT /backup/schedule` (admin) include the folder check, next run and the files;
  `POST /backup/run` writes one now; `POST /backup/files/{name}` downloads one (password +
  TOTP, audited as `backup.file_download`); `DELETE /backup/files/{name}` removes one.

---

## 15. Frontend

React 18 + TypeScript, built by Vite into static files; plain CSS, no UI framework.

```
src/
  main.tsx          router, ToastProvider, ConfirmProvider, AuthProvider, TooltipLayer
  App.tsx           unauthenticated → AuthScreen; otherwise ThemeProvider + Shell + routes (404 for anything unknown)
  auth.tsx          AuthProvider: GET /auth/status, re-checks on any 401 ("hub:unauthorized" event) and
                    then flags `expired` so the sign-in screen says so; prefs + savePrefs (optimistic PUT /me/preferences)
  theme.tsx         ThemeProvider: loads appearance, merges the user's look, sets CSS variables and
                    data attributes (theme, palette, font, density, layout, surfaces), custom CSS; Wallpaper
  ui/               the component kit (below): Dialog, ConfirmDialog + useConfirm, Toast + useToast, Tabs,
                    Menu, Tooltip + IconButton + TooltipLayer, Kbd, Skeleton/PageSkeleton, EmptyState,
                    ErrorState, TimeAgo/DateTime
  lib/api.ts        fetch wrapper (same-origin cookies, CSRF header, error messages, online/offline
                    events, checkConnection) + all types
  lib/hooks.ts      useApi (GET + data/error/loading/reload, optional polling), usePoll (interval while
                    visible, returns error + retry), useNow (shared 15 s clock), errMsg
  lib/shortcuts.ts  useShortcut (one window listener, mod+key, single keys, `g s` sequences) + SHORTCUTS list
  lib/platform.ts   IS_APPLE, keyLabels(): the only place the Mac key symbols are spelled out
  lib/title.ts      usePageTitle, setHubTitle, setDownCount (title count + favicon badge)
  lib/media.ts      useMedia(query)
  lib/services.tsx  ServicesProvider: one shared, polled GET /dashboard for the Services page,
                    pinned sidebar items, breadcrumbs and search; worst-status helpers; last error
  lib/format.ts     bytes, durations, percentages, locale numbers and dates, "time ago"
  lib/grafana.tsx   GrafanaProvider (is Grafana connected, where panels load from), embed URLs,
                    {{ip}}-style service values
  components/       Shell (sidebar, pinned services, phone tab bar, shortcuts), ShortcutHelp (the `?` sheet),
                    ConnectionBanner, QuickSearch, ServiceCard
                    (card, list row, pin and ↗ buttons, maintenance badge, degraded status),
                    ServiceForm (the service settings form), ServiceEditor (add/edit dialog,
                    blank or from a template), MonitorHistory, GroupEditor, Bookmarks (section and editor),
                    WidgetView/WidgetEditor, ConfigFields (generated forms), MonitorEditor, GuestPanel,
                    ProxmoxViews (storage, backups, tasks), Snapshots, HubMaintenance (banner,
                    settings panel), DocsPanel, VaultPanel, Grafana (GrafanaFrame, dashboard
                    and panel pickers, variables editor), common (ServiceIcon, Dot, Markdown, Meter, Breadcrumbs)
  components/site/  service site tabs: OverviewTab, MonitorsTab, MetricsTab, InfrastructureTab,
                    ActivityTab, SettingsTab, MaintenanceDialog
  pages/            AuthScreen, ServicesPage, ServicePage, StatusPage, VaultPage, ProxmoxPage,
                    GuestPage, ConsolePage, MetricsPage, NetworkPage, StatusBoard, DocLinkPage,
                    NotFound, SettingsPage (the section list)
  pages/settings/   one file per Settings section: Appearance, Account, Users, Proxmox, Integrations,
                    Notifications, Automations, Import & export, Backup, Audit
  lib/searchActions.ts  the search palette's actions
  lib/look.ts       look options, presets, effectiveLook(), hour12()
  lib/fonts.ts      self-hosted fonts, loadFont()
  lib/errors.ts     friendlyMessage(): plain-language monitor errors (MonitorMessage shows them)
  components/LookEditor.tsx  the look editor and live preview (Settings › Appearance)
  styles.css        imports styles/*.css in cascade order: tokens (design tokens, theme variables),
                    surfaces, shell, controls, dashboard, content, overlays, … pages …, utilities,
                    ui-kit, responsive, system, themes (fonts, palettes, density), refinements
e2e/visual.spec.ts  Playwright visual checks (see §16)
```

| Route | Page |
|---|---|
| `/services` (`?q=&tag=&group=&status=`) | Services page (the landing page) |
| `/services/:slug` and `/services/:slug/{docs,vault,monitors,metrics,infrastructure,activity,settings}` (`docs?doc=<id>`) | Service site (vault and settings: editors+; metrics once Grafana is connected) |
| `/status` | All monitors with history sparkline |
| `/vault` | Every vault item across services, plus shared ones (editors+) |
| `/proxmox` (`?view=storage\|backups\|tasks`, `&q=`, `&vmid=<conn>:<vmid>`) | Nodes and guests; state is in the URL via the router |
| `/proxmox/:conn/:node/:kind/:vmid` | One guest: status, config, power, snapshots, backups, metrics |
| `/console/:conn/:node/:kind/:vmid` | Full-page console |
| `/metrics` (`?d=<dashboard uid>`) | Grafana dashboards picked by an admin, one per tab |

Old addresses still work: `/` → `/services`, `/s/:slug?tab=docs&doc=3` →
`/services/:slug/docs?doc=3`, `/monitors` → `/status` (redirects in the router, so query
strings are kept). Notifications link to `/services/<slug>` or `/status`.

**Navigation.** The sidebar lists Search, Services, Status, Vault (editors+), Proxmox, Metrics
(once Grafana is connected), then
the user's **Pinned** services with their status dots, then Settings. Pages below the top
level show breadcrumbs (`Services › Media › Sonarr › Docs`; guest pages and consoles go
back through the linked service, or through Proxmox and the guest page). While a hub-wide
maintenance window is on, a banner shows at the top of every page. Unknown addresses (also
inside Settings and Network) show a 404 page instead of redirecting.

| Settings route | |
|---|---|
| `/settings/{appearance,account,users,proxmox,integrations,notifications,automations,import-export,backup,audit}` | Settings, with a list of sections on the left like macOS System Settings (a strip across the top below 1100 px; all but appearance and account need an editor or admin) |

**Look and feel.** The "liquid glass" style is one `.glass` class:
`rgba(var(--glass-rgb), var(--glass-opacity))` background + `backdrop-filter: blur(var(--glass-blur)) saturate(180%)`
+ a light inner top edge + soft shadow, over a gradient wallpaper. Every value is a CSS
variable that `ThemeProvider` sets from the appearance settings, which is what makes the
look customisable from the UI without rebuilding. System font stack starts with SF Pro.
Dark mode is a deep, near-black palette: the dark wallpaper presets are almost-black gradients
with faint, desaturated glows, glass is a neutral `17, 18, 22` with quiet hairlines and lower
saturation (130%), and the current page (sidebar, search palette) is tinted with the accent rather than
filled with it. Status colours are slightly muted in dark mode. Light mode is unchanged.

**Services page editing** uses `@dnd-kit` with one `DndContext` for both cards and groups:
each group is a `SortableContext` with a droppable zone (so empty groups accept drops),
`onDragOver` moves a card between groups live, and `onDragEnd` reorders within a group. Groups
are sortable too (ids `group-<id>`, dragged by their handle); a custom collision detector
lets groups collide only with groups and cards only with cards and zones. Every drop is
saved with `PUT /layout`. Fresh data from polling doesn't rebuild the layout mid-drag.
Pointer, touch (press and hold) and keyboard sensors are enabled.

**Frontend kit** ([`src/ui/`](../frontend/src/ui/index.ts), Phase 6). Every screen uses the
same few components instead of browser popups or one-off markup:

| Component | Use |
|---|---|
| `Dialog` | Modal over a dimmed page; Escape or a click outside closes only the topmost one, Tab is trapped inside, focus returns to the opener. |
| `ConfirmDialog`, `useConfirm()` | `if (!(await confirm({ title, message, confirmLabel })))` replaces `window.confirm()`. |
| `useToast()` | `toast.success("Saved")`, `toast.error(e)` at the bottom of the screen, instead of `alert()` or silent failures. |
| `Tabs` | Segmented tabs; route tabs (`to`) are links with `aria-current`, others a `tablist`. Arrow keys, Home, End. |
| `Menu` | A button that opens a list of actions (the service page's ⋯ menu). |
| `ContextMenuProvider`, `useContextMenu()`, `usePageMenu()` | The right-click menu (§14): sections with titles, checkmarks, hints and one level of submenus. |
| `Tooltip`, `IconButton`, `TooltipLayer` | One delegated tooltip layer: anything with `data-tip` gets a glass tooltip on hover and keyboard focus; `.truncate` (and card and row titles) show their full text only when cut off. `IconButton` always has an `aria-label`. |
| `Kbd` | `<Kbd combo="mod+k" />` shows the Mac symbols on Apple devices and `Ctrl K` elsewhere. |
| `Skeleton`, `PageSkeleton`, `EmptyState`, `ErrorState` | Loading placeholders, "nothing here yet, here's what to do", and "couldn't load: reason + Try again". Every page has all three. |
| `TimeAgo`, `DateTime` | Live "5m ago" labels (one shared 15 s clock) with the full local date in the tooltip; dates follow the browser locale. |

ESLint enforces it: `no-alert` and `no-restricted-globals` ban `alert`/`confirm`/`prompt`, a
`no-restricted-syntax` rule bans the Mac key symbols outside `lib/platform.ts`, and a few
jsx-a11y rules require names on controls. Inline `style={{…}}` is only used for computed
values (meter widths, chart heights, drag transforms, the accent swatches, slider fill); everything
else is a class built on the design tokens. `Range` is the kit's slider (accent-filled track).

**Design tokens** live in `styles/tokens.css`: a spacing scale (`--space-4` … `--space-32`,
used by utilities such as `.mt-12` and `.gap-6`), a six-step type scale (`--fs-caption` 12,
`--fs-small` 13, `--fs-body` 14, `--fs-title` 16, `--fs-heading` 20, `--fs-display` 28 px, each
times `--text-scale`; the older `--fs-2xs` … `--fs-3xl` names alias them), four weights
(`--fw-*`), icon sizes (`--icon-*`), radii (`--radius-xs` … `--radius-pill`, times
`--radius-scale`), `--density` (padding multiplier), colours for text on accent fills
(`--on-accent`), the page background (`--page-bg`) and the touch target (`--tap`, 44 px). Use
tokens, not raw px sizes or hex colours, so palettes, text size and corners apply everywhere.

**Keyboard shortcuts** go through `useShortcut()` ([`lib/shortcuts.ts`](../frontend/src/lib/shortcuts.ts)):
`mod+k` (Cmd on Apple devices, Ctrl elsewhere) and `/` search, `?` the shortcut sheet,
`g s`/`g t`/`g p`/`g n`/`g v` go to Services, Status, Proxmox, Network, Vault, `,` Settings, `e`
edits (the Services layout, a service's settings, the open doc), `mod+s` saves a doc, Escape
closes. Plain keys are ignored while typing; the newest registration wins, so a dialog beats
the page. The platform comes from `navigator.userAgentData.platform`, then `navigator.platform`
(iPadOS counts as Apple).

**Tab title and favicon.** Pages call `usePageTitle("Docs", "Sonarr")` → `Docs · Sonarr · Homelab Hub`
(the hub name from Appearance). The Shell polls `/monitors` every 30 s; while enabled monitors
are down the title starts with `(2)` and the favicon gets a red badge (drawn on a canvas).

**Connection banner and expired sessions.** `lib/api.ts` raises `hub:offline` when a fetch
fails or nginx answers 502–504, and `hub:online` on the next good answer. `ConnectionBanner`
then retries `/api/health` with a growing delay (3 s up to 30 s) and a Retry now button. A 401
re-checks the session; if it had ended, the sign-in screen says so, and because the address
never changes while signed out, signing in again lands on the same page.

**Device and platform awareness** (all in `styles.css`):
- Phone (< 760 px): tab bar, single-column forms, tables scroll inside themselves. Tablet
  (760–1100 px): the sidebar collapses to icons (names move into tooltips) and Settings sections
  become a strip. Laptop and wide: full sidebar. Safe-area insets pad the shell, tab bar,
  dialogs and toasts. The Playwright checks fail if anything scrolls sideways.
- Touch (`pointer: coarse`): 44 px tap targets, nothing hover-only (card actions, edit tools and
  drag handles always visible), drag-and-drop uses dnd-kit's touch sensor (press and hold).
- `prefers-reduced-motion` turns animations off; `prefers-reduced-transparency` (with
  **Panels: Automatic**) or **Panels: Solid** in Settings › Appearance (`preferences.surfaces`,
  per user) swaps glass for solid surfaces; `prefers-contrast: more` strengthens borders and
  secondary text; `forced-colors` keeps status dots visible.
- Status dots differ by shape as well as colour (down is a diamond, warning a triangle, unknown
  a ring) and carry their status as an accessible name. Focus rings use `:focus-visible`; a
  skip link jumps to the content.
- Browsers: `-webkit-backdrop-filter` everywhere for Safari; Firefox gets a smaller blur and a
  more opaque glass; without backdrop-filter at all glass becomes nearly opaque; thin themed
  scrollbars on Windows; the font stack falls back to Segoe UI Variable / Segoe UI, Cantarell,
  Ubuntu and Noto.

**Polling, not push.** `usePoll` runs a function on an interval only while the tab is
visible: services (shared provider) 30 s, widgets 30 s, Proxmox page 10 s, guest panel 10 s, monitors 15 s.
*Why:* simpler than WebSockets for every view, and the server caches widget data anyway.

**Service icons** accept an image URL or a [dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
name (fetched from jsDelivr), falling back to a coloured letter.

**Mobile.** Below 760 px the sidebar becomes a bottom tab bar with only Services, Status and
Search, and the Services toolbar keeps only the filter box and "Needs attention"; Proxmox actions and admin pages are hidden (`.desktop-only`). This matches the
goal "mobile for status and quick links, desktop for control".

**Status board** (`/board`, [`pages/StatusBoard.tsx`](../frontend/src/pages/StatusBoard.tsx)) is
routed outside the Shell: big tiles for every monitored, visible service, problems first, a
clock, and a screen wake lock. It uses the normal session, so it still needs a signed-in user.

**Installable app:** `public/manifest.webmanifest` with 192/512 px and maskable icons plus an
Apple touch icon, so "Add to Home Screen" opens the hub standalone. There's no service worker:
the hub is useless offline, and a cache could show stale status.

**Per-user layouts:** `preferences.hidden_services` and `preferences.group_order` (Customize my
view on the Services page) hide services and reorder groups for one user. Edit mode still
shows and saves the shared layout.

**Type checking, lint and format** run in CI (`npm run typecheck`, `npm run lint`, `npm run
format:check`) but not in the Docker build (`vite build` only), so a type error can't block
deploying a fix; CI still catches it. Prettier uses a 140-column line.

---

## 16. CI, images and releases

Workflow: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml). Runs on every push to
`main`, every pull request, and manually.

| Job | Steps |
|---|---|
| **Frontend typecheck, lint and format** | `npm install`, `npm run typecheck`, ESLint with no warnings allowed, `prettier --check` |
| **Backend lint (Ruff)** | `ruff check .` with [`ruff.toml`](../ruff.toml) (pyflakes, pycodestyle, import order, bugbear, pyupgrade, simplify) over `backend/` and `scripts/` |
| **Build, smoke test, publish images** | build both images → start the stack with **no configuration** → run [`scripts/smoke_test.py`](../scripts/smoke_test.py) → `down`/`up` and confirm secrets persisted → fresh stack seeded by [`scripts/visual_seed.py`](../scripts/visual_seed.py) → Playwright visual checks → on `main`, push images to GHCR |

**Visual checks** ([`frontend/e2e/visual.spec.ts`](../frontend/e2e/visual.spec.ts),
[`playwright.config.ts`](../frontend/playwright.config.ts)): the seed script sets up an admin and
demo data (services, one monitor down, docs, vault items, bookmarks) and saves the session as a
Playwright storage state. Playwright then opens every main page (Services, a service and its
tabs, Status, Vault, Proxmox, Network, Settings sections, the status board, a 404 and the
sign-in screen) at phone (390 px), tablet (820 px), laptop (1280 px) and wide (1728 px), in
light and dark, and fails on console errors, sideways scrolling, buttons without an accessible
name, and tap targets under 40 px on touch sizes. It also checks the `?` sheet shows `Ctrl K` on
Linux, `g t` goes to Status, and the tab title. Screenshots of every page are uploaded as the
`visual-checks` artifact. Locally: `python scripts/visual_seed.py http://127.0.0.1:8080
frontend/e2e/.auth/state.json`, then `cd frontend && npx playwright test` (needs a fresh stack).

The smoke test walks the real first-visit flow and every major API: SPA served, setup
required, recovery key offered, CSRF guard, admin creation, enrol-only session blocked,
TOTP enrolment (computes real codes with `pyotp`), setup endpoints closed afterwards,
dashboard seed data, services by slug, per-user preferences (merge, dedupe, 422 on bad
values), the app routes (`/services`, `/status`, `/vault`, old `/s/…` and `/monitors`), docs, vault (secret absent from list, reveal works,
TOTP codes), HTTP and TCP monitors, widget types, a custom API widget and the monitor
widget returning data, search, Proxmox inventory, appearance settings, the audit log, service
sites, `/api/metrics` and the Grafana webhook, the Phase 4 features (shared vault items,
snapshot validation, hub-wide maintenance, the delivery log, scheduled backups, audit filters
and CSV, sign out everywhere else), and logout → password → TOTP prompt.

[`scripts/backup-test/`](../scripts/backup-test/docker-compose.yml) mounts a tmpfs at
`/backups` so CI (`SMOKE_BACKUPS=1`) writes, prunes, downloads and deletes scheduled backups.

The stack job also starts Grafana and Prometheus from
[`scripts/grafana-test/`](../scripts/grafana-test/docker-compose.yml) (a provisioned dashboard,
auth proxy trusting only the api container's pinned address) and runs the smoke test with
`SMOKE_GRAFANA` set: connection test, panel picker, sign-in through the hub (and spoofed headers
ignored), direct mode, PromQL widgets and monitors. `/api/metrics` is checked with
`promtool check metrics`.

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
| POST | `/auth/login/passkey/options` | mfa stage | WebAuthn options for the user's passkeys |
| POST | `/auth/login/passkey` | mfa stage | passkey assertion → full session (audited) |
| GET | `/auth/passkeys` | viewer | your passkeys |
| POST | `/auth/passkeys/options` | viewer | registration options |
| POST | `/auth/passkeys` | viewer | `{name, code, credential}`: add a passkey; needs a TOTP code (audited) |
| DELETE | `/auth/passkeys/{id}` | viewer | remove one of your passkeys (audited) |
| POST | `/auth/logout` | — | clear cookie |
| GET | `/auth/me` | viewer | current user |
| POST | `/auth/password` | viewer | change own password (signs out other sessions) |
| POST | `/auth/totp/reset` | viewer | password + code → re-enrol 2FA |
| GET | `/auth/sign-ins` (`?limit=`) | viewer | your recent sign-ins: time and IP |
| POST | `/auth/sessions/revoke` | viewer | sign out every other session; this one stays (audited) |
| POST | `/auth/recovery-key` | admin | password + code → recovery key (audited) |
| POST | `/auth/recovery-key/rotate` | admin | password + code → re-encrypt everything with a new key; returns it (audited) |

### Users

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/users` | admin | list |
| POST | `/users` | admin | create (user enrols 2FA at first sign-in) |
| PATCH | `/users/{id}` | admin | name, role, active, password, `reset_totp` |
| DELETE | `/users/{id}` | admin | delete |
| GET | `/users/directory` | viewer | active users' ids and names (owner picker) |
| PUT | `/me/preferences` | viewer | merge own preferences (`pinned`, `collapsed_groups`, `services_view`, `services_sort`, `hide_header_widgets`, `hidden_services`, `group_order`) |

### Dashboard, groups, services

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/dashboard` | viewer | groups + services + header widgets + bookmarks |
| PUT | `/layout` | editor | save group order and card placement |
| POST | `/groups` | editor | create group |
| PATCH | `/groups/{id}` | editor | rename, columns, collapsed, icon |
| DELETE | `/groups/{id}` | editor | delete (services become ungrouped) |
| GET | `/services` | viewer | all services |
| GET | `/services/{id or slug}` | viewer | one service with notes |
| POST | `/services` | editor | create |
| PUT | `/services/{id}` | editor | update (slug follows the name) |
| DELETE | `/services/{id}` | editor | delete with its docs, vault, widgets, monitors |
| GET | `/services/{id}/uptime` | viewer | uptime % over 24 h / 7 d / 30 d, per monitor and overall |
| GET | `/services/{id}/activity` (`?limit=`) | viewer | timeline (vault entries for editors+ only) |
| POST | `/services/{id}/maintenance` | editor | `{enabled, until?, reason?}` (audited) |
| POST | `/services/{id}/check` | editor | run all its enabled monitors now |
| GET | `/service-templates` | viewer | template list |
| POST | `/services/from-template` | editor | `{template, name?, host?, url?, group_id?, proxmox?}` |
| GET | `/bookmarks` | viewer | all bookmarks, in order |
| POST | `/bookmarks` | editor | `{category, name, url, icon?, abbr?, description?}` (audited) |
| PUT | `/bookmarks/{id}` | editor | update (audited) |
| PUT | `/bookmarks/order` | editor | `{ids}` in the new order |
| DELETE | `/bookmarks/{id}` | editor | delete (audited) |
| POST | `/import/homepage/preview` | editor | `{services_yaml?, widgets_yaml?, bookmarks_yaml?}` → the plan; changes nothing |
| POST | `/import/homepage` | editor | same body; creates the plan → `{created, …plan}` (audited) |
| POST | `/export/homepage` | editor | `{file}` (`services`, `widgets` or `bookmarks`) → a YAML file without secrets (audited) |
| GET | `/network/inventory` | viewer | every service's addresses with shared IPs, port and MAC clashes, and a summary |
| POST | `/network/fill` | editor | `{apply}`: suggest (or apply, audited) IPs and MACs from Proxmox and UniFi |
| GET | `/network/certificates` | viewer | TLS and domain monitors with days left |
| POST | `/services/{id}/wake` | editor | send a Wake-on-LAN packet (audited) |
| GET | `/services/{id}/containers` | viewer | containers from the service's Docker and Portainer widgets |

### Docs and vault

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/services/{id}/docs` | viewer | list pages |
| POST | `/services/{id}/docs` | editor | create page |
| PUT | `/docs/{id}` | editor | update page |
| DELETE | `/docs/{id}` | editor | delete page |
| GET | `/docs/{id}/versions` | viewer | earlier versions, newest first |
| GET | `/docs/{id}/versions/{vid}` | viewer | one version's text |
| POST | `/docs/{id}/versions/{vid}/restore` | editor | restore it; the current text is kept as a version (audited) |
| GET | `/docs/resolve?to=Service/Doc` | viewer | `{slug, doc_id}` for a `[[link]]` |
| GET | `/docs/{id}/attachments` | viewer | attachments (no data) |
| POST | `/docs/{id}/attachments` | editor | `{filename, content_type, data}` (base64; audited) |
| GET | `/attachments/{id}` | viewer | download |
| DELETE | `/attachments/{id}` | editor | delete (audited) |
| GET | `/services/{id}/vault` (`?pinned=true`) | editor | list items (no secrets) |
| POST | `/services/{id}/vault` | editor | add item |
| PUT | `/vault/{id}` | editor | update (`secret: null` keeps it) |
| DELETE | `/vault/{id}` | editor | delete |
| POST | `/vault/{id}/reveal` (`?copy=true`) | editor | secret value (audited as `vault.reveal` or `vault.copy`) |
| PATCH | `/vault/{id}/pin` | editor | `{pinned}`: show on the service's Overview (audited; not for shared items) |
| GET | `/vault` (`?q=&type=&service=<id>\|shared`) | editor | every item with its service (no secrets) |
| POST | `/vault` | editor | add an item, shared unless `service_id` is given |
| PATCH | `/vault/{id}/service` | editor | `{service_id}`: move to a service, or `null` for shared (audited) |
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
| POST | `/proxmox/{conn}/{node}/{kind}/{vmid}/backup` | editor | start vzdump (audited) |
| GET | `/proxmox/{conn}/{node}/{kind}/{vmid}/snapshots` | viewer | snapshots, newest first |
| POST | `/proxmox/{conn}/{node}/{kind}/{vmid}/snapshots` | editor | `{name, description?, vmstate?}` take one (audited) |
| POST | `/proxmox/{conn}/{node}/{kind}/{vmid}/snapshots/{name}/rollback` | editor | roll back (audited) |
| DELETE | `/proxmox/{conn}/{node}/{kind}/{vmid}/snapshots/{name}` | editor | delete (audited) |
| GET | `/proxmox/{conn}/{node}/{kind}/{vmid}/addresses` | viewer | the guest's IPs (`error` instead of failing) |
| POST | `/proxmox/{conn}/{node}/qemu/{vmid}/vnc` | admin | create a single-use VNC session → `{session, password}` |
| WS | `/proxmox/vnc/{session}` | admin | graphical console relay (audited) |
| GET | `/proxmox/{conn}/tasks` (`?limit=`) | viewer | recent cluster tasks |
| GET | `/proxmox/{conn}/{node}/tasks/{upid}` | viewer | task status + log |
| GET | `/proxmox/{conn}/{node}/storage` | viewer | storages of a node |
| GET | `/proxmox/{conn}/{node}/storage/{storage}/backups` (`?vmid=`) | viewer | backups on a storage |
| WS | `/proxmox/{conn}/{node}/{kind}/{vmid}/console` | admin | terminal (audited); `kind=node` for host shell |

### Notifications and backup

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/notifications/types` | admin | channel types + event kinds (drives the form) |
| GET | `/notifications/channels` | admin | list (no secrets) |
| POST | `/notifications/channels` | admin | create |
| PUT | `/notifications/channels/{id}` | admin | update (blank secrets kept) |
| DELETE | `/notifications/channels/{id}` | admin | delete |
| POST | `/notifications/channels/{id}/test` | admin | send a test → `{ok, error}` (not retried) |
| GET | `/notifications/channels/{id}/deliveries` | admin | the last 50 deliveries, with attempts and retries pending |
| GET/PUT | `/notifications/settings` | admin | hub base URL for links |
| POST | `/backup` | admin | password + code → gzipped backup download (audited) |
| POST | `/backup/inspect` | admin | summary of an uploaded backup |
| POST | `/backup/restore` | admin | password + code (+ old recovery key) → restore (audited) |
| GET/PUT | `/backup/schedule` | admin | scheduled backups: settings, folder check, next run, last result, files |
| POST | `/backup/run` | admin | write a backup to the folder now |
| POST | `/backup/files/{name}` | admin | password + code → that stored backup (audited) |
| DELETE | `/backup/files/{name}` | admin | delete a stored backup (audited) |
| GET / POST | `/automations` | admin | list / create (webhook headers are write-only: `headers_set`) |
| PUT / DELETE | `/automations/{id}` | admin | update (the kind can't change) / delete (audited) |
| POST | `/automations/{id}/run` | admin | run it now → its result |

### Settings, search, audit, health

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/settings` | viewer | appearance |
| PUT | `/settings/appearance` | admin | update appearance |
| GET | `/search?q=` | viewer | services (name, description, IP, host, URL), docs, bookmarks, vault names (editor+) |
| GET | `/audit` (`?user=&action=&since=&until=&before=&limit=`) | admin | a page of entries, newest first → `{entries, next_before}` |
| GET | `/audit/facets` | admin | users and actions present, for filters |
| GET | `/audit.csv` (same filters) | admin | CSV export |
| GET | `/maintenance` | viewer | the hub-wide maintenance window, or null |
| POST | `/maintenance` | admin | `{enabled, until?, reason?}` (audited) |
| GET | `/health` | — | liveness (used by healthchecks and CI) |

### Phase 7

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET / DELETE | `/auth/sessions`, `/auth/sessions/{sid}` | any | signed-in devices; sign one out |
| GET / PUT | `/maintenance/windows` | editor / admin | recurring windows |
| GET / POST / PUT / DELETE | `/incidents[/{id}]` (`?service_id=&state=&limit=`) | viewer / editor | incidents |
| GET \| POST | `/hooks/push/{id}/{token}?status=&msg=` | — | heartbeat check-in |
| POST | `/monitors/{id}/push-url` | editor | new check-in URL |
| GET / POST / PUT / DELETE | `/notifications/mine[/{id}]`, `…/{id}/test`, `…/{id}/deliveries` | any | personal channels |
| GET | `/notifications/push-key` | any | VAPID public key |
| GET | `/proxmox/{conn}/backup-coverage`, `/proxmox/{conn}/nodes`, `/proxmox/{conn}/{node}/disks` | viewer | health |
| GET | `/proxmox/{conn}/{node}/updates` | editor | host packages |
| GET / PUT | `/proxmox/health-settings` | viewer / admin | thresholds, alerts |
| GET / PATCH | `/proxmox/{conn}/{node}/{kind}/{vmid}/config-history`, `…/meta` | viewer / editor | history; notes and tags |
| GET / POST | `/proxmox/{conn}/{node}/create-options`, `/proxmox/{conn}/{node}/lxc`, `/proxmox/stacks`, `/proxmox/jobs/{id}` | admin | new container, compose stack, job progress |
| GET / POST | `/network/discover`, `/network/scan`, `/network/proxy-hosts` | editor / viewer | discovery, port scan, NPM cross-check |
| GET / POST / PUT / DELETE | `/assets[/{id}]` | viewer / editor | hardware |
| GET / POST | `/updates/images`, `/updates/images/check` | editor | image updates |
| GET / POST | `/vault/hygiene`, `/vault/import` | editor | password check, import |
| POST | `/display/pair/start`, `/display/pair/poll`, `/display/forget` | — | wall display pairing |
| POST / GET / DELETE | `/display/pair/approve`, `/display/devices[/{id}]` | admin | approve (password + TOTP), list, remove |
| GET | `/display/board` | display cookie | names, logos and states |

### Grafana, Prometheus and integrations

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET / PUT / DELETE | `/integrations/grafana` | admin | the connection (the token is write-only: `token_set`) |
| POST | `/integrations/grafana/test` | admin | health, token and Prometheus checks |
| GET | `/integrations/grafana/embed` | viewer | connected?, mode, embed base, Metrics page dashboards (no secrets) |
| GET | `/integrations/grafana/dashboards` (`?q=`) | editor | dashboard picker (Grafana `/api/search`) |
| GET | `/integrations/grafana/dashboards/{uid}` | editor | panels (collapsed rows included) and variable names |
| PUT | `/integrations/grafana/metrics-dashboards` | admin | the Metrics page's tabs |
| PUT | `/services/{id}/grafana` | editor | the site's Metrics-tab dashboard and variables |
| POST | `/integrations/hub-tokens` | admin | reveal the scrape and webhook tokens (audited) |
| POST | `/integrations/hub-tokens/rotate` | admin | replace one of them |
| GET | `/metrics` | scrape token | Prometheus text format |
| POST | `/hooks/grafana/{token}` | webhook token | Grafana alert webhook (no CSRF header needed) |
| any | `/grafana/…` (not under `/api`) | viewer | Grafana through the hub (proxy mode only), websockets included |

### Cloudflare

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET / PUT / DELETE | `/integrations/cloudflare` | admin | the connection (the token is write-only: `token_set`) |
| POST | `/integrations/cloudflare/test` | admin | checks the token and each permission |
| GET | `/integrations/cloudflare/zones` | admin | every zone the token can read, for the zone picker |
| GET | `/cloudflare/status` | viewer | connected? (no secrets) |
| GET | `/cloudflare/overview` | viewer | zones with settings, 24-hour traffic and certificates; tunnel counts |
| GET | `/cloudflare/zones/{id}/analytics` (`?range=24h\|7d\|30d`) | viewer | traffic |
| GET | `/cloudflare/zones/{id}/security` (`?range=`) | viewer | security events |
| GET | `/cloudflare/zones/{id}/certificates` | viewer | edge certificates |
| GET | `/cloudflare/tunnels` | viewer | tunnels, connections and routes |
| GET | `/cloudflare/dns` | viewer | DNS records checked against services |
| POST | `/cloudflare/zones/{id}/purge` | editor | purge everything, or `files` (audited) |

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
| JWT + `session_version` + a `sessions` row per sign-in | instant "sign out everywhere", and a list of devices to sign out one by one | one indexed lookup per request (last-seen written at most every 5 min) |
| Custom-header CSRF guard | simple and robust for a same-origin SPA | API clients must send the header too |
| Declarative widgets | dozens of integrations with little code; auto-generated forms | complex APIs (multi-step, cookies) need a new auth type |
| In-process scheduler | no extra worker container | run one `api` replica |
| Polling instead of push | simple, cache-friendly | updates are up to 10–30 s old |
| Proxied consoles (text and VNC) | one login with 2FA, credentials stay server-side | depends on Proxmox's termproxy/vncproxy protocols |
| JSON backups instead of `pg_dump` | no Postgres client tools in the image; restore can re-encrypt from an old key | only tables the hub knows about are covered |
| Grafana through the hub (auth proxy) | one login with the hub's 2FA; no anonymous Grafana | Grafana must whitelist the hub's IP; a streaming proxy in the API |
| Grafana draws graphs, the hub keeps up/down | Grafana is far better at charts; monitors and alerts still work without it | two places to look; PromQL monitors depend on Prometheus being up |
| Prebuilt GHCR images | paste one file and run; CI proves each image works | public images (the code is public anyway; no secrets are baked in) |

---

## 19. Known limitations

- Background jobs (new container, compose stack) and wall-display pairing codes live in memory:
  a restart loses a job's progress view (the work on Proxmox carries on) and pending codes.
- App notifications need HTTPS; on iPhone and iPad only after adding the hub to the home screen.
- The AMP widget needs AMP 2.4 or later; MeshCentral has no stats API, so use an HTTP monitor.
- Image update checks only see containers behind a Docker or Portainer widget.
- Wake-on-LAN broadcasts from the api container usually stop at Docker's bridge; the packet
  to the device's IP, a relay, or host networking gets around it.
- Passkeys need HTTPS (or `localhost`); their challenges are in memory, so a restart during
  sign-in means trying again.
- Network fill from UniFi reads the UniFi widget's controller (`/api/s/<site>/stat/sta`, with
  the same prefix setting as the widget) and only fills empty fields.
- The status board needs a signed-in user; there's still no public or kiosk access.
- Homepage import doesn't read `settings.yaml` (layout, columns), Docker status
  (`server`/`container`) or Kubernetes options, and can't resolve `{{HOMEPAGE_VAR_…}}`
  secrets; those widgets are marked so the key can be filled in.
- Notification retries are kept in memory; restarting the API drops pending ones (the
  delivery log then shows the last error).
- Scheduled backups need a folder mounted into the api container; there's no default
  location.
- Ping needs `net.ipv4.ping_group_range` (set in `docker-compose.yml`) or root; IPv6 targets
  need IPv6 inside the container.
- Restoring a backup from a newer hub version is refused; upgrade first.
- Cloudflare traffic uses the hourly and daily aggregate datasets, whose history depends on the
  zone's plan; a range the plan doesn't keep shows Cloudflare's error on the Traffic tab.
- Login throttling is in memory and resets on API restart.
- Widget API paths for some apps vary by version (Speedtest Tracker, Immich, Portainer);
  the error on the card says what failed.
- The console's token auth depends on the PVE version; password mode is the fallback.
- One `api` replica is assumed (scheduler, widget cache, throttle and VNC sessions are per
  process).
- Domain monitors call the public `rdap.org` service with the domain name being checked.
- One Grafana connection per hub. Hub users appear in Grafana as `hub-<username>`, so they are
  separate from Grafana's local accounts.
- `hub_notifications_failed_total` counts since the API started (Prometheus handles the reset).

---

## 20. Extending the hub

**Add an integration widget:** append a `WidgetDef` to `DEFS` in
`backend/app/widgets/registry.py` (fields, auth, requests, stats). If the app needs a
login step, add an auth type to `_auth()` in `engine.py`. No frontend change needed. If
Homepage has the same widget, add it to `WIDGETS` in `app/homepage.py` so imports pick it up.

**Add a monitor type:** write `async def check_<type>(m: Snapshot) -> Result` in
`monitoring.py`, add it to `CHECKS`, allow it in `MonitorIn.type`'s pattern, and add the
option + hint in `MonitorEditor.tsx`.

**Add a column or table:** edit `models.py`, then `alembic revision --autogenerate -m "…"`
in a dev environment, review the generated file, and commit both together.

**Store a new kind of secret:** use `encrypt_str`/`encrypt_json` with a new purpose
string and add the column to `ENCRYPTED_COLUMNS` in `app/keys.py` (key rotation and backup
restore re-encrypt from that list); never return it from a list endpoint; add an explicit, audited reveal if users
need to see it.

**Add a notification channel type:** add a `ChannelType` (fields + a sender function) to
`TYPES` in `app/notify.py`; the settings form is generated from it.

**Add an API route:** put it in the matching router with a `require_role(...)` dependency;
call it from the frontend through `lib/api.ts`; add a check to `scripts/smoke_test.py` so CI
covers it.

**Run the full check locally:**
`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`, then
`pip install pyotp && python scripts/smoke_test.py`.

---

## 21. Grafana and Prometheus

Code: [`app/grafana.py`](../backend/app/grafana.py),
[`routers/integrations.py`](../backend/app/routers/integrations.py),
[`routers/grafana_proxy.py`](../backend/app/routers/grafana_proxy.py),
[`routers/hub_metrics.py`](../backend/app/routers/hub_metrics.py),
[`lib/grafana.tsx`](../frontend/src/lib/grafana.tsx),
[`components/Grafana.tsx`](../frontend/src/components/Grafana.tsx).

**Who does what.** Hub monitors still decide up/down, drive cards, the Status page,
maintenance and notifications, and work without Grafana. Grafana draws every graph. Small
numbers on cards come from a **PromQL widget** (one Prometheus query per card, cached 15 s like
any widget) rather than Grafana iframes.

**The connection** is one `integrations` row of type `grafana`, edited in Settings →
Integrations (admins): Grafana's URL as the hub reaches it, a **Viewer** service-account token
(encrypted, purpose `integration`, never returned), an optional Prometheus URL, TLS
verification, the embedding mode, and whether hub admins get Grafana's Editor role. The
token is only used server-side: the **Test** button (`/api/health`, `/api/user`, a `vector(1)`
query), the dashboard and panel pickers (`/api/search`, `/api/dashboards/uid/<uid>`, with
collapsed rows flattened), and PromQL when no Prometheus URL is set. Then queries go through
Grafana's data source proxy (`/api/datasources/proxy/uid/<uid>/api/v1/query`) using the default
Prometheus data source, found with `/api/datasources` and cached for 5 minutes. The connection
itself is cached for 5 s, since the proxy asks for it on every request.

**Embedding modes** (per connection):

| | `proxy`, through the hub (default) | `direct`, anonymous viewer |
|---|---|---|
| Browser loads | `/grafana/…` on the hub | Grafana's own address (`browser_url` or `url`) |
| Sign-in | hub session → Grafana auth proxy headers | none (Grafana allows anonymous viewers) |
| Grafana config | `root_url = <hub>/grafana/`, `serve_from_sub_path`, `[auth.proxy]` with `whitelist = <hub IP>` and `headers = Name:X-WEBAUTH-NAME Role:X-WEBAUTH-ROLE` | `allow_embedding`, `[auth.anonymous]` Viewer |

**The proxy** (`/grafana/{path}`, mounted outside `/api`; nginx routes `/grafana/` to the API)
answers 404 unless the mode is `proxy`, and 401 without a fully signed-in hub session (cached
per cookie for 10 s, because a dashboard loads dozens of files). It streams requests and
responses with a pooled `httpx` client, using the raw (still percent-encoded) path. On the way
in it drops hop-by-hop headers, any `X-WEBAUTH-*`, `Authorization` and `X-Forwarded-*` the
browser sent, and the hub's session cookie (Grafana's own cookies pass), then sets:

- `X-WEBAUTH-USER: hub-<username>`. The prefix keeps hub accounts apart from Grafana's local
  ones; without it a hub user called `admin` would be signed in as Grafana's server admin.
- `X-WEBAUTH-NAME`: the display name.
- `X-WEBAUTH-ROLE`: `Viewer`, or `Editor` for hub admins when the connection allows it.

On the way out it drops `X-Frame-Options` (Grafana sends `deny` unless embedding is allowed);
nginx adds `SAMEORIGIN`, which is what an iframe on the hub needs. Grafana Live's websocket
(`/grafana/api/live/ws`) is relayed the same way, after the same session check and a
same-origin check on `Origin`. *Why the whitelist matters:* Grafana trusts whoever sends the
header, so it must accept it only from the hub's address.

**Embeds** (`GrafanaFrame`): a panel is `<base>/d-solo/<uid>/?panelId=…`, a whole dashboard
`<base>/d/<uid>/?kiosk`, with `from=now-<range>` (1 h / 6 h / 24 h / 7 d switch), `theme` from
the hub's light/dark mode (the iframe reloads when it changes) and `var-<name>` values. Variable
values may use `{{ip}}`, `{{host}}`, `{{slug}}`, `{{name}}`, `{{vmid}}` and `{{node}}`, filled from
the service, so one "Node exporter" dashboard serves every service.

- **Grafana panel widget** (`grafana_panel`, kind `frontend`): config `dashboard_uid`,
  `panel_id`, `range`, `vars`, `height`, set with pickers in the widget editor.
- **Metrics tab:** `services.grafana` = `{dashboard_uid, dashboard_title, vars}`, set with
  `PUT /services/{id}/grafana` (editors). Shown only once Grafana is connected.
- **Metrics page** (`/metrics`, sidebar link once connected): `metrics_dashboards` in the
  connection's config, `[{uid, title, vars}]`, managed by admins.

**PromQL** (`prom_query`): an instant query; vectors give one value per series, scalars one
value; ranges and strings are refused. The **PromQL widget** shows a label + query + format,
plus optional extra `{label, query, fmt}` values; several series are added up. The **PromQL
monitor** is up when every series is above `config.above` (default 0) and down when one isn't,
when the query returns nothing, or when Prometheus can't be reached. Template values come from
the monitor's service (`Snapshot.values`); on a header widget there is no service, so a
template there is an error that says so.

**`GET /api/metrics`** needs `Authorization: Bearer <scrape token>`. The scrape token and the
webhook token live in the `hub_metrics` integration row, are generated on first use, and are
shown (audited, `integration.tokens_shown`) and rotated in Settings → Integrations. Series, all
passing `promtool check metrics`:

| Metric | Type | Labels |
|---|---|---|
| `hub_monitor_up` | gauge | monitor, service (slug), type; 1 up/warn, 0 down, unknown left out |
| `hub_monitor_warning` | gauge | same |
| `hub_monitor_latency_seconds` | gauge | same |
| `hub_monitor_last_check_timestamp_seconds` | gauge | same |
| `hub_monitor_cert_expiry_seconds` | gauge | same, tls and domain monitors (from the last result's expiry date) |
| `hub_service_maintenance` | gauge | service |
| `hub_grafana_alerts_firing` | gauge | service |
| `hub_notifications_failed_total` | counter | channel (since the API started) |

**Grafana alerts** (`POST /api/hooks/grafana/<webhook token>`, a Grafana webhook contact point;
exempt from the CSRF header check because it never uses the cookie): each alert is matched to a
service by its `service` label (the hub slug). Firing alerts are upserted into `grafana_alerts`
by fingerprint; resolved ones are deleted. Each change writes `grafana.firing` /
`grafana.resolved` to the audit log with the service id (so it appears in Activity, under
Monitors) and is sent to notification channels subscribed to the `grafana` event kind. The site
shows a red banner while alerts are firing.

