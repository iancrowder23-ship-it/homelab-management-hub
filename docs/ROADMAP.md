# Homelab Hub — Roadmap

The plan for turning the current hub into a polished product. It covers what we're building,
what's wrong today, and each phase with what it changes and when it's done. Nothing here is
built yet unless it's ticked.

How the hub works today: [ARCHITECTURE.md](ARCHITECTURE.md). Rules every change follows:
[AGENTS.md](../AGENTS.md). When a phase ships, its user-visible changes go in
[CHANGELOG.md](../CHANGELOG.md) and ARCHITECTURE.md is updated to match.

**Phases**

1. [Navigation and the Services page](#phase-1--navigation-and-the-services-page)
2. [Services as full sites](#phase-2--services-as-full-sites)
3. [Grafana and Prometheus](#phase-3--grafana-and-prometheus)
4. [Finishing what's started](#phase-4--finishing-whats-started)
5. [Add-ons](#phase-5--add-ons)
6. [Final polish and cleanup](#phase-6--final-polish-and-cleanup)

[Open decisions](#open-decisions) · [Out of scope](#out-of-scope)

### For the session that builds this

- Read [AGENTS.md](../AGENTS.md), [ARCHITECTURE.md](ARCHITECTURE.md) and this file first.
- Work through the phases in order. Settle the open decisions for a phase before starting it.
- Tick items off here as they ship (`- [x]`, or "**Shipped:**" on a paragraph), and keep the
  CHANGELOG and ARCHITECTURE in step with each change.
- Every route and feature added needs a check in `scripts/smoke_test.py`, so CI covers it.

---

## What we're building

One place to run a homelab. Every service is a small **site** that holds its docs, credentials,
health checks, live stats, metrics and the Proxmox guest it runs on. Around the sites sit
day-to-day Proxmox control, alerting and the hub's own backups.

- **Who uses it:** a handful of trusted people. Admins and editors run the lab; viewers (family,
  a wall display) just look. Everyone signs in with TOTP, unless an admin turns it off
  for a viewer or editor (decision 9).
- **Where:** your tailnet or LAN only. Never on the public internet.
- **Devices:** the desktop is for control. A phone is for checking status and opening links.
- **Feel:** a clean macOS-style app with liquid-glass accents. It should feel built on purpose,
  not assembled.
- **Graphs:** Grafana draws them, from Prometheus (Phase 3). The hub doesn't grow its own
  charting system. Hub monitors stay, because they decide up/down and send the alerts.

## What's wrong today

These are the problems that make the hub feel "vibe-coded". Each one is fixed in the phase
shown.

| Problem | Where | Fixed in |
|---|---|---|
| You can't get to a service from the sidebar. Cards open the app's own URL, and the site hides behind a small "Details" link. | `Shell.tsx`, `ServiceCard.tsx` | 1 ✓ |
| The sidebar has an "Infrastructure" heading over a single item. | `Shell.tsx` | 1 ✓ |
| Groups are added, renamed and deleted with `prompt()`, `confirm()` and `alert()`. | `Dashboard.tsx` | 1 ✓ |
| `service_groups.icon` and `collapsed` are stored but never used in the UI. | `models.py`, `Dashboard.tsx` | 1 ✓ |
| "Dashboard" holds nothing but services, so the name doesn't fit. | everywhere | 1 ✓ |
| Search sends a Proxmox guest to the general `/proxmox` page, not to that guest. | `QuickSearch.tsx` | 1 ✓ |
| A service page is one long column: widgets, notes, monitors, guest and backups are stacked on Overview. | `ServicePage.tsx` | 2 ✓ |
| Vault items can exist without a service in the database, but no page shows them. | `models.py`, vault UI | 4 ✓ |
| Settings is a row of buttons with Proxmox connections tucked inside. | `SettingsPage.tsx` | 4 ✓ |
| Shortcut hints always say `⌘K` and `⌘S`, even on Windows and Linux. | `Shell.tsx`, `DocsPanel.tsx` | 6 |
| The Proxmox page updates the URL with `history.replaceState`, bypassing the router. | `ProxmoxPage.tsx` | 1 ✓ |
| The empty Monitors page doesn't mention ping checks. | `MonitorsPage.tsx` | 1 ✓ |
| Lots of inline `style={{…}}`; `SettingsPage.tsx` was a 430-line file with six screens in it (split into one file per section in Phase 4). | frontend | 6 |

---

## Phase 1 — Navigation and the Services page

**Goal:** the app has a clear structure. Services is the home page, and every service is one
click from anywhere.

**Shipped:** everything in this phase. The sidebar's Metrics link arrived with the Grafana
connection in Phase 3. Service tabs already use paths (`/services/:slug/docs`,
`/vault`), so Phase 2 only adds more of them.

### Sidebar

```
Search            ⌘K / Ctrl K
Services          ← the old dashboard; the landing page
Status            ← "Monitors", renamed
Vault             ← the full page arrived in Phase 4
Proxmox
Metrics           ← only shown once a Grafana connection exists (Phase 3)
── Pinned ──      ← services you've starred, one click away (per user)
Settings
you · role · sign out
```

- Remove the "Infrastructure" heading.
- **Pinned services:** a star on each service, stored per user (`users.preferences.pinned`, so
  no migration is needed). They show in the sidebar with their status dot.
- **Phone tab bar:** Services · Status · Search.

### Routes

| New | Old (keeps working as a redirect) |
|---|---|
| `/services` | `/` |
| `/services/:slug` (`/docs`, `/vault`, … in Phase 2) | `/s/:slug?tab=…` |
| `/status` | `/monitors` |
| `/proxmox?view=…` through the router | — |

- `/` goes to `/services`.
- Old links from notifications and bookmarks still land in the right place.
- Breadcrumbs on every page below the top level, for example `Services › Media › Sonarr › Docs`.

### Services page

- **Clicking a card opens the service's site.** A separate ↗ button on the card opens the app
  itself. Middle-click and ⌘/Ctrl-click open in a new tab, as you'd expect. (See
  [Open decisions](#open-decisions).)
- **Toolbar:**
  - a filter box, plus tag and group filters
  - a "Needs attention" toggle that shows only down or warn services
  - grid and compact list views, remembered per user
  - sorting: manual order, name, or status
- **Status summary** at the top, for example `14 up · 1 warn · 1 down`. Each part is clickable
  and filters the list.
- **Header widgets** (clock, search, markdown…) become an optional strip at the top of the page,
  with a "hide" switch. (See [Open decisions](#open-decisions).)
- **Groups:**
  - real dialogs instead of browser pop-ups for add, rename and delete
  - group icons, using the existing `icon` column
  - collapsible groups, using the existing `collapsed` column; collapsed state is remembered
    per user
  - groups reordered by drag-and-drop, replacing the up/down buttons
- **Service form:** "Show on dashboard" becomes "Hide from Services list". The column stays; only
  the label changes. A "Pin" checkbox is added.
- **Search fixes:**
  - a guest result opens the guest (its linked service if it has one, otherwise the Proxmox
    page filtered to it)
  - the results show which page each one belongs to
- **Small fixes:** the empty Status page mentions ping; `ProxmoxPage` uses router search params.

**Schema:** none. Pinned and collapsed state live in `users.preferences`.

**Done when:**
- [x] every page is reachable from the sidebar or breadcrumbs
- [x] no `prompt()`, `confirm()` or `alert()` calls are left on the Services page
- [x] old `/s/…` and `/monitors` links redirect
- [x] the smoke test covers the new routes
- [x] CHANGELOG and ARCHITECTURE §8 and §15 are updated

---

## Phase 2 — Services as full sites

**Goal:** a service page is the one place to look after that service.

**Shipped:** everything in this phase, with two notes. Guest **snapshots** on the
Infrastructure tab arrive with the snapshot API in Phase 4 (backups are there now). Links are
a JSONB `links` column, and monitor outages reach Activity because the scheduler records every
`alert_state` change in the audit log (with a new `audit_log.service_id`), so they outlive the
31-day result history.

### Tabs

`/services/:slug/<tab>`: **Overview · Docs · Vault · Monitors · Infrastructure · Activity ·
Settings**. The Vault and Settings tabs are only shown to editors and above. Phase 3 adds
**Metrics**.

| Tab | Contents |
|---|---|
| **Overview** | Status and uptime (24 h / 7 d / 30 d), key widgets, links, pinned credentials, quick actions, notes. |
| **Docs** | The existing markdown runbooks. |
| **Vault** | The existing vault, plus a "pin to Overview" option per item. |
| **Monitors** | This service's checks, each with its history bar and last result. |
| **Infrastructure** | The linked Proxmox guest (status, power, console), its backups and snapshots, host/IP/ports, dependencies. |
| **Activity** | One timeline for this service (see below). |
| **Settings** | The edit form, moved out of the modal; danger zone (delete) at the bottom. |

### New features on a site

- **Several links per service:** a list of `{label, url, icon}`, such as Web UI, Admin, API docs
  and Status page. The first link is the card's ↗ target.
- **Connection info:** host, IP, ports, plus optional copy-ready commands (for example
  `ssh root@10.0.0.20` or `docker compose -f … logs -f`). Shown with copy buttons.
- **Quick actions on Overview:**
  - open the app
  - start, stop or reboot the guest (editor)
  - check all monitors now
  - copy a pinned credential (editor, audited like a reveal)
- **Uptime:** 24 h, 7 d and 30 d percentages, worked out in SQL from `monitor_results` (no new
  storage). Detailed charts come from Grafana in Phase 3, so the hub only keeps its small
  history bars.
- **Maintenance mode:**
  - an editor switches it on with an optional end time and reason
  - while it's on, monitors keep running but don't alert, the card shows a "maintenance" badge,
    and the site shows a banner
  - it switches itself off at the end time, and the start and end appear in Activity
- **Dependencies:** "runs on" and "depends on" links between services (for example Sonarr →
  Prowlarr, Jellyfin → NAS). A service whose dependency is down shows "degraded, because the
  NAS is down" instead of a plain red dot. A simple map view comes later (Phase 5).
- **Activity timeline:** merges, newest first:
  - audit events for this service (edits, vault changes and reveals, power actions, consoles)
  - monitor outages and recoveries (from `alert_state` changes)
  - Proxmox tasks for the linked guest (backups, starts, stops)
  - doc edits
  - maintenance windows
- **Owner and lifecycle:** optional owner (a hub user), version string, "last updated" date and
  a free-text "how to update" note.
- **Service templates:** "Add service → from template" for common apps (the *arrs, Jellyfin,
  Plex, Pi-hole, Home Assistant…). A template fills in the icon, a widget of the right type, an
  HTTP monitor on the usual port and a runbook doc. Templates live next to the widget registry,
  so adding one is a few lines.

**Schema:** one migration (`0003_service_sites`).
- a JSONB `links` column on `services` (plus `host`, `ports`, `commands` for connection info)
- `services.maintenance_until`, `maintenance_reason`
- `services.owner_id`, `version`
- `service_dependencies (service_id, depends_on_id, kind)`
- `vault_items.pinned`

**API:**
- `GET /services/{id}/activity`
- `GET /services/{id}/uptime`
- `POST /services/{id}/maintenance`
- link and dependency CRUD
- the template list

**Done when:**
- [x] every tab works for viewers, editors and admins with the right visibility
- [x] maintenance mode silences alerts (covered by the smoke test)
- [x] the Activity tab shows events from at least audit, monitors and Proxmox tasks
- [x] CHANGELOG and ARCHITECTURE are updated

---

## Phase 3 — Grafana and Prometheus

**Goal:** Grafana does the graphing. The hub decides what's up or down, shows the right Grafana
panels in the right place, and gives Grafana its own data to graph.

**Shipped:** everything in this phase, including the optional Grafana alerts (item 9). Notes on
how it was built:
- There is one Grafana connection per hub. Its token is encrypted with purpose `integration`
  (the `integrations.secret_config_enc` column, which also holds the hub's scrape and webhook
  tokens), not `grafana`.
- Through the hub, users are sent to Grafana as `hub-<username>`. Without the prefix a hub user
  called `admin` would be signed in as Grafana's built-in server admin.
- Metric names follow Prometheus' base units so `promtool check metrics` passes:
  `hub_monitor_latency_seconds` and `hub_monitor_cert_expiry_seconds` instead of `_ms` and
  `_days_left`.
- The Metrics page's dashboards live in the Grafana connection's config, not a new table.
- CI starts a real Grafana and Prometheus (`scripts/grafana-test/`) and checks both modes.

### The approach

| Job | Who does it | Why |
|---|---|---|
| Up/down status, alerts, maintenance | **Hub monitors** (kept) | They drive cards, the status page and notifications, and they work without Grafana. |
| Graphs and history | **Grafana** | Better than anything we'd build. You already know it, and dashboards are shared and editable. |
| Small numbers on cards (for example "CPU 12%") | **PromQL widget** that queries Prometheus directly | Ten Grafana iframes on the Services page would be slow. One Prometheus query per card is cheap. |
| Hub data in Grafana | **The hub's `/metrics` endpoint**, scraped by Prometheus | Monitor latency, uptime and certificate days left can then be graphed and alerted on in Grafana too. |

### What gets built

1. **Grafana connection** (Settings → Integrations, admin):
   - Grafana URL and a service-account token (Viewer role), encrypted with
     `purpose="grafana"` and added to `ENCRYPTED_COLUMNS`
   - optionally a Prometheus URL; if left blank, it's found through Grafana's data source proxy
   - a **Test** button checks `/api/health` and that the token works
2. **Panel picker:** instead of pasting URLs, the hub lists your dashboards (`/api/search`) and
   their panels (`/api/dashboards/uid/<uid>`) through the token, server-side, and you pick from
   them.
3. **Grafana panel widget:** a widget type that embeds one panel (`/d-solo/<uid>?panelId=…`).
   - The time range is selectable (1 h / 6 h / 24 h / 7 d).
   - The theme follows the hub's light or dark mode.
   - Dashboard variables can be filled from the service, for example `var-instance={{ip}}:9100`
     or `var-job={{slug}}`.
4. **Metrics tab on a site:** link a whole Grafana dashboard to a service, with the same
   variable mapping. It's shown in kiosk mode with an "Open in Grafana" button. One "Node
   exporter" dashboard can serve every service, each one passing its own `instance`.
5. **Metrics page** (sidebar, once Grafana is connected): pick dashboards to show as tabs,
   such as Proxmox overview, Network and Power.
6. **PromQL widget:** label + query + format, for example `CPU` =
   `100 - avg(rate(node_cpu_seconds_total{mode="idle",instance="{{ip}}:9100"}[5m]))*100`.
   - It queries Prometheus' `/api/v1/query` through the widget engine, with the same 15 s cache.
   - It works on cards and in the header strip.
7. **PromQL monitor type:** "up when this query returns a value above *x*". This lets things you
   already watch in Prometheus (for example `up{job="sonarr"}` or a blackbox probe) drive a
   service's status dot and alerts, without a second check.
8. **Hub metrics endpoint:** `GET /api/metrics` in Prometheus text format, protected by a
   generated bearer scrape token that admins can view and rotate. Example series:
   - `hub_monitor_up{monitor,service,type}`
   - `hub_monitor_latency_ms`
   - `hub_monitor_cert_days_left`
   - `hub_service_maintenance`
   - `hub_notifications_failed_total`
9. **Grafana alerts in the hub** (optional, end of the phase): a webhook contact point in
   Grafana posts to `POST /api/hooks/grafana/<token>`.
   - Firing alerts show on the matching service (matched by a `service` label) and in its
     Activity.
   - They can be sent on through the hub's own notification channels.

### How embedding is signed in

Panels are iframes, so the browser has to be signed in to Grafana. There are two modes. The
hub supports both, and you choose per connection.

| | **A. Through the hub (recommended)** | **B. Direct, anonymous viewer** |
|---|---|---|
| How | The hub serves Grafana at `/grafana/` on its own address, after checking your hub session. It tells Grafana who you are with Grafana's **auth proxy** header. | The iframe loads Grafana's own address. Grafana lets anyone on the network view dashboards read-only. |
| Login | One login, with the hub's 2FA. Your Grafana user matches your hub user. | Nothing to log in to, but anyone who can reach Grafana can view it. |
| Grafana settings | `[auth.proxy] enabled = true`, `header_name = X-WEBAUTH-USER`, `whitelist = <hub LXC IP>`; `[server] root_url = <hub URL>/grafana/`, `serve_from_sub_path = true` | `[security] allow_embedding = true`; `[auth.anonymous] enabled = true`, `org_role = Viewer` |
| Works over plain HTTP | yes (same origin) | yes, but if you sign into Grafana yourself, its cookie won't follow into the iframe on another address unless it's HTTPS and `cookie_samesite = none` |
| Effort | more code (a streaming proxy for HTTP and Grafana Live's websocket in `api`, like the console relay) | almost none |

**Decided:** **A (through the hub) is the default and recommended mode.** It keeps one login
with 2FA and needs no anonymous access to Grafana. B stays as a simple fallback for people who
don't want to configure auth proxy.

Build order inside the phase:
1. B first, because it's almost free and gets panels on screen while A is being built.
2. A short spike against the current Grafana release to confirm auth proxy, `serve_from_sub_path`
   and the Grafana Live websocket all work through the hub's proxy.
3. A, then make it the default for new connections.

The `whitelist` setting is essential in mode A. Grafana must only trust the auth-proxy header
from the hub's IP, otherwise anyone who can reach Grafana could claim to be any user. The hub
sends a hub user's Grafana role as Viewer by default; mapping hub admins to Grafana Editor is a
per-connection option, off by default.

### Setting up your side (for when you build the Grafana LXC)

- **Prometheus** scraping:
  - `node_exporter` on each host or LXC
  - **prometheus-pve-exporter** for Proxmox (nodes, guests, storage)
  - `cadvisor` for Docker hosts
  - optionally `blackbox_exporter` for probes
  - the hub's `/api/metrics`
- **Grafana** with Prometheus as the data source, and a Viewer-role **service account** token
  for the hub.
- **Dashboards:** build them with an `instance` or `job` **variable** so one dashboard serves
  many services. Good starting points from grafana.com: *Node Exporter Full* (1860), *Proxmox
  via Prometheus* (10347), *cAdvisor* (14282).
- Put a `service="<hub slug>"` label on scrape jobs or alert rules if you want Grafana alerts
  matched to services.

**Schema:** `integrations` table (type, URL, config JSONB, `secret_config_enc`); per-service
`grafana` JSONB (dashboard UID, variable map); PromQL monitor needs no new columns (it uses
`config`).

**Done when:**
- [x] a panel embeds in both modes
- [x] the panel picker lists real dashboards
- [x] `/api/metrics` scrapes cleanly with `promtool check metrics`
- [x] a PromQL monitor drives a service's status
- [x] the README has a "Connecting Grafana" section like "Connecting Proxmox"

---

## Phase 4 — Finishing what's started

**Goal:** close the gaps in features that already exist.

**Shipped:** everything in this phase, with these notes. Scheduled backups go to a mounted
folder only (decision 5); there is no `backups` volume. "Sign out everywhere" keeps the
current browser signed in and is labelled "Sign out everywhere else"; the account page shows
your recent sign-ins from the audit log, so no new column was needed. Snapshots also appear
on a service's Infrastructure tab (deferred from Phase 2). Notification retries are kept in
memory, so a restart drops pending ones. The only migration is `0005_finishing`.

- **Vault page** (`/vault`, editor+):
  - every credential across services, with filter, type and service columns
  - "shared" items that belong to no service (Wi-Fi, router, ISP, domain registrar)
  - the same rules as now: no secrets in lists, reveals audited
- **Proxmox guest page** (`/proxmox/:conn/:node/:kind/:vmid`):
  - status, config summary, power and console
  - backups
  - **snapshots** (list, create, roll back, delete; editor, audited; needs `VM.Snapshot`)
  - a Grafana panel when one is linked
  - **"Create service from this guest"**, which fills in the name, IP and Proxmox link
- **Search actions** in ⌘K:
  - start, stop or reboot a guest
  - run a monitor
  - open a console
  - toggle maintenance
  - copy a credential
  - all role-checked, the same as the buttons
- **Scheduled hub backups:**
  - daily or weekly, keeping the last *N*, written to a mounted folder (decision 5)
  - download from the Backup settings page
  - failures send a `security` notification
- **Notification retries:** a failed send is retried three times with back-off; a per-channel
  delivery log (last 50) is shown in Settings.
- **Hub-wide maintenance window:** silence every alert, for example during a Proxmox host
  upgrade.
- **Settings layout:** a left-hand list of sections like macOS System Settings.
  - Sections: Appearance · Account · Users · Proxmox · Integrations · Notifications · Backup ·
    Audit log.
  - `SettingsPage.tsx` is split into one file per section.
- **Audit log:** filters (user, action, date), paging and CSV export.
- **Account:** a "sign out everywhere" button (bumps `session_version`), and the last sign-in time
  and IP shown.

**Schema:** `vault_items.service_id` is already nullable; scheduled backup settings go in
`app_settings`; `notification_deliveries` table.

**Done when:**
- [x] shared vault items can be added, listed, moved and revealed, with no secrets in lists
- [x] snapshots and the guest page work against the Proxmox API (checked against a stand-in;
      CI covers validation and roles)
- [x] ⌘K actions call the same role-checked endpoints as the buttons
- [x] scheduled backups are written, pruned, downloaded and deleted (covered by the smoke test
      with a mounted folder)
- [x] failed notifications are retried and logged; hub-wide maintenance holds alerts back
- [x] audit filters, paging and CSV; sign out everywhere else
- [x] CHANGELOG, README and ARCHITECTURE are updated

---

## Phase 5 — Add-ons

**Goal:** features that make the hub worth switching to.

**Order (Decided, 2026-12-11):** everything below. Batch 1 (switching: import, export,
bookmarks) shipped first; then, at Ian's request, everything else shipped together in one PR.

Notes on batch 1: the export uses Homepage's own format, so one format serves both
directions and an export re-imports cleanly. Import never overwrites; existing groups are
reused and existing services and bookmarks skipped.

- [x] **Import from Homepage:** paste or upload `services.yaml`, `widgets.yaml` and
  `bookmarks.yaml`. The hub shows a preview, then creates groups, services, widgets (matched to
  our widget types) and bookmarks. Unmatched widgets are listed rather than dropped. Probably
  the single biggest win for people switching.
- [x] **Export:** services and groups as YAML, without secrets.
- [x] **Bookmarks:** quick links that aren't services, grouped like Homepage's bookmarks, shown on
  the Services page and in search.
- [x] **Network inventory:** one table of every service's host, IP and ports.
  - Duplicate IPs and port clashes are flagged.
  - It can optionally be filled from Proxmox guest configs and the UniFi widget's clients.
- [x] **Certificates and domains:** every TLS and domain monitor on one page, sorted by days left.
- [x] **Status board for viewers:** a full-screen, read-only page with big up/down tiles, for family
  or a wall tablet. Only signed-in users can see it; there's still no public access.
- [x] **Dependency map:** the Phase 2 dependencies drawn as a graph, coloured by status.
- [x] **Wake-on-LAN:** a MAC address on a service or host and a "Wake" button (editor, audited).
- [x] **Docs upgrades:**
  - version history with a diff view, and restoring an old version
  - `[[Service/Doc]]` links between docs
  - file attachments (compose files, configs), stored in the database, size-limited
  - print styles
- [x] **Per-user layouts:** each user can hide services and reorder groups for themselves, on top of
  the shared layout. This is the old "per-user dashboards" roadmap item.
- [x] **Installable app (PWA):** a manifest and icons so phones can "Add to Home Screen" and the hub
  opens full-screen.
- [x] **Passkeys:** add a passkey (WebAuthn) as a faster second step. **TOTP stays required** on
  every account, so the 2FA rule doesn't change; a passkey is an extra option on top.
- [x] **Docker containers:** a widget and a site section listing containers and their state through
  Portainer's or a Docker host's API (TLS or a socket proxy on that host). The hub never mounts
  its own Docker socket.
- [x] **Webhooks and automations** (from the old roadmap): "when a monitor goes down, call this URL";
  "every night, back up this guest". Kept small and audited.

---

## Phase 6 — Final polish and cleanup

**Goal:** every screen fits, every small detail is considered, and the code is tidy enough that
the next feature is easy to add.

**Shipped:** everything in this phase, in one PR. Notes: the shortcut list also has `g n`
(Network) and `,` (Settings). The per-user glass/solid setting is **Panels** under Settings ›
Appearance › Just for you. The tab title counts down monitors from `/api/monitors`. Inline
styles remain only for computed values (meter widths, chart heights, drag transforms, accent
swatches). `SettingsPage.tsx` was already split in Phase 5; `routers/proxmox.py` is now a
package (connections, inventory, actions, backups, consoles). The Playwright checks run in the
stack job on a freshly seeded hub, and also fail on buttons without an accessible name and on
small tap targets.

### Device and platform awareness

- [x] **Shortcut hints per OS:** a `<Kbd>` component and a `useShortcut` hook detect the platform
  (`navigator.userAgentData.platform`, falling back to `navigator.platform`). They show `⌘K` on
  macOS and iPadOS and `Ctrl K` on Windows and Linux, everywhere. Today they're hard-coded to ⌘.
- [x] **Shortcut help:** `?` opens a sheet listing every shortcut, for example:
  - `⌘K`/`Ctrl K` search
  - `g s` Services, `g t` Status, `g p` Proxmox, `g v` Vault
  - `e` edit
  - `⌘S`/`Ctrl S` save a doc
  - `Esc` close
- [x] **Touch devices** (`@media (pointer: coarse)`):
  - nothing is hover-only; edit and drag handles are always visible while editing
  - tap targets are at least 44 px
  - drag-and-drop works with touch sensors
- [x] **Phones and tablets:**
  - phone (below 760 px), tablet (760–1100 px), laptop and wide layouts are each checked
  - the sidebar collapses to icons on tablets
  - safe-area insets are respected
  - nothing scrolls sideways
- [x] **System preferences:**
  - `prefers-color-scheme` (already used by "auto")
  - `prefers-reduced-motion` turns animations off
  - `prefers-reduced-transparency` (and a setting) swaps glass for solid surfaces
  - `prefers-contrast: more` strengthens borders and text
- [x] **Browser differences:**
  - Safari's `-webkit-backdrop-filter`
  - Firefox: glass still looks right where backdrop-filter is slow
  - scrollbar styling on Windows
  - Segoe UI fallback so Windows doesn't look off-brand

### Consistency

- [x] **One small component kit**, used everywhere:
  - `Dialog`, `ConfirmDialog` (replaces every `confirm()`)
  - `Toast` (replaces `alert()` and silent failures)
  - `Tabs`, `Menu`, `Tooltip`, `Kbd`
  - `Skeleton` (loading), `EmptyState`, `ErrorState`
- [x] **Design tokens:** a spacing scale, type scale, icon sizes and radii as CSS variables.
  Inline `style={{…}}` is replaced by classes.
- [x] **Every screen** has a loading skeleton, an empty state that says what to do next, and an error
  state with a retry.
- [x] **Titles and status:**
  - the page `<title>` names the page, e.g. `Sonarr · Homelab Hub`
  - the favicon shows a red badge and the title a count when monitors are down
- [x] **Live details:** "time ago" labels update on their own; numbers and dates follow the browser
  locale; long names truncate with a tooltip.
- [x] **Connection banner:** if the API stops answering, a thin banner says so and retries. An
  expired session goes to sign-in and returns you to where you were.
- [x] **Accessibility:**
  - visible focus rings and full keyboard navigation
  - labels on icon-only buttons
  - colour is never the only signal (status dots get shapes or text for colour-blind users)
  - contrast checked on every wallpaper
- [x] **A 404 page** instead of silently redirecting home.

### Code cleanup

- [x] Split large files: `SettingsPage.tsx` (one file per section), `routers/proxmox.py` (inventory,
  actions, consoles, backups).
- [x] Shared frontend hooks for data loading (`useApi`, `usePoll` with error state), so pages stop
  repeating the same `useState` + `useEffect`.
- [x] **Lint and format in CI:** ESLint + Prettier for the frontend, Ruff for the backend.
- [x] **Visual checks in CI:** Playwright opens the main pages at phone, tablet and desktop sizes in
  light and dark, and fails on console errors or sideways scrolling. Screenshots are kept as CI
  artifacts.
- [x] Docs pass: README screenshots, ARCHITECTURE brought fully up to date, CHANGELOG entries for
  every phase.

**Done when:**
- [x] no `prompt()`, `confirm()`, `alert()` or hard-coded `⌘` are left in the frontend
- [x] the Playwright checks pass on all sizes and both themes
- [x] lint is green in CI

---

## Open decisions

Decide these before or during the phase shown. Record the answer here, marked **Decided**.
Where a row only has a suggestion, check with the owner before building it.

| # | Question | Options | Suggested | Phase |
|---|---|---|---|---|
| 1 | What does clicking a service card do? | open the site / open the app / a setting | **Decided:** open the site, with ↗ for the app | 1 |
| 2 | Where do header widgets (clock, search…) live? | strip on Services / a separate Home page | **Decided:** strip on Services, hideable per user | 1 |
| 3 | How are Grafana panels signed in? | through the hub (auth proxy) / direct anonymous | **Decided:** through the hub is the default; direct anonymous is a fallback and is built first | 3 |
| 4 | Where does Proxmox data in Grafana come from? | prometheus-pve-exporter / Proxmox's built-in InfluxDB metric server | **Decided:** prometheus-pve-exporter, so everything stays in Prometheus | 3 |
| 5 | Where do scheduled hub backups go? | a Docker volume / a mounted path (NAS) / both | **Decided:** a mounted path only; the schedule can't be switched on until the folder is mounted and writable | 4 |
| 6 | How do recipes run commands in containers? | SSH to the node / SSH into each container / a hub agent on the host / the Proxmox console | **Decided:** SSH to the node with the hub's own key, locked by `command=` to a small helper (pct exec and fixed config changes only); VMs use the QEMU guest agent | Recipes |
| 7 | Which items from the gaps list get built? | everything / a pick | **Decided:** the six top picks; from monitoring only incident notes and notification controls (no game-server, DNS or UPS checks, no self-healing); everything under Proxmox, Services, Vault, Security and Phone; **no** LDAP / FreeIPA sign-in | 7 |
| 8 | How does a wall display sign in without breaking "every account uses TOTP"? | a viewer account / a token URL / pairing | **Decided:** pairing. The display shows a code; an admin approves it with their password and a fresh 2FA code. The display is not an account: it gets a revocable cookie that only reads names and states | 7 |
| 9 | Can an admin turn off 2FA for one account? | no (every account uses TOTP) / yes, per account | **Decided (2026-12-12):** yes, per account, for viewers and editors only. Admins always need 2FA. Audited and sent to security alerts | After 7 |

## After the roadmap: recipes

Shipped: recipes (command automations on guests), starter library, variables with vault
secrets, snapshot first with roll back, tag targets, scheduled recipes. Ideas for later:

- ~~Run a recipe automatically when a new guest with a given tag appears.~~ Shipped in Phase 7.
- Self-healing: a monitor going down runs a recipe (for example, restart a compose stack). Not
  wanted for now (decision 7).
- ~~A "New container" wizard that creates the CT from a template and runs recipes in one go.~~
  Shipped in Phase 7.
- ~~Deploy a compose stack from the hub and create its service page.~~ Shipped in Phase 7.

## Phase 7 — Filling the gaps

From the gaps review of 2026-12-11 (decision 7). Built as one pull request.

**Top picks**
- [x] Backup coverage: which guests have a recent backup, which never had one, failed vzdump tasks, with alerts
- [x] Disk and ZFS health, read only: SMART, wear, pool state and fill (warns above 80%)
- [x] Updates page: container image updates (registry digests), Proxmox host packages, a pointer to the update recipe
- [x] Recurring maintenance windows (for example Sunday 3–4 AM), whole hub or some services
- [x] Heartbeat monitors: a check-in URL for cron jobs and backups
- [x] Nginx Proxy Manager cross-check: proxy hosts, matching services, certificates

**Monitoring**
- [x] Incident notes: opened and closed by monitors, logged by hand, with cause and notes
- [x] Notification controls: personal channels, per-service subscriptions, quiet hours, daily summary

**Proxmox**
- [x] New container wizard (template, size, network, sign-in, setup recipes, service page)
- [x] Run a recipe when a new tagged guest appears
- [x] Edit a guest's notes and tags; config history with diffs
- [x] Node overview: versions, kernel, subscription and repository warnings

**Services**
- [x] Discover guests without a service page; port scan of one address
- [x] Deploy a compose stack to a guest and add its service page
- [x] Widgets: MeTube, FlareSolverr, Vaultwarden, Mailcow, Wallos, Actual Budget, AMP (MeshCentral has no stats API: use an HTTP monitor)
- [x] Hardware records with serials and warranty reminders

**Vault and security**
- [x] Password generator; Bitwarden / Vaultwarden import; check for reused, weak and old passwords
- [x] Signed-in devices, each can be signed out; sign-in throttling kept in the database; notification retries survive restarts

**Phone**
- [x] App notifications (Web Push) on phones and computers
- [x] Wall display mode, paired with password + 2FA (decision 8)

## Out of scope

These go against the project's rules in [AGENTS.md](../AGENTS.md), so we won't build them:

- Public access, tunnels, or third-party sign-in.
- Accounts or API tokens that skip TOTP. The only token is the read-only `/api/metrics` scrape
  token, which exposes status numbers and no secrets.
- Proxmox clustering, HA and advanced storage management.
- A built-in charting or metrics database. Grafana and Prometheus do that.
- Mounting the hub host's Docker socket.
