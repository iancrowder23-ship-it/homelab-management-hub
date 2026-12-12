"""End-to-end smoke test against a running stack (used by CI).

    pip install pyotp && python scripts/smoke_test.py [base_url]

Walks the first-visit flow (recovery key, admin, 2FA) and touches every major API:
services, preferences, app routes, docs, vault, monitors, widgets, search, Proxmox, CSRF guard,
service sites (links, dependencies, maintenance, uptime, activity, templates, viewer access), and
Grafana and Prometheus (/api/metrics, the alert webhook, and with SMOKE_GRAFANA set, the Grafana
connection, panel picker, embedding in both modes, PromQL widgets and monitors).

    SMOKE_GRAFANA=http://127.0.0.1:3000   Grafana from scripts/grafana-test (admin API, to make a token)
    SMOKE_METRICS_OUT=/tmp/hub.prom       write /api/metrics there, for `promtool check metrics`
    SMOKE_BACKUPS=1                       a folder is mounted at /backups (scripts/backup-test), so
                                          scheduled backups are written, listed, downloaded and pruned

Phase 4 (finishing): the Vault page and shared items, guest snapshots, hub-wide maintenance,
the notification delivery log, scheduled backups, audit log filters and CSV, and "sign out
everywhere else".
Phase 5 (add-ons): bookmarks, Homepage import and export, network inventory, certificates,
Wake-on-LAN, Docker containers, doc history/links/attachments, per-user layouts, automations
and passkeys (with a small software authenticator; needs cryptography and cbor2).
Recipes (SMOKE_RECIPES, with scripts/recipe-test): command access over the locked-down SSH key,
runs on containers and a VM, secrets masked, snapshots and rollback, tags, cancel, schedules.
Phase 7: signed-in devices, durable throttling, personal channels with quiet hours and digests,
incidents, recurring maintenance windows, heartbeat monitors, vault hygiene and import, hardware,
wall displays, container image updates, discovery; with the Proxmox mock (SMOKE_RECIPES) also
backup coverage, node overview, disks, updates, config history, notes and tags, and a new container.
"""

import base64
import gzip
import hashlib
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import pyotp

# Optional URL that accepts webhook POSTs (reachable from the api container). Without one,
# deliveries are expected to fail, which still proves they were attempted and recorded.
SINK = os.environ.get("SMOKE_WEBHOOK_SINK")
GRAFANA = os.environ.get("SMOKE_GRAFANA", "").rstrip("/")
METRICS_OUT = os.environ.get("SMOKE_METRICS_OUT")
BACKUPS = bool(os.environ.get("SMOKE_BACKUPS"))
CLOUDFLARE = bool(os.environ.get("SMOKE_CLOUDFLARE"))  # needs scripts/cloudflare-test/docker-compose.yml
RECIPES = bool(os.environ.get("SMOKE_RECIPES"))  # needs scripts/recipe-test/docker-compose.yml
PVE_URL = os.environ.get("SMOKE_PVE_URL", "http://pve-mock:8006")  # as the hub's API sees it
PVE_NODE = os.environ.get("SMOKE_PVE_NODE", "pve-node:22")  # the fake node's sshd, as the API sees it
PVE_NODE_CONTAINER = os.environ.get("SMOKE_PVE_NODE_CONTAINER", "hub-pve-node")
BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080").rstrip("/")
jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


def call(method: str, path: str, body=None, csrf: bool = True, expect: int = 200, via=None, headers=None, base=None, info=None):
    """``via`` is another signed-in opener (e.g. a viewer's); the admin's by default. ``info``,
    a dict, receives the response headers."""
    data = json.dumps(body).encode() if body is not None else (b"{}" if method != "GET" else None)
    req = urllib.request.Request((base or BASE) + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if csrf:
        req.add_header("X-Requested-With", "homelab-hub")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with (via or opener).open(req, timeout=30) as r:
            status, raw = r.status, r.read()
            if info is not None:
                info.update(r.headers.items())
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
        if info is not None:
            info.update(e.headers.items())
    if status != expect:
        raise AssertionError(f"{method} {path}: expected {expect}, got {status}: {raw[:500]!r}")
    return json.loads(raw) if raw and raw[:1] in (b"{", b"[") else raw


PASSWORD = "correct-horse-battery"
_last_step: dict[str, int] = {}


def fresh_code(secret: str) -> str:
    """A TOTP code from a newer time step than the last one used (the hub rejects replays)."""
    while True:
        now = time.time()
        for s in (int(now // 30), int(now // 30) + 1):  # the hub allows one step of clock drift
            if s > _last_step.get(secret, 0):
                _last_step[secret] = s
                return pyotp.TOTP(secret).at(s * 30)
        time.sleep(30 - now % 30 + 0.5)


def step(msg: str) -> None:
    print(f"  ✓ {msg}", flush=True)


def wait_for_health(timeout: int = 180) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(BASE + "/api/health", timeout=5) as r:
                if r.status == 200:
                    return
        except OSError:
            pass
        time.sleep(3)
    raise AssertionError("API never became healthy")


def main() -> None:
    print(f"Smoke test against {BASE}")
    wait_for_health()
    step("API healthy behind nginx")

    html = call("GET", "/", csrf=False)
    assert b'<div id="root">' in html, "SPA index not served"
    step("web serves the app")

    st = call("GET", "/api/auth/status")
    assert st["setup_required"] is True, st
    key = call("GET", "/api/auth/setup/recovery-key")["recovery_key"]
    assert len(key) == 44, key
    step("first visit: setup required, recovery key offered")

    call("POST", "/api/auth/setup", {"username": "admin"}, csrf=False, expect=403)
    step("CSRF guard rejects calls without the header")

    assert call("POST", "/api/auth/setup", {"username": "admin", "password": PASSWORD})["next"] == "enroll"
    call("GET", "/api/dashboard", expect=401)
    step("admin created; enrolment-only session cannot reach the dashboard")

    secret = call("POST", "/api/auth/totp/setup")["secret"]
    call("POST", "/api/auth/totp/enable", {"code": fresh_code(secret)})
    me = call("GET", "/api/auth/me")
    assert me["role"] == "admin" and me["totp_enabled"], me
    call("GET", "/api/auth/setup/recovery-key", expect=409)
    step("2FA enrolled, signed in; setup endpoints closed")

    dash = call("GET", "/api/dashboard")
    assert len(dash["groups"]) == 2 and len(dash["header_widgets"]) == 1, dash
    svc = call("POST", "/api/services", {"name": "Smoke Test", "url": "http://web", "group_id": dash["groups"][0]["id"]}, expect=201)
    assert svc["slug"] == "smoke-test", svc
    assert call("GET", "/api/services/smoke-test")["id"] == svc["id"]
    step("service created and fetched by slug")

    # Per-user preferences: pinned services, collapsed groups, view and sort (no schema change).
    gid = str(dash["groups"][0]["id"])
    prefs = call("PUT", "/api/me/preferences", {"pinned": [svc["id"], svc["id"]], "collapsed_groups": {gid: True},
                                                 "services_view": "list", "services_sort": "status"})
    assert prefs["pinned"] == [svc["id"]] and prefs["collapsed_groups"] == {gid: True}, prefs
    prefs = call("PUT", "/api/me/preferences", {"hide_header_widgets": True})
    assert prefs["services_view"] == "list" and prefs["hide_header_widgets"] is True, prefs  # merged, not replaced
    assert call("GET", "/api/auth/me")["preferences"]["pinned"] == [svc["id"]]
    call("PUT", "/api/me/preferences", {"services_view": "table"}, expect=422)
    call("PUT", "/api/me/preferences", {"not_a_pref": 1}, expect=422)
    # Phase 6: glass or solid surfaces, per user.
    assert call("PUT", "/api/me/preferences", {"surfaces": "solid"})["surfaces"] == "solid"
    call("PUT", "/api/me/preferences", {"surfaces": "frosted"}, expect=422)
    call("PUT", "/api/me/preferences", {"surfaces": "auto"})
    # Their own look: any key, None = the hub's default; bad values rejected.
    look = call("PUT", "/api/me/preferences", {"look": {"font": "atkinson", "text_size": "l", "palette": "nord", "accent": None}})["look"]
    assert look["font"] == "atkinson" and look["palette"] == "nord" and look["accent"] is None
    call("PUT", "/api/me/preferences", {"look": {"font": "comic-sans"}}, expect=422)
    call("PUT", "/api/me/preferences", {"look": {"accent": "red"}}, expect=422)
    call("PUT", "/api/me/preferences", {"look": None})
    step("preferences: pinned, collapsed groups, view and sort saved per user; bad values rejected")

    # New app routes, and the old ones that now redirect in the app, all serve the SPA.
    for path in ("/services", "/services/smoke-test", "/services/smoke-test/docs?doc=1", "/status", "/vault", "/documents",
                 "/proxmox?view=storage", "/s/smoke-test?tab=vault", "/monitors"):
        assert b'<div id="root">' in call("GET", path, csrf=False), path
    step("app routes /services, /status, /vault and old /s/… and /monitors links are served")

    call("POST", f"/api/services/{svc['id']}/docs", {"title": "Runbook", "content": "# Hello"}, expect=201)
    assert call("GET", f"/api/services/{svc['id']}/docs")[0]["content"] == "# Hello"
    step("docs")

    item = call("POST", f"/api/services/{svc['id']}/vault", {"type": "password", "name": "root", "username": "root", "secret": "s3cret!"}, expect=201)
    listing = call("GET", f"/api/services/{svc['id']}/vault")
    assert "s3cret!" not in json.dumps(listing), "secret leaked in list"
    assert call("POST", f"/api/vault/{item['id']}/reveal")["secret"] == "s3cret!"
    totp_item = call("POST", f"/api/services/{svc['id']}/vault", {"type": "totp", "name": "2fa", "secret": pyotp.random_base32()}, expect=201)
    code = call("GET", f"/api/vault/{totp_item['id']}/totp")["code"]
    assert len(code) == 6 and code.isdigit(), code
    step("vault: password hidden in list, reveal works, TOTP codes generated")

    mon = call("POST", "/api/monitors", {"name": "web", "type": "http", "target": "http://web/", "service_id": svc["id"]}, expect=201)
    res = call("POST", f"/api/monitors/{mon['id']}/run")
    assert res["status"] == "up", res
    tcp = call("POST", "/api/monitors", {"name": "db", "type": "tcp", "target": "db:5432"}, expect=201)
    assert call("POST", f"/api/monitors/{tcp['id']}/run")["status"] == "up"
    ping = call("POST", "/api/monitors", {"name": "loopback", "type": "ping", "target": "127.0.0.1"}, expect=201)
    res = call("POST", f"/api/monitors/{ping['id']}/run")
    assert res["status"] == "up", res
    step("HTTP, TCP and ping monitors report up")

    types = call("GET", "/api/widgets/types")
    assert len(types) >= 20, len(types)
    w = call("POST", "/api/widgets", {
        "type": "custom_api", "service_id": svc["id"],
        "config": {"url": "http://api:8000/api/health", "stats": [{"label": "OK", "path": "ok", "fmt": "text"}]},
    }, expect=201)
    data = call("GET", f"/api/widgets/{w['id']}/data")
    assert data["error"] is None and data["items"][0]["value"] is True, data
    oa = call("POST", "/api/widgets", {
        "type": "custom_api", "service_id": svc["id"],
        "config": {"url": "http://api:8000/api/openapi.json", "stats": [
            {"label": "Routes", "path": "paths", "fn": "count"},
            {"label": "Auth routes", "path": "paths.*.post.tags.0", "fn": "count_where:=auth"},
        ]},
    }, expect=201)
    routes, auth_routes = (i["value"] for i in call("GET", f"/api/widgets/{oa['id']}/data")["items"])
    assert routes > 30 and auth_routes >= 5, (routes, auth_routes)
    mw = call("POST", "/api/widgets", {"type": "monitors", "config": {}}, expect=201)
    assert call("GET", f"/api/widgets/{mw['id']}/data")["items"][0]["value"] >= 2
    step(f"{len(types)} widget types; custom API and monitor widgets return data")

    meta = call("GET", "/api/notifications/types")
    assert {"ntfy", "discord", "email", "webhook"} <= {t["key"] for t in meta["types"]}, meta
    hook = SINK or "http://web/"
    ch = call("POST", "/api/notifications/channels", {
        "name": "hook", "type": "webhook", "config": {"url": hook, "headers": {"X-Token": "hook-secret"}}, "events": ["security"],
    }, expect=201)
    assert ch["secrets_set"] == ["headers"] and "hook-secret" not in json.dumps(call("GET", "/api/notifications/channels"))
    assert call("POST", f"/api/notifications/channels/{ch['id']}/test")["ok"] is bool(SINK)
    alerts = call("POST", "/api/notifications/channels", {
        "name": "alerts", "type": "webhook", "config": {"url": hook}, "events": ["monitor.down"],
    }, expect=201)
    dead = call("POST", "/api/monitors", {"name": "dead", "type": "tcp", "target": "127.0.0.1:1", "timeout_seconds": 2,
                                          "interval_seconds": 3600}, expect=201)
    for _ in range(2):
        assert call("POST", f"/api/monitors/{dead['id']}/run")["status"] == "down"
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == dead["id"])["alert_state"] == "down"
    for _ in range(20):
        sent = next(c for c in call("GET", "/api/notifications/channels") if c["id"] == alerts["id"])
        if sent["last_sent_at"] or sent["last_error"]:
            break
        time.sleep(0.5)
    assert (sent["last_sent_at"] if SINK else sent["last_error"]), sent
    step("notification channels: secrets hidden, test send, monitor down alert after 2 failures")

    hits = call("GET", "/api/search?q=smoke")
    assert any(h["kind"] == "service" for h in hits), hits
    assert call("GET", "/api/proxmox/resources") == {"connections": []}
    call("PUT", "/api/settings/appearance", {"accent": "#ff375f"})
    assert call("GET", "/api/settings")["appearance"]["accent"] == "#ff375f"
    # Look defaults and admin custom CSS, validated.
    a = call("PUT", "/api/settings/appearance", {"font": "geist", "card_style": "spacious", "corners": "soft", "custom_css": ":root{--radius:4px}"})
    assert a["font"] == "geist" and a["card_style"] == "spacious" and a["custom_css"]
    call("PUT", "/api/settings/appearance", {"font": None}, expect=422)
    call("PUT", "/api/settings/appearance", {"palette": "neon"}, expect=422)
    call("PUT", "/api/settings/appearance", {"custom_css": "x" * 20001}, expect=422)
    call("PUT", "/api/settings/appearance", {"font": "inter", "card_style": "comfortable", "corners": "rounded", "custom_css": ""})
    assert any(a["action"] == "vault.reveal" for a in call("GET", "/api/audit")["entries"])
    step("search, Proxmox inventory, appearance settings, audit log")

    backup = call("POST", "/api/backup", {"password": PASSWORD, "code": fresh_code(secret)})
    assert backup[:2] == b"\x1f\x8b", backup[:20]
    b64 = base64.b64encode(backup).decode()
    call("POST", "/api/services", {"name": "After Backup"}, expect=201)
    new_key = call("POST", "/api/auth/recovery-key/rotate", {"password": PASSWORD, "code": fresh_code(secret)})["recovery_key"]
    assert new_key != key and len(new_key) == 44
    assert call("POST", f"/api/vault/{item['id']}/reveal")["secret"] == "s3cret!"
    step("backup downloaded; recovery key rotated, secrets still decrypt")

    info = call("POST", "/api/backup/inspect", {"backup": b64})
    assert info["needs_recovery_key"] and info["services"] == 1, info
    call("POST", "/api/backup/restore", {"password": PASSWORD, "code": "000000", "backup": b64}, expect=400)
    call("POST", "/api/backup/restore", {"password": PASSWORD, "code": "000000", "backup": b64, "recovery_key": new_key}, expect=400)
    r = call("POST", "/api/backup/restore", {"password": PASSWORD, "code": fresh_code(secret), "backup": b64, "recovery_key": key})
    assert r["signed_in"] and r["restored"]["services"] == 1, r
    assert [x["name"] for x in call("GET", "/api/services")] == ["Smoke Test"]
    assert call("POST", f"/api/vault/{item['id']}/reveal")["secret"] == "s3cret!"
    assert len(call("GET", f"/api/vault/{totp_item['id']}/totp")["code"]) == 6
    assert any(c["secrets_set"] == ["headers"] for c in call("GET", "/api/notifications/channels"))
    assert any(a["action"] == "backup.restore" for a in call("GET", "/api/audit")["entries"])
    step("restore from a backup made with the old recovery key re-encrypts its secrets")

    viewer = service_sites()
    grafana_and_prometheus(viewer)
    finishing(viewer, secret)
    add_ons(viewer)
    more_add_ons(viewer, secret)
    logos(viewer)
    backgrounds(viewer)
    tags_library(viewer)
    if CLOUDFLARE:
        cloudflare(viewer, secret)
    if RECIPES:
        recipes(viewer, secret)
    phase7(viewer, secret)
    totp_exemption()

    call("POST", "/api/auth/logout")
    call("GET", "/api/dashboard", expect=401)
    assert call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD})["next"] == "totp"
    step("logout, password step asks for TOTP")

    # Last, because it locks this address out of signing in for five minutes.
    stranger = new_opener()
    statuses = []
    for _ in range(11):
        try:
            call("POST", "/api/auth/login", {"username": "nobody-here", "password": "wrong-password"}, via=stranger, expect=429)
            statuses.append(429)
        except AssertionError as e:
            statuses.append(401 if "got 401" in str(e) else str(e))
    assert statuses[-1] == 429 and set(statuses) <= {401, 429}, statuses
    step("sign-in throttling (kept in the database)")

    print("Smoke test passed")


def activity_actions(service_id: int, via=None) -> list[str]:
    return [e["action"] for e in call("GET", f"/api/services/{service_id}/activity", via=via)["entries"]]


def service_sites() -> None:
    """Phase 2: services as full sites."""
    svc = call("GET", "/api/services/smoke-test")
    assert svc["links"] == [{"label": "Web UI", "url": "http://web", "icon": None}], svc["links"]
    call("POST", "/api/services", {"name": "Bad", "url": "javascript:alert(1)"}, expect=422)

    nas = call("POST", "/api/services", {"name": "Smoke NAS", "host": "nas.lan"}, expect=201)
    body = {
        "name": "Smoke Test", "group_id": svc["group_id"], "host": "smoke.lan", "ip": "127.0.0.1",
        "links": [{"label": "Web UI", "url": "http://web/"}, {"label": "API docs", "url": "http://web/api/docs"}],
        "ports": [{"port": 80, "protocol": "tcp", "label": "Web UI"}],
        "commands": [{"label": "Logs", "command": "docker compose logs -f web"}],
        "owner_id": call("GET", "/api/auth/me")["id"], "version": "1.2.3", "last_updated_on": "2026-12-01",
        "update_notes": "docker compose pull", "dependencies": [{"id": nas["id"], "kind": "runs_on"}],
    }
    svc = call("PUT", f"/api/services/{svc['id']}", body)
    assert svc["url"] == "http://web/" and len(svc["links"]) == 2, svc
    assert svc["ports"][0]["port"] == 80 and svc["commands"][0]["label"] == "Logs" and svc["version"] == "1.2.3", svc
    assert svc["last_updated_on"] == "2026-12-01" and svc["owner"]["name"] == "admin", svc
    assert svc["dependencies"] == [{"id": nas["id"], "kind": "runs_on", "name": "Smoke NAS", "slug": "smoke-nas"}], svc
    assert call("GET", "/api/services/smoke-nas")["dependents"][0]["id"] == svc["id"]
    call("PUT", f"/api/services/{svc['id']}", {**body, "dependencies": [{"id": svc["id"]}]}, expect=400)
    assert call("PUT", f"/api/services/{svc['id']}", body)["dependencies"][0]["id"] == nas["id"]  # unchanged rows survive a re-save
    step("service links, connection info, owner, version and dependencies saved")

    # A dependency that is down makes its dependants "degraded".
    nas_mon = call("POST", "/api/monitors", {"name": "nas", "type": "tcp", "target": "127.0.0.1:1", "timeout_seconds": 2,
                                             "interval_seconds": 3600, "service_id": nas["id"]}, expect=201)
    call("POST", f"/api/monitors/{nas_mon['id']}/run")
    dash = {s["slug"]: s for s in call("GET", "/api/dashboard")["services"]}
    assert dash["smoke-nas"]["status"] == "down" and dash["smoke-test"]["degraded_by"] == ["Smoke NAS"], dash["smoke-test"]
    step("a service whose dependency is down is reported as degraded by it")

    # Maintenance silences alerts: the alert state doesn't move while it's on.
    dead = call("POST", "/api/monitors", {"name": "maint-dead", "type": "tcp", "target": "127.0.0.1:1", "timeout_seconds": 2,
                                          "interval_seconds": 3600, "service_id": svc["id"], "config": {"alert_after": 1}}, expect=201)
    call("POST", f"/api/services/{svc['id']}/maintenance", {"enabled": True, "until": "2020-01-01T00:00:00Z"}, expect=400)
    on = call("POST", f"/api/services/{svc['id']}/maintenance", {"enabled": True, "reason": "smoke", "until": "2099-01-01T00:00:00Z"})
    assert on["maintenance"]["reason"] == "smoke" and on["maintenance"]["until"].startswith("2099"), on["maintenance"]
    assert next(s for s in call("GET", "/api/dashboard")["services"] if s["id"] == svc["id"])["maintenance"]["reason"] == "smoke"
    for _ in range(2):
        assert call("POST", f"/api/monitors/{dead['id']}/run")["status"] == "down"
    assert next(m for m in call("GET", f"/api/monitors?service_id={svc['id']}") if m["id"] == dead["id"])["alert_state"] is None
    off = call("POST", f"/api/services/{svc['id']}/maintenance", {"enabled": False})
    assert off["maintenance"] is None
    call("POST", f"/api/monitors/{dead['id']}/run")
    assert next(m for m in call("GET", f"/api/monitors?service_id={svc['id']}") if m["id"] == dead["id"])["alert_state"] == "down"
    actions = activity_actions(svc["id"])
    assert {"service.maintenance_start", "service.maintenance_end", "monitor.down"} <= set(actions), actions
    assert actions.index("monitor.down") < actions.index("service.maintenance_end"), actions  # newest first
    step("maintenance mode silences alerts; it alerts once maintenance ends; start, end and outage are in Activity")

    checked = call("POST", f"/api/services/{svc['id']}/check")
    assert {c["id"] for c in checked} >= {dead["id"]}, checked
    up = call("GET", f"/api/services/{svc['id']}/uptime")
    web = next(m for m in up["monitors"] if m["name"] == "web")
    assert web["24h"] == 100 and web["30d"] == 100, up
    assert 0 < up["service"]["24h"] < 100, up
    step("check all monitors now; uptime over 24 h / 7 d / 30 d")

    items = call("GET", f"/api/services/{svc['id']}/vault")
    pinned = call("PATCH", f"/api/vault/{items[0]['id']}/pin", {"pinned": True})
    assert pinned["pinned"] is True
    assert [i["id"] for i in call("GET", f"/api/services/{svc['id']}/vault?pinned=true")] == [items[0]["id"]]
    call("POST", f"/api/vault/{items[0]['id']}/reveal?copy=true")
    call("POST", f"/api/services/{svc['id']}/docs", {"title": "Upgrade notes", "content": "x"}, expect=201)
    actions = activity_actions(svc["id"])
    assert {"vault.pin", "vault.copy", "doc.create", "service.update"} <= set(actions), actions
    step("vault items pin to Overview; copying is audited; vault and doc changes are in Activity")

    templates = call("GET", "/api/service-templates")
    assert {"sonarr", "jellyfin", "pihole", "homeassistant"} <= {t["key"] for t in templates}, templates
    son = call("POST", "/api/services/from-template", {"template": "sonarr", "host": "127.0.0.1"}, expect=201)
    assert son["url"] == "http://127.0.0.1:8989" and son["icon"] == "sonarr", son
    assert [w["type"] for w in son["widgets"]] == ["sonarr"] and son["monitors"][0]["name"] == "Sonarr web", son
    assert call("GET", f"/api/services/{son['id']}/docs")[0]["title"] == "Runbook"
    call("POST", "/api/services/from-template", {"template": "nope"}, expect=404)
    step(f"{len(templates)} service templates; a template adds the icon, widget, monitor and runbook")

    for tab in ("monitors", "infrastructure", "activity", "settings"):
        assert b'<div id="root">' in call("GET", f"/services/smoke-test/{tab}", csrf=False), tab

    # A viewer sees every tab's data except the vault, and can't change anything.
    call("POST", "/api/users", {"username": "viewer", "password": PASSWORD, "role": "viewer"}, expect=201)
    viewer = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    assert call("POST", "/api/auth/login", {"username": "viewer", "password": PASSWORD}, via=viewer)["next"] == "enroll"
    vsecret = call("POST", "/api/auth/totp/setup", via=viewer)["secret"]
    call("POST", "/api/auth/totp/enable", {"code": fresh_code(vsecret)}, via=viewer)
    assert call("GET", "/api/services/smoke-test", via=viewer)["links"]
    call("GET", f"/api/services/{svc['id']}/uptime", via=viewer)
    call("GET", f"/api/services/{svc['id']}/docs", via=viewer)
    vactions = activity_actions(svc["id"], via=viewer)
    assert vactions and not any(a.startswith("vault.") for a in vactions), vactions
    call("GET", f"/api/services/{svc['id']}/vault", via=viewer, expect=403)
    call("POST", f"/api/services/{svc['id']}/maintenance", {"enabled": True}, via=viewer, expect=403)
    call("POST", f"/api/services/{svc['id']}/check", via=viewer, expect=403)
    call("POST", "/api/services/from-template", {"template": "sonarr"}, via=viewer, expect=403)
    call("PUT", f"/api/services/{svc['id']}", body, via=viewer, expect=403)
    step("viewer: overview, docs, monitors, activity readable; vault hidden; no changes allowed")
    return viewer


def grafana_token() -> str:
    """A Viewer service-account token from the test Grafana, made with its admin account."""
    auth = {"Authorization": "Basic " + base64.b64encode(b"admin:smoke-admin").decode()}
    plain = urllib.request.build_opener()
    for _ in range(60):
        try:
            call("GET", "/api/health", base=GRAFANA, via=plain, csrf=False)
            break
        except (OSError, AssertionError):
            time.sleep(2)
    sa = call("POST", "/api/serviceaccounts", {"name": f"hub-{int(time.time())}", "role": "Viewer"}, base=GRAFANA, via=plain,
              csrf=False, headers=auth, expect=201)
    return call("POST", f"/api/serviceaccounts/{sa['id']}/tokens", {"name": "hub"}, base=GRAFANA, via=plain, csrf=False,
                headers=auth)["key"]


def grafana_and_prometheus(viewer) -> None:
    """Phase 3: Grafana and Prometheus."""
    svc = call("GET", "/api/services/smoke-test")

    # The hub's own metrics, behind the scrape token.
    call("GET", "/api/metrics", expect=401)
    call("GET", "/api/metrics", headers={"Authorization": "Bearer wrong"}, expect=401)
    call("POST", "/api/integrations/hub-tokens", via=viewer, expect=403)
    tokens = call("POST", "/api/integrations/hub-tokens")
    assert call("POST", "/api/integrations/hub-tokens") == tokens  # stable until rotated
    text = call("GET", "/api/metrics", headers={"Authorization": f"Bearer {tokens['scrape_token']}"}).decode()
    assert 'hub_monitor_up{monitor="web",service="smoke-test",type="http"} 1' in text, text[:2000]
    assert 'hub_service_maintenance{service="smoke-test"} 0' in text and "hub_notifications_failed_total{" in text, text[:2000]
    if METRICS_OUT:
        with open(METRICS_OUT, "w") as f:
            f.write(text)
    rotated = call("POST", "/api/integrations/hub-tokens/rotate", {"token": "scrape_token"})
    assert rotated["scrape_token"] != tokens["scrape_token"] and rotated["webhook_token"] == tokens["webhook_token"]
    call("GET", "/api/metrics", headers={"Authorization": f"Bearer {tokens['scrape_token']}"}, expect=401)
    assert any(a["action"] == "integration.tokens_shown" for a in call("GET", "/api/audit")["entries"])
    step("/api/metrics: scrape token required, monitor and maintenance series, token rotation")

    # Grafana's webhook contact point: alerts with a service label land on that service.
    hook = f"/api/hooks/grafana/{tokens['webhook_token']}"
    alert = {"status": "firing", "fingerprint": "smoke1", "labels": {"alertname": "HighCPU", "service": "smoke-test"},
             "annotations": {"summary": "CPU above 90%"}, "startsAt": "2026-12-10T00:00:00Z", "generatorURL": "http://grafana/alerting"}
    call("POST", "/api/hooks/grafana/wrong", {"alerts": [alert]}, csrf=False, expect=404)
    res = call("POST", hook, {"status": "firing", "alerts": [alert]}, csrf=False)
    assert res == {"firing": 1, "resolved": 0, "unmatched": 0}, res
    full = call("GET", "/api/services/smoke-test", via=viewer)
    assert [a["name"] for a in full["grafana_alerts"]] == ["HighCPU"] and full["grafana_alerts"][0]["summary"] == "CPU above 90%", full
    call("POST", hook, {"alerts": [{**alert, "status": "resolved"}]}, csrf=False)
    assert call("GET", "/api/services/smoke-test")["grafana_alerts"] == []
    actions = activity_actions(svc["id"], via=viewer)
    assert actions.index("grafana.resolved") < actions.index("grafana.firing"), actions
    step("Grafana webhook: a firing alert shows on its service, resolves, and both are in Activity")

    # Not connected yet: no Metrics link, PromQL says why.
    assert call("GET", "/api/integrations/grafana/embed", via=viewer) == {"connected": False}
    assert call("GET", "/api/integrations/grafana") == {"configured": False}
    call("GET", "/grafana/api/health", csrf=False, expect=404)
    pm = call("POST", "/api/monitors", {"name": "prom up", "type": "promql", "target": 'up{job="prometheus"}', "service_id": svc["id"],
                                        "interval_seconds": 3600}, expect=201)
    res = call("POST", f"/api/monitors/{pm['id']}/run")
    assert res["status"] == "down" and "not connected" in res["message"], res
    call("PUT", "/api/integrations/grafana", {"url": "http://grafana:3000"}, via=viewer, expect=403)
    call("PUT", "/api/integrations/grafana", {"url": "javascript:alert(1)"}, expect=422)
    assert b'<div id="root">' in call("GET", "/metrics", csrf=False)
    step("Grafana not connected: embed info says so, /grafana/ is closed, a PromQL monitor reports why")

    if not GRAFANA:
        call("DELETE", f"/api/monitors/{pm['id']}", expect=204)
        print("  - SMOKE_GRAFANA not set: skipping the live Grafana and Prometheus checks")
        return

    token = grafana_token()
    g = call("PUT", "/api/integrations/grafana", {"url": "http://grafana:3000", "mode": "proxy", "token": token, "admin_as_editor": True})
    assert g["configured"] and g["token_set"] and token not in json.dumps(g), g
    test = call("POST", "/api/integrations/grafana/test")
    assert test["ok"], test
    embed = call("GET", "/api/integrations/grafana/embed", via=viewer)
    assert embed == {"connected": True, "mode": "proxy", "base": "/grafana", "metrics_dashboards": []}, embed
    step("Grafana connected through the hub; test checks health, token and Prometheus")

    dashboards = call("GET", "/api/integrations/grafana/dashboards")
    assert any(d["uid"] == "hub-smoke" for d in dashboards), dashboards
    detail = call("GET", "/api/integrations/grafana/dashboards/hub-smoke")
    assert [p["id"] for p in detail["panels"]] == [1, 3] and detail["variables"] == ["instance"], detail
    call("GET", "/api/integrations/grafana/dashboards", via=viewer, expect=403)
    step("panel picker lists real dashboards and their panels (collapsed rows included)")

    # Mode A: the hub signs users in to Grafana with the auth-proxy header.
    me = call("GET", "/grafana/api/user", csrf=False)
    assert me["login"] == "hub-admin" and me["name"] == "admin" and me["authLabels"] == ["Auth Proxy"], me
    assert call("GET", "/grafana/api/user/orgs", csrf=False)[0]["role"] == "Editor"
    spoof = call("GET", "/grafana/api/user", csrf=False, via=viewer, headers={"X-WEBAUTH-USER": "admin", "X-WEBAUTH-ROLE": "Admin"})
    assert spoof["login"] == "hub-viewer", spoof
    assert call("GET", "/grafana/api/user/orgs", csrf=False, via=viewer)[0]["role"] == "Viewer"
    call("GET", "/grafana/api/user", csrf=False, via=urllib.request.build_opener(), expect=401)
    hdrs: dict = {}
    page = call("GET", "/grafana/d-solo/hub-smoke/?orgId=1&panelId=1", csrf=False, via=viewer, info=hdrs)
    assert b"<html" in page.lower() and hdrs.get("X-Frame-Options") == "SAMEORIGIN", hdrs
    step("through the hub: users signed in as themselves (admin → Editor), spoofed headers ignored, panel embeds same-origin")

    dash = call("PUT", "/api/integrations/grafana/metrics-dashboards",
                {"dashboards": [{"uid": "hub-smoke", "title": "Smoke", "vars": {"instance": "localhost:9090"}}]})
    assert dash["metrics_dashboards"][0]["title"] == "Smoke"
    assert call("GET", "/api/integrations/grafana/embed", via=viewer)["metrics_dashboards"][0]["uid"] == "hub-smoke"
    s2 = call("PUT", f"/api/services/{svc['id']}/grafana", {"dashboard_uid": "hub-smoke", "dashboard_title": "Hub smoke test",
                                                          "vars": {"instance": "{{host}}:9090"}})
    assert s2["grafana"]["vars"] == {"instance": "{{host}}:9090"}, s2
    call("PUT", f"/api/services/{svc['id']}/grafana", {"dashboard_uid": "hub-smoke"}, via=viewer, expect=403)
    call("PUT", f"/api/services/{svc['id']}/grafana", {"dashboard_uid": "../etc"}, expect=422)
    assert b'<div id="root">' in call("GET", "/services/smoke-test/metrics", csrf=False)
    step("Metrics page dashboards and a service's Metrics-tab dashboard saved (editors only)")

    # PromQL widget, through Grafana's data source proxy. The service's host is "smoke.lan", so a
    # query templated on {{slug}} is used; {{ip}} on a header widget has no service to fill it.
    w = call("POST", "/api/widgets", {"type": "promql", "service_id": svc["id"], "config": {
        "label": "Up", "query": 'up{job="prometheus"}', "fmt": "number",
        "more": [{"label": "Targets", "query": 'count(up{job=~"prometheus|{{slug}}"})', "fmt": "number"}]}}, expect=201)
    items = call("GET", f"/api/widgets/{w['id']}/data")
    assert items["error"] is None and [(i["label"], i["value"]) for i in items["items"]] == [("Up", 1), ("Targets", 1)], items
    hw = call("POST", "/api/widgets", {"type": "promql", "config": {"label": "x", "query": 'up{instance="{{ip}}"}'}}, expect=201)
    assert "no value" in (call("GET", f"/api/widgets/{hw['id']}/data")["error"] or ""), "header widget should explain {{ip}}"
    step("PromQL widget: values from Prometheus through Grafana; service values fill the query")

    # PromQL monitor drives a service's status (a service whose only check is the query).
    prom = call("POST", "/api/services", {"name": "Prometheus"}, expect=201)
    body = {"name": "prom up", "type": "promql", "target": 'up{job="{{slug}}"}', "service_id": prom["id"], "interval_seconds": 3600}
    pm2 = call("POST", "/api/monitors", body, expect=201)
    res = call("POST", f"/api/monitors/{pm2['id']}/run")
    assert res["status"] == "up", res
    status_of = lambda: next(s for s in call("GET", "/api/dashboard")["services"] if s["id"] == prom["id"])["status"]  # noqa: E731
    assert status_of() == "up"
    call("PUT", f"/api/monitors/{pm2['id']}", {**body, "config": {"above": 5}})
    res = call("POST", f"/api/monitors/{pm2['id']}/run")
    assert res["status"] == "down" and "above 5" in res["message"], res
    assert status_of() == "down"
    call("PUT", f"/api/monitors/{pm2['id']}", {**body, "target": 'up{job="nothing-here"}'})
    res = call("POST", f"/api/monitors/{pm2['id']}/run")
    assert res["status"] == "down" and "no data" in res["message"], res
    assert call("POST", f"/api/monitors/{pm['id']}/run")["status"] == "up"
    call("DELETE", f"/api/monitors/{pm['id']}", expect=204)
    step("PromQL monitor: up when the query is above the threshold, down with no data or below it; drives the status dot")

    # A Prometheus URL skips Grafana's data source proxy.
    call("PUT", "/api/integrations/grafana", {"url": "http://grafana:3000", "mode": "proxy", "prometheus_url": "http://prometheus:9090",
                                             "admin_as_editor": True})
    assert call("POST", "/api/integrations/grafana/test")["checks"]["prometheus"]["ok"]
    assert call("GET", f"/api/widgets/{w['id']}/data")["error"] is None
    step("PromQL straight to Prometheus when a Prometheus URL is set")

    # Mode B: direct, anonymous viewer. The hub stops serving /grafana/.
    direct = "http://127.0.0.1:3000/grafana"
    call("PUT", "/api/integrations/grafana", {"url": "http://grafana:3000", "mode": "direct", "browser_url": direct})
    embed = call("GET", "/api/integrations/grafana/embed", via=viewer)
    assert embed["mode"] == "direct" and embed["base"] == direct, embed
    call("GET", "/grafana/api/user", csrf=False, expect=404)
    page = call("GET", "/d-solo/hub-smoke/?orgId=1&panelId=1", base=direct, via=urllib.request.build_opener(), csrf=False)
    assert b"<html" in page.lower()
    call("PUT", "/api/integrations/grafana", {"url": "http://grafana:3000", "mode": "proxy"})
    assert call("GET", "/grafana/api/user", csrf=False)["login"] == "hub-admin"
    step("direct mode: embeds load from Grafana's own address; /grafana/ closes; back to through-the-hub")


def finishing(viewer, secret: str) -> None:
    """Phase 4: finishing what's started."""
    svc = call("GET", "/api/services/smoke-test")

    # Vault page: every item, including shared ones that belong to no service.
    wifi = call("POST", "/api/vault", {"type": "password", "name": "Home Wi-Fi", "username": "lab", "secret": "wifi-pass"}, expect=201)
    assert wifi["service_id"] is None, wifi
    rows = call("GET", "/api/vault")
    assert "wifi-pass" not in json.dumps(rows) and "s3cret!" not in json.dumps(rows), "secret leaked in the vault list"
    shared = [r for r in rows if r["service"] is None]
    assert [r["name"] for r in shared] == ["Home Wi-Fi"], shared
    assert any(r["service"] and r["service"]["slug"] == "smoke-test" for r in rows), rows
    assert [r["id"] for r in call("GET", "/api/vault?service=shared")] == [wifi["id"]]
    assert [r["id"] for r in call("GET", "/api/vault?q=wi-fi")] == [wifi["id"]]
    assert call("POST", f"/api/vault/{wifi['id']}/reveal")["secret"] == "wifi-pass"
    call("PATCH", f"/api/vault/{wifi['id']}/pin", {"pinned": True}, expect=400)
    moved = call("PATCH", f"/api/vault/{wifi['id']}/service", {"service_id": svc["id"]})
    assert moved["service_id"] == svc["id"]
    assert call("PATCH", f"/api/vault/{wifi['id']}/service", {"service_id": None})["service_id"] is None
    hit = next(h for h in call("GET", "/api/search?q=Wi-Fi") if h["kind"] == "vault")
    assert hit["slug"] is None and hit["subtitle"].startswith("Shared") and hit["vault_type"] == "password", hit
    call("GET", "/api/vault", via=viewer, expect=403)
    call("POST", "/api/vault", {"type": "note", "name": "x", "secret": "y"}, via=viewer, expect=403)
    assert any(a["target"] == "shared/Home Wi-Fi" for a in call("GET", "/api/audit?action=vault.reveal")["entries"])
    step("vault page: shared items, filters, move between services; no secrets listed; viewers kept out")

    # Guest page and snapshots. No Proxmox in CI: check routing, validation and roles.
    snaps = "/api/proxmox/999/pve/lxc/100/snapshots"
    call("GET", snaps, expect=404)
    call("POST", snaps, {"name": "1bad name"}, expect=422)
    call("POST", snaps, {"name": "before-upgrade"}, via=viewer, expect=403)
    call("POST", f"{snaps}/before-upgrade/rollback", via=viewer, expect=403)
    call("DELETE", f"{snaps}/bad..name", expect=400)
    call("GET", "/api/proxmox/999/pve/qemu/100/addresses", expect=404)
    for path in ("/proxmox/1/pve/lxc/100", "/settings/audit", "/settings/backup"):
        assert b'<div id="root">' in call("GET", path, csrf=False), path
    step("guest page route; snapshot and address endpoints validate names and roles")

    # Hub-wide maintenance silences every monitor, like a service's own maintenance.
    dead = call("POST", "/api/monitors", {"name": "hub-maint-dead", "type": "tcp", "target": "127.0.0.1:1", "timeout_seconds": 2,
                                          "interval_seconds": 3600, "config": {"alert_after": 1}}, expect=201)
    call("POST", "/api/maintenance", {"enabled": True}, via=viewer, expect=403)
    call("POST", "/api/maintenance", {"enabled": True, "until": "2020-01-01T00:00:00Z"}, expect=400)
    on = call("POST", "/api/maintenance", {"enabled": True, "reason": "host upgrade", "until": "2099-01-01T00:00:00Z"})["maintenance"]
    assert on["reason"] == "host upgrade" and on["by"] == "admin", on
    assert call("GET", "/api/maintenance", via=viewer)["maintenance"]["reason"] == "host upgrade"
    assert call("POST", f"/api/monitors/{dead['id']}/run")["status"] == "down"
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == dead["id"])["alert_state"] is None
    assert call("POST", "/api/maintenance", {"enabled": False})["maintenance"] is None
    call("POST", f"/api/monitors/{dead['id']}/run")
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == dead["id"])["alert_state"] == "down"
    actions = [a["action"] for a in call("GET", "/api/audit?action=hub.")["entries"]]
    assert actions[:2] == ["hub.maintenance_end", "hub.maintenance_start"], actions
    step("hub-wide maintenance: viewers see it, only admins change it; alerts held until it ends")

    # Notification delivery log: every send is recorded per channel, with retries.
    chans = {c["name"]: c for c in call("GET", "/api/notifications/channels")}
    log = []
    for _ in range(20):
        log = call("GET", f"/api/notifications/channels/{chans['alerts']['id']}/deliveries")["deliveries"]
        if any(d["title"].startswith("hub-maint-dead") for d in log):
            break
        time.sleep(0.5)
    d = next(d for d in log if d["title"].startswith("hub-maint-dead"))
    assert d["event"] == "monitor.down" and d["attempts"] == 1, d
    assert (d["ok"] and not d["pending"]) if SINK else (not d["ok"] and d["pending"] and d["error"]), d
    call("POST", f"/api/notifications/channels/{chans['hook']['id']}/test")
    tested = call("GET", f"/api/notifications/channels/{chans['hook']['id']}/deliveries")["deliveries"]
    assert tested and tested[0]["event"] == "test" and not tested[0]["pending"], tested  # tests aren't retried
    call("GET", f"/api/notifications/channels/{chans['alerts']['id']}/deliveries", via=viewer, expect=403)
    step("delivery log: monitor alert recorded" + ("" if SINK else " and queued for retry") + "; test sends are not retried")

    # Scheduled backups go to a mounted folder only.
    info = call("GET", "/api/backup/schedule")
    assert info["schedule"]["enabled"] is False and info["schedule"]["directory"] == "/backups", info
    call("GET", "/api/backup/schedule", via=viewer, expect=403)
    call("PUT", "/api/backup/schedule", {"enabled": True, "timezone": "Mars/Olympus"}, expect=400)
    call("PUT", "/api/backup/schedule", {"enabled": True, "directory": "/tmp"}, expect=400)  # not a mount
    if not BACKUPS:
        assert "doesn't exist" in info["folder_error"], info
        call("PUT", "/api/backup/schedule", {"enabled": True}, expect=400)
        call("POST", "/api/backup/run", expect=400)
        assert call("GET", "/api/audit?action=backup.scheduled_failed")["entries"], "failure not audited"
        step("scheduled backups refuse to switch on until a folder is mounted; a failed run is audited")
    else:
        assert info["folder_error"] is None, info
        s = call("PUT", "/api/backup/schedule", {"enabled": True, "frequency": "weekly", "hour": 3, "weekday": 6,
                                                 "timezone": "America/Boise", "keep": 1})
        assert s["schedule"]["enabled"] and s["next_run"], s
        first = call("POST", "/api/backup/run")
        assert first["last_ok"] and first["last_file"].startswith("homelab-hub-auto-"), first
        time.sleep(1.1)
        second = call("POST", "/api/backup/run")
        files = call("GET", "/api/backup/schedule")["files"]
        assert [f["name"] for f in files] == [second["last_file"]], files  # keep 1: the older one was pruned
        name = second["last_file"]
        call("POST", f"/api/backup/files/{name}", {"password": PASSWORD, "code": "000000"}, expect=400)
        data = call("POST", f"/api/backup/files/{name}", {"password": PASSWORD, "code": fresh_code(secret)})
        assert data[:2] == b"\x1f\x8b", data[:20]
        call("POST", "/api/backup/files/secrets.json.gz", {"password": PASSWORD, "code": "000000"}, expect=404)
        call("DELETE", f"/api/backup/files/{name}", expect=204)
        assert call("GET", "/api/backup/schedule")["files"] == []
        call("PUT", "/api/backup/schedule", {"enabled": False})
        step("scheduled backups: written to the mounted folder, pruned to keep-N, downloaded with 2FA, deleted")

    # Audit log: filters, paging and CSV.
    page = call("GET", "/api/audit?limit=2")
    assert len(page["entries"]) == 2 and page["next_before"] == page["entries"][-1]["id"], page
    older = call("GET", f"/api/audit?limit=2&before={page['next_before']}")["entries"]
    assert older and older[0]["id"] < page["next_before"], older
    assert all(a["action"].startswith("vault.") for a in call("GET", "/api/audit?action=vault.")["entries"])
    assert all(a["user"] == "viewer" for a in call("GET", "/api/audit?user=viewer")["entries"])
    assert call("GET", "/api/audit?since=2099-01-01T00:00:00Z")["entries"] == []
    facets = call("GET", "/api/audit/facets")
    assert "admin" in facets["users"] and "vault.reveal" in facets["actions"], facets
    csv_text = call("GET", "/api/audit.csv?action=vault.").decode()
    assert csv_text.startswith("id,time,user,action,target,ip,detail") and "vault.reveal" in csv_text, csv_text[:300]
    call("GET", "/api/audit", via=viewer, expect=403)
    call("GET", "/api/audit.csv", via=viewer, expect=403)
    step("audit log: user, action and date filters, paging, CSV export (admin only)")

    # Account: recent sign-ins, and signing out every other session.
    assert call("GET", "/api/auth/sign-ins")[0]["at"], "no sign-ins"
    other = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD}, via=other)
    call("POST", "/api/auth/login/totp", {"code": fresh_code(secret)}, via=other)
    call("GET", "/api/auth/me", via=other)
    call("POST", "/api/auth/sessions/revoke")
    call("GET", "/api/auth/me", via=other, expect=401)
    assert call("GET", "/api/auth/me")["username"] == "admin"  # this session stays signed in
    step("account: recent sign-ins listed; sign out everywhere else ends other sessions only")


HOMEPAGE_SERVICES = """
- HP Media:
    - Sonarr HP:
        icon: sonarr.png
        href: http://sonarr.lan:8989
        description: TV
        siteMonitor: http://sonarr.lan:8989/ping
        widget:
          type: sonarr
          url: http://sonarr.lan:8989
          key: abc123
    - Jellyfin:
        href: http://jellyfin.lan:8096
        ping: jellyfin.lan
        widget:
          type: jellyfin
          url: http://jellyfin.lan:8096
          key: "{{HOMEPAGE_VAR_JELLYFIN_KEY}}"
    - Weird:
        href: http://weird.lan
        widget:
          type: someunknownwidget
          url: http://weird.lan
    - Downloads:
        - qBittorrent:
            href: http://qb.lan
            widget:
              type: qbittorrent
              url: http://qb.lan
              username: admin
              password: hunter2
- HP Infra:
    - Smoke Test:
        href: http://web
"""
HOMEPAGE_WIDGETS = """
- datetime:
    format:
      hour12: false
- search:
    provider: google
- resources:
    cpu: true
"""
HOMEPAGE_BOOKMARKS = """
- Developer:
    - Github:
        - abbr: GH
          href: https://github.com/
    - Bad:
        - href: not a url
- Social:
    - Reddit:
        - icon: reddit.png
          href: https://reddit.com/
          description: The front page
"""


def add_ons(viewer) -> None:
    """Phase 5: bookmarks, Homepage import and export."""
    # Bookmarks: editors manage them, everyone sees them on the dashboard and in search.
    b1 = call("POST", "/api/bookmarks", {"category": "Docs", "name": "Proxmox docs", "url": "https://pve.proxmox.com/wiki"}, expect=201)
    b2 = call("POST", "/api/bookmarks", {"category": "Docs", "name": "Arch wiki", "url": "https://wiki.archlinux.org"}, expect=201)
    call("POST", "/api/bookmarks", {"name": "bad", "url": "javascript:alert(1)"}, expect=422)
    call("POST", "/api/bookmarks", {"name": "x", "url": "https://x"}, via=viewer, expect=403)
    call("PUT", "/api/bookmarks/order", {"ids": [b2["id"], b1["id"]]})
    names = [b["name"] for b in call("GET", "/api/dashboard", via=viewer)["bookmarks"]]
    assert names == ["Arch wiki", "Proxmox docs"], names
    hits = call("GET", "/api/search?q=arch", via=viewer)
    assert any(h["kind"] == "bookmark" and h["url"] == "https://wiki.archlinux.org" for h in hits), hits
    step("bookmarks: create, reorder, shown on the dashboard and in search; viewers can't edit")

    # Homepage import: the preview changes nothing; applying creates the plan once.
    files = {"services_yaml": HOMEPAGE_SERVICES, "widgets_yaml": HOMEPAGE_WIDGETS, "bookmarks_yaml": HOMEPAGE_BOOKMARKS}
    call("POST", "/api/import/homepage/preview", files, via=viewer, expect=403)
    call("POST", "/api/import/homepage/preview", {"services_yaml": "- a: [unclosed"}, expect=400)
    before = len(call("GET", "/api/dashboard")["services"])
    plan = call("POST", "/api/import/homepage/preview", files)
    assert "abc123" not in json.dumps(plan) and "hunter2" not in json.dumps(plan), "secret in preview"
    sm = plan["summary"]
    assert sm["services"] == 4 and sm["services_skipped"] == 1, sm  # Smoke Test already exists
    assert sm["groups"] == 3 and sm["bookmarks"] == 2 and sm["monitors"] == 2, sm
    assert {u["homepage_type"] for u in plan["unmatched"]} == {"someunknownwidget", "resources"}, plan["unmatched"]
    jf = next(s for s in plan["services"] if s["name"] == "Jellyfin")
    assert jf["widgets"][0]["needs"] == ["key"], jf
    assert len(call("GET", "/api/dashboard")["services"]) == before
    res = call("POST", "/api/import/homepage", files)
    # 3 service widgets and the search box; the hub already has a clock, so that one is skipped.
    assert res["created"] == {"groups": 3, "services": 4, "widgets": 4, "monitors": 2, "bookmarks": 2}, res["created"]
    assert [w["skip"] for w in res["header_widgets"]] == [True, False, False], res["header_widgets"]
    dash = call("GET", "/api/dashboard")
    sonarr = next(s for s in dash["services"] if s["name"] == "Sonarr HP")
    assert sonarr["url"] == "http://sonarr.lan:8989" and sonarr["icon"] == "sonarr.png", sonarr
    assert sonarr["widgets"][0]["type"] == "sonarr" and sonarr["widgets"][0]["secrets_set"] == ["key"], sonarr["widgets"]
    assert [m["name"] for m in sonarr["monitors"]] == ["Site monitor"], sonarr["monitors"]
    qb = next(s for s in dash["services"] if s["name"] == "qBittorrent")
    assert next(g for g in dash["groups"] if g["id"] == qb["group_id"])["name"] == "Downloads"
    assert qb["widgets"][0]["config"] == {"url": "http://qb.lan", "username": "admin"}, qb["widgets"]
    assert {w["type"] for w in dash["header_widgets"]} >= {"clock", "search"}, dash["header_widgets"]
    again = call("POST", "/api/import/homepage/preview", files)["summary"]
    assert again["services"] == 0 and again["bookmarks"] == 0 and again["groups"] == 0, again
    step("Homepage import: preview first, secrets kept out of it, unmatched widgets listed, re-import skips everything")

    # Export: Homepage's format, secrets replaced with placeholders.
    svc_yaml = call("POST", "/api/export/homepage", {"file": "services"}).decode()
    assert "abc123" not in svc_yaml and "hunter2" not in svc_yaml, "secret in export"
    assert "{{HOMEPAGE_VAR_SONARR_HP_KEY}}" in svc_yaml and "siteMonitor: http://sonarr.lan:8989/ping" in svc_yaml, svc_yaml
    assert "- Downloads:" in svc_yaml and "type: qbittorrent" in svc_yaml, svc_yaml
    marks = call("POST", "/api/export/homepage", {"file": "bookmarks"}).decode()
    assert "href: https://github.com/" in marks and "- Docs:" in marks, marks
    assert "datetime" in call("POST", "/api/export/homepage", {"file": "widgets"}).decode()
    call("POST", "/api/export/homepage", {"file": "services"}, via=viewer, expect=403)
    # The export imports cleanly into the hub it came from (everything already exists).
    round_trip = call("POST", "/api/import/homepage/preview", {"services_yaml": svc_yaml, "bookmarks_yaml": marks})["summary"]
    assert round_trip["services"] == 0 and round_trip["bookmarks"] == 0, round_trip
    step("export: services, widgets and bookmarks as Homepage YAML without secrets; round-trips")



class SoftAuthenticator:
    """Just enough of a WebAuthn authenticator (ES256, "none" attestation) to register a passkey
    and sign in with it. Needs the cryptography and cbor2 packages."""

    def __init__(self, origin: str):
        from cryptography.hazmat.primitives.asymmetric import ec

        self.origin = origin
        self.rp_id = urllib.parse.urlsplit(origin).hostname
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.cred_id = os.urandom(16)
        self.count = 0

    @staticmethod
    def b64(b: bytes) -> str:
        return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

    def _client_data(self, kind: str, challenge: str) -> bytes:
        return json.dumps({"type": kind, "challenge": challenge, "origin": self.origin, "crossOrigin": False}).encode()

    def create(self, options: dict) -> dict:
        import cbor2

        nums = self.key.public_key().public_numbers()
        cose = cbor2.dumps({1: 2, 3: -7, -1: 1, -2: nums.x.to_bytes(32, "big"), -3: nums.y.to_bytes(32, "big")})
        auth_data = (hashlib.sha256(self.rp_id.encode()).digest() + bytes([0x45]) + (0).to_bytes(4, "big") + b"\0" * 16
                     + len(self.cred_id).to_bytes(2, "big") + self.cred_id + cose)
        att = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth_data})
        cd = self._client_data("webauthn.create", options["challenge"])
        return {"id": self.b64(self.cred_id), "rawId": self.b64(self.cred_id), "type": "public-key",
                "response": {"clientDataJSON": self.b64(cd), "attestationObject": self.b64(att), "transports": ["internal"]}}

    def get(self, options: dict) -> dict:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec

        self.count += 1
        auth_data = hashlib.sha256(self.rp_id.encode()).digest() + bytes([0x05]) + self.count.to_bytes(4, "big")
        cd = self._client_data("webauthn.get", options["challenge"])
        sig = self.key.sign(auth_data + hashlib.sha256(cd).digest(), ec.ECDSA(hashes.SHA256()))
        return {"id": self.b64(self.cred_id), "rawId": self.b64(self.cred_id), "type": "public-key",
                "response": {"clientDataJSON": self.b64(cd), "authenticatorData": self.b64(auth_data), "signature": self.b64(sig)}}


def more_add_ons(viewer, secret: str) -> None:
    """Phase 5, the rest: network, certificates, Wake-on-LAN, containers, docs, passkeys,
    automations, per-user layouts."""
    svc = call("GET", "/api/services/smoke-test")
    base_body = {k: svc[k] for k in ("name", "group_id", "icon", "links", "description", "host", "ports", "commands", "notes", "tags",
                                     "show_on_dashboard", "owner_id", "version", "last_updated_on", "update_notes")}
    base_body["dependencies"] = [{"id": d["id"], "kind": d["kind"]} for d in svc["dependencies"]]
    call("PUT", f"/api/services/{svc['id']}", {**base_body, "mac": "not-a-mac"}, expect=422)
    upd = call("PUT", f"/api/services/{svc['id']}", {**base_body, "ip": "10.9.9.9", "mac": "aa-bb-cc-dd-ee-ff", "wol_broadcast": "127.0.0.1",
                                                     "ports": [{"port": 8080, "protocol": "tcp"}]})
    assert upd["mac"] == "AA:BB:CC:DD:EE:FF" and upd["wol_broadcast"] == "127.0.0.1", upd
    other = call("POST", "/api/services", {"name": "Port Clash", "ip": "10.9.9.9", "ports": [{"port": 8080, "protocol": "tcp"}]}, expect=201)
    inv = call("GET", "/api/network/inventory", via=viewer)
    row = next(r for r in inv["services"] if r["id"] == svc["id"])
    assert row["shared_with"] == ["Port Clash"] and row["port_clashes"] == [{"port": 8080, "protocol": "tcp", "service": "Port Clash"}], row
    assert inv["summary"]["port_clashes"] == 1, inv["summary"]
    fill = call("POST", "/api/network/fill", {"apply": False})
    assert fill["applied"] is False and isinstance(fill["suggestions"], list), fill
    call("POST", "/api/network/fill", {}, via=viewer, expect=403)
    step("network inventory: shared addresses and port clashes flagged; fill from Proxmox/UniFi is editor-only")

    sent = call("POST", f"/api/services/{svc['id']}/wake")
    assert sent["sent_to"] == ["127.0.0.1", "10.9.9.9"], sent
    call("POST", f"/api/services/{other['id']}/wake", expect=400)  # no MAC
    call("POST", f"/api/services/{svc['id']}/wake", via=viewer, expect=403)
    assert "service.wake" in activity_actions(svc["id"])
    step("Wake-on-LAN: magic packet sent to the broadcast address and the IP, audited; needs a MAC and an editor")

    tls = call("POST", "/api/monitors", {"name": "Smoke cert", "type": "tls", "target": "web:443", "service_id": svc["id"], "enabled": False}, expect=201)
    certs = call("GET", "/api/network/certificates", via=viewer)
    assert any(c["monitor_id"] == tls["id"] and c["days_left"] is None and c["service"]["slug"] == "smoke-test" for c in certs), certs
    step("certificates page lists TLS and domain monitors (unknown expiry last)")

    w = call("POST", "/api/widgets", {"type": "docker", "service_id": svc["id"], "config": {"url": "http://127.0.0.1:1", "filter": "smoke"}}, expect=201)
    cont = call("GET", f"/api/services/{svc['id']}/containers", via=viewer)
    assert len(cont["sources"]) == 1 and cont["sources"][0]["error"] and cont["sources"][0]["containers"] == [], cont
    call("DELETE", f"/api/widgets/{w['id']}", expect=204)
    step("Docker containers: the site's container list reports an unreachable Docker API instead of failing")

    # Docs: history, restore, [[links]] and attachments.
    doc = call("POST", f"/api/services/{svc['id']}/docs", {"title": "Upgrade", "content": "v1"}, expect=201)
    call("PUT", f"/api/docs/{doc['id']}", {"title": "Upgrade", "content": "v2"})
    call("PUT", f"/api/docs/{doc['id']}", {"title": "Upgrade", "content": "v2"})  # unchanged: no new version
    call("PUT", f"/api/docs/{doc['id']}", {"title": "Upgrade", "content": "v3 see [[Smoke Test/Upgrade]]"})
    versions = call("GET", f"/api/docs/{doc['id']}/versions", via=viewer)
    assert [v["length"] for v in versions] == [2, 2], versions
    v1 = versions[-1]
    assert call("GET", f"/api/docs/{doc['id']}/versions/{v1['id']}", via=viewer)["content"] == "v1"
    call("POST", f"/api/docs/{doc['id']}/versions/{v1['id']}/restore", via=viewer, expect=403)
    restored = call("POST", f"/api/docs/{doc['id']}/versions/{v1['id']}/restore")
    assert restored["content"] == "v1" and len(call("GET", f"/api/docs/{doc['id']}/versions")) == 3
    assert call("GET", "/api/docs/resolve?to=smoke%20test/UPGRADE", via=viewer) == {"slug": "smoke-test", "doc_id": doc["id"]}
    assert call("GET", "/api/docs/resolve?to=Smoke%20Test", via=viewer)["doc_id"] is None
    call("GET", "/api/docs/resolve?to=Nope/Nothing", via=viewer, expect=404)
    payload = b"services:\n  web:\n    image: nginx\n"
    att = call("POST", f"/api/docs/{doc['id']}/attachments",
               {"filename": "../compose.yml", "content_type": "text/yaml", "data": base64.b64encode(payload).decode()}, expect=201)
    assert att["filename"] == "_compose.yml" and att["size"] == len(payload), att
    info: dict = {}
    assert call("GET", f"/api/attachments/{att['id']}", via=viewer, info=info) == payload
    info = {k.lower(): v for k, v in info.items()}
    assert info["content-type"] == "application/octet-stream" and "attachment;" in info["content-disposition"], info
    call("POST", f"/api/docs/{doc['id']}/attachments", {"filename": "x", "data": "aGk="}, via=viewer, expect=403)
    big = base64.b64encode(b"\0" * (5 * 1024 * 1024 + 1)).decode()
    call("POST", f"/api/docs/{doc['id']}/attachments", {"filename": "big.bin", "data": big}, expect=413)
    assert [a["id"] for a in call("GET", f"/api/docs/{doc['id']}/attachments", via=viewer)] == [att["id"]]
    backup = call("POST", "/api/backup", {"password": PASSWORD, "code": fresh_code(secret)})
    tables = json.loads(gzip.decompress(backup))["tables"]
    assert base64.b64decode(tables["doc_attachments"][0]["data"]["$b64"]) == payload, "attachment missing from backup"
    assert len(tables["doc_versions"]) == 3
    step("docs: version history with restore, [[Service/Doc]] links, attachments (download only, size-limited, in backups)")

    # Per-user layout: hide services and order groups for yourself.
    groups = [g["id"] for g in call("GET", "/api/dashboard")["groups"]]
    prefs = call("PUT", "/api/me/preferences", {"hidden_services": [other["id"], other["id"]], "group_order": list(reversed(groups))})
    assert prefs["hidden_services"] == [other["id"]] and prefs["group_order"] == list(reversed(groups)), prefs
    call("PUT", "/api/me/preferences", {"hidden_services": ["x"]}, expect=422)
    call("PUT", "/api/me/preferences", {"hidden_services": [], "group_order": []})
    step("per-user layout: hidden services and group order saved per user")

    # Automations (admins): a webhook on monitor alerts, and a scheduled guest backup.
    hook = call("POST", "/api/automations", {"name": "Smoke hook", "kind": "monitor_webhook",
                                             "config": {"url": SINK or "http://127.0.0.1:1/hook", "service_id": svc["id"]},
                                             "headers": {"Authorization": "Bearer hook-secret"}}, expect=201)
    assert hook["headers_set"] == ["Authorization"] and "hook-secret" not in json.dumps(call("GET", "/api/automations")), hook
    call("POST", "/api/automations", {"name": "bad", "kind": "monitor_webhook", "config": {"url": "ftp://x"}}, expect=422)
    call("GET", "/api/automations", via=viewer, expect=403)
    ran = call("POST", f"/api/automations/{hook['id']}/run")
    assert ran["ok"] is bool(SINK), ran
    after = next(a for a in call("GET", "/api/automations") if a["id"] == hook["id"])
    assert after["last_ok"] is bool(SINK) and after["last_run_at"], after
    assert ("automation.run" if SINK else "automation.failed") in activity_actions(svc["id"])
    conns = call("GET", "/api/proxmox/connections")
    if conns:
        job = call("POST", "/api/automations", {"name": "Nightly", "kind": "guest_backup",
                                                "config": {"connection_id": conns[0]["id"], "node": "pve", "kind": "lxc", "vmid": 101, "storage": "local"},
                                                "schedule": {"frequency": "weekly", "hour": 2, "weekday": 6, "timezone": "America/Boise"}}, expect=201)
        assert job["next_run_at"] and job["schedule"]["weekday"] == 6, job
        call("POST", "/api/automations", {"name": "x", "kind": "guest_backup", "config": job["config"],
                                          "schedule": {"timezone": "Mars/Base"}}, expect=422)
        call("DELETE", f"/api/automations/{job['id']}", expect=204)
    call("DELETE", f"/api/automations/{hook['id']}", expect=204)
    step("automations: monitor webhooks (secret headers kept back) and scheduled guest backups; admin only, audited")

    # Passkeys: an extra way through the second step; TOTP stays required.
    try:
        auth = SoftAuthenticator(BASE)
    except ImportError:
        print("  - cryptography/cbor2 not installed: skipping passkey checks", flush=True)
        call("DELETE", f"/api/services/{other['id']}", expect=204)
        return
    opts = call("POST", "/api/auth/passkeys/options")
    cred = auth.create(opts)
    call("POST", "/api/auth/passkeys", {"name": "Smoke key", "code": "000000", "credential": cred}, expect=400)  # bad TOTP code
    opts = call("POST", "/api/auth/passkeys/options")
    pk = call("POST", "/api/auth/passkeys", {"name": "Smoke key", "code": fresh_code(secret), "credential": auth.create(opts)}, expect=201)
    assert [p["name"] for p in call("GET", "/api/auth/passkeys")] == ["Smoke key"]
    fresh = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    call("POST", "/api/auth/login/passkey/options", via=fresh, expect=401)  # password first
    assert call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD}, via=fresh) == {"next": "totp", "passkey": True}
    call("GET", "/api/auth/me", via=fresh, expect=401)
    res = call("POST", "/api/auth/login/passkey", {"credential": auth.get(call("POST", "/api/auth/login/passkey/options", via=fresh))}, via=fresh)
    assert res["user"]["username"] == "admin" and call("GET", "/api/auth/me", via=fresh)["username"] == "admin"
    # A replayed assertion (same challenge gone, old counter) is refused.
    again = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD}, via=again)
    opts = call("POST", "/api/auth/login/passkey/options", via=again)
    auth.count -= 1
    call("POST", "/api/auth/login/passkey", {"credential": auth.get(opts)}, via=again, expect=401)
    call("DELETE", f"/api/auth/passkeys/{pk['id']}", expect=204)
    assert call("GET", "/api/auth/passkeys") == []
    call("DELETE", f"/api/services/{other['id']}", expect=204)
    step("passkeys: added with a TOTP code, sign in after the password step, replays refused, removable")


def logos(viewer) -> None:
    """Service logos: detected from what the service is, served (and cached) by the hub."""
    d = call("POST", "/api/icons/detect", {"name": "Plex Media Server"})
    assert d["icon"] == "plex" and d["source"] == "name", d
    d = call("POST", "/api/icons/detect", {"name": "TV", "urls": ["http://10.0.0.5:8989"]})
    assert d["icon"] == "sonarr" and d["source"] == "port", d
    d = call("POST", "/api/icons/detect", {"name": "Downloads", "widget_types": ["qbittorrent"]})
    assert d["icon"] == "qbittorrent" and d["source"] == "widget", d
    assert call("POST", "/api/icons/detect", {"name": "Media"})["icon"] is None  # generic words don't guess
    call("POST", "/api/icons/detect", {"name": "Plex"}, via=viewer, expect=403)
    assert "jellyfin" in call("GET", "/api/icons/search?q=jelly", via=viewer)["results"]

    auto = call("POST", "/api/services", {"name": "Jellyfin", "url": "http://jellyfin.lan:8096"}, expect=201)
    assert auto["icon"] == "jellyfin" and auto["icon_auto"] is True, auto
    by_host = call("POST", "/api/services", {"name": "Hypervisor", "url": "https://pve1.home.arpa:8006"}, expect=201)
    assert by_host["icon"] == "proxmox", by_host
    manual = call("POST", "/api/services", {"name": "Grafana", "icon": "https://example.invalid/g.png"}, expect=201)
    assert manual["icon_auto"] is False and manual["icon"] == "https://example.invalid/g.png", manual
    # Renaming an auto service updates its logo; a hand-picked one is left alone.
    body = {"name": "Home Assistant", "url": "http://ha.lan:8123", "icon": auto["icon"], "icon_auto": True}
    assert call("PUT", f"/api/services/{auto['id']}", body)["icon"] == "home-assistant"
    filled = call("POST", "/api/icons/detect-all", {"probe": False})
    assert all(u["id"] != manual["id"] for u in filled["updated"]), filled
    call("POST", "/api/icons/detect-all", {}, via=viewer, expect=403)

    info: dict = {}
    call("GET", "/api/icons/logo/nope-not-a-logo", via=viewer, expect=404)
    call("GET", "/api/icons/site/zz", via=viewer, expect=404)
    if os.environ.get("SMOKE_OFFLINE_LOGOS") != "1":  # the CI runner can reach the logo CDN
        raw = call("GET", "/api/icons/logo/proxmox?theme=dark", via=viewer, info=info)
        assert raw[:200].lstrip().startswith(b"<svg") or b"<svg" in raw[:500], raw[:80]
        hdrs = {k.lower(): v for k, v in info.items()}  # uvicorn sends custom headers lower-case
        assert hdrs.get("content-type", "").startswith("image/svg+xml") and "sandbox" in hdrs.get("content-security-policy", ""), info
    for s in (auto, by_host, manual):
        call("DELETE", f"/api/services/{s['id']}", expect=204)
    step("logos: detected from widget, name, host and port; generic names left alone; hand-picked kept; served from the hub's cache")


# A 2×1 PNG (one red, one blue pixel): small enough to inline, real enough to sniff.
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg=="
)


def backgrounds(viewer) -> None:
    """Custom backgrounds: a shared library (admins), personal uploads, fit settings, cleanup."""
    png = base64.b64encode(TINY_PNG).decode()
    meta = {"luma": 0.4, "busy": 0.2, "color": "#3366CC", "focus": [30, 60], "junk": "dropped"}
    hub = call("POST", "/api/backgrounds", {"name": "Lake", "scope": "hub", "width": 2, "height": 1, "data": png, "thumb": png,
                                            "meta": meta}, expect=201)
    assert hub["content_type"] == "image/png" and hub["meta"] == {"luma": 0.4, "busy": 0.2, "color": "#3366cc", "focus": [30.0, 60.0]}, hub
    call("POST", "/api/backgrounds", {"name": "x", "scope": "hub", "width": 2, "height": 1, "data": png}, via=viewer, expect=403)
    svg = base64.b64encode(b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').decode()
    call("POST", "/api/backgrounds", {"name": "evil", "width": 2, "height": 1, "data": svg}, via=viewer, expect=415)
    mine = call("POST", "/api/backgrounds", {"name": "Mine", "width": 2, "height": 1, "data": png}, via=viewer, expect=201)
    assert mine["scope"] == "personal" and mine["mine"], mine
    v_list = {b["id"]: b for b in call("GET", "/api/backgrounds", via=viewer)}
    assert hub["id"] in v_list and mine["id"] in v_list and v_list[hub["id"]]["mine"] is False
    assert mine["id"] not in {b["id"] for b in call("GET", "/api/backgrounds")}  # other people's stay private
    call("GET", f"/api/backgrounds/{mine['id']}/image", expect=404)
    info: dict = {}
    raw = call("GET", f"/api/backgrounds/{hub['id']}/image", via=viewer, info=info)
    hdrs = {k.lower(): v for k, v in info.items()}
    assert raw == TINY_PNG and hdrs["content-type"] == "image/png" and "sandbox" in hdrs["content-security-policy"], hdrs
    call("GET", f"/api/backgrounds/{hub['id']}/thumb", via=viewer)
    call("DELETE", f"/api/backgrounds/{hub['id']}", via=viewer, expect=403)

    # Hub appearance and a personal preference both point at uploads, with their fit.
    style = {"fit": "smart", "x": 30, "y": 60, "zoom": 1.2, "blur": 4, "auto_dim": True, "dim": 20, "saturation": 110,
             "backdrop": "blur", "parallax": False}
    a = call("PUT", "/api/settings/appearance", {"wallpaper": f"bg:{hub['id']}", "wallpaper_dark": "graphite", "background": style})
    assert a["wallpaper"] == f"bg:{hub['id']}" and a["background"]["zoom"] == 1.2, a
    call("PUT", "/api/settings/appearance", {"wallpaper": "javascript:alert(1)"}, expect=422)
    call("PUT", "/api/settings/appearance", {"background": {"zoom": 9}}, expect=422)
    p = call("PUT", "/api/me/preferences", {"background": {**style, "source": f"bg:{mine['id']}", "source_dark": None},
                                            "context_menu": False}, via=viewer)
    assert p["background"]["source"] == f"bg:{mine['id']}" and p["context_menu"] is False, p
    call("PUT", "/api/me/preferences", {"background": {"source": "data:text/html,hi"}}, via=viewer, expect=422)
    renamed = call("PATCH", f"/api/backgrounds/{mine['id']}", {"name": "Sunset", "focus": [10, 90]}, via=viewer)
    assert renamed["name"] == "Sunset" and renamed["meta"]["focus"] == [10.0, 90.0], renamed

    # Deleting an image in use falls back to the default for everyone pointing at it.
    call("DELETE", f"/api/backgrounds/{mine['id']}", via=viewer, expect=204)
    me = call("GET", "/api/auth/status", via=viewer)["user"]
    assert me["preferences"]["background"]["source"] is None, me["preferences"]
    call("DELETE", f"/api/backgrounds/{hub['id']}", expect=204)
    a = call("GET", "/api/settings")["appearance"]
    assert a["wallpaper"] == "aurora" and a["wallpaper_dark"] == "graphite", a
    assert any(e["action"] == "background.delete" for e in call("GET", "/api/audit")["entries"])
    call("PUT", "/api/settings/appearance", {"wallpaper_dark": ""})
    step("backgrounds: shared and personal uploads, SVG refused, private to their owner, fit settings validated, deletes fall back")



def tags_library(viewer) -> None:
    """Documents and passwords of their own, reaching services through shared tags."""
    a = call("POST", "/api/services", {"name": "Tag Alpha", "tags": ["Docker", "media"]}, expect=201)
    b = call("POST", "/api/services", {"name": "Tag Beta", "tags": ["docker"]}, expect=201)
    c = call("POST", "/api/services", {"name": "Tag Gamma", "tags": ["dns"]}, expect=201)

    # A library doc (no service) tagged docker shows on both docker services, not on the third.
    doc = call("POST", "/api/documents", {"title": "Docker basics", "content": "# Docker", "tags": [" docker ", "DOCKER", "Compose"]},
               expect=201)
    assert doc["service_id"] is None and doc["tags"] == ["docker", "Compose"], doc
    assert {s["id"] for s in doc["reaches"]} == {a["id"], b["id"]}, doc["reaches"]
    call("POST", "/api/documents", {"title": "x", "tags": ["y" * 41]}, expect=422)
    call("POST", "/api/documents", {"title": "x"}, via=viewer, expect=403)
    own = call("POST", f"/api/services/{a['id']}/docs", {"title": "Alpha runbook", "content": "hi"}, expect=201)
    on_a = call("GET", f"/api/services/{a['id']}/docs", via=viewer)
    assert [d["title"] for d in on_a] == ["Alpha runbook", "Docker basics"], on_a
    assert on_a[0]["via"] == [] and on_a[1]["via"] == ["docker"], on_a
    assert [d["title"] for d in call("GET", f"/api/services/{c['id']}/docs")] == []
    # Tagging a service later attaches the doc there too; untagging takes it away.
    call("PUT", f"/api/services/{c['id']}", {"name": "Tag Gamma", "tags": ["dns", "Docker"]})
    assert [d["title"] for d in call("GET", f"/api/services/{c['id']}/docs")] == ["Docker basics"]
    call("PUT", f"/api/services/{c['id']}", {"name": "Tag Gamma", "tags": ["dns"]})
    assert call("GET", f"/api/services/{c['id']}/docs") == []

    # The Documents page: every doc, filters by tag / service / text.
    titles = {d["title"] for d in call("GET", "/api/documents", via=viewer)}
    assert {"Docker basics", "Alpha runbook"} <= titles, titles
    assert [d["title"] for d in call("GET", "/api/documents?tag=compose")] == ["Docker basics"]
    assert [d["title"] for d in call("GET", "/api/documents?service=none&q=docker")] == ["Docker basics"]
    assert [d["title"] for d in call("GET", f"/api/documents?service={a['id']}")] == ["Alpha runbook"]
    got = call("GET", f"/api/docs/{own['id']}", via=viewer)
    assert got["service"]["id"] == a["id"] and got["reaches"] == [], got

    # Moving a doc between a service and the library, and changing tags, keeps the text.
    moved = call("PUT", f"/api/docs/{own['id']}", {"title": "Alpha runbook", "content": "hi", "service_id": None, "tags": ["dns"]})
    assert moved["service_id"] is None and [s["id"] for s in moved["reaches"]] == [c["id"]], moved
    kept = call("PUT", f"/api/docs/{own['id']}", {"title": "Alpha runbook", "content": "hi again"})
    assert kept["service_id"] is None and kept["tags"] == ["dns"], kept  # left out = unchanged
    call("PUT", f"/api/docs/{own['id']}", {"title": "Alpha runbook", "content": "hi", "service_id": 999999}, expect=404)
    assert call("GET", "/api/docs/resolve?to=docker%20basics")["doc_id"] == doc["id"]  # [[Doc]] links

    # Passwords: tags put a vault item on matching services' Vault tabs; pinning stays per service.
    pw = call("POST", "/api/vault", {"type": "password", "name": "Registry login", "username": "ci", "secret": "s3cret-registry-pw",
                                     "tags": ["Docker"]}, expect=201)
    assert pw["service_id"] is None and pw["tags"] == ["Docker"], pw
    mine = call("POST", f"/api/services/{c['id']}/vault", {"type": "password", "name": "Gamma admin", "secret": "x" * 16}, expect=201)
    on_b = call("GET", f"/api/services/{b['id']}/vault")
    assert [(i["name"], i["via"]) for i in on_b] == [("Registry login", ["Docker"])] and "secret" not in on_b[0], on_b
    assert call("GET", f"/api/services/{b['id']}/vault?pinned=true") == []
    call("GET", f"/api/services/{b['id']}/vault", via=viewer, expect=403)
    assert [i["name"] for i in call("GET", "/api/vault?tag=docker")] == ["Registry login"]
    upd = call("PUT", f"/api/vault/{mine['id']}", {"type": "password", "name": "Gamma admin", "tags": ["dns"]})
    assert upd["tags"] == ["dns"], upd
    upd = call("PUT", f"/api/vault/{mine['id']}", {"type": "password", "name": "Gamma admin"})
    assert upd["tags"] == ["dns"], upd  # left out = unchanged

    # Linking passwords to a doc: editors see them (metadata only), viewers get 403.
    linked = call("PUT", f"/api/docs/{doc['id']}/vault", {"vault_ids": [pw["id"], mine["id"]]})
    assert [i["name"] for i in linked] == ["Gamma admin", "Registry login"] and "secret" not in linked[0], linked
    call("PUT", f"/api/docs/{doc['id']}/vault", {"vault_ids": [999999]}, expect=404)
    call("GET", f"/api/docs/{doc['id']}/vault", via=viewer, expect=403)
    call("PUT", f"/api/docs/{doc['id']}/vault", {"vault_ids": []}, via=viewer, expect=403)
    row = next(i for i in call("GET", "/api/vault") if i["id"] == pw["id"])
    assert row["docs"] == [{"id": doc["id"], "title": "Docker basics"}], row

    # Tags in use, with counts; viewers don't see vault counts.
    tags = {t["tag"].lower(): t for t in call("GET", "/api/tags")}
    assert tags["docker"]["services"] == 2 and tags["docker"]["docs"] == 1 and tags["docker"]["vault"] == 1, tags["docker"]
    assert "vault" not in call("GET", "/api/tags", via=viewer)[0]
    hits = call("GET", "/api/search?q=Docker%20basics")
    assert any(h["kind"] == "doc" and h["slug"] is None and h["doc_id"] == doc["id"] for h in hits), hits

    # Deleting a service keeps its tagged docs (they move to the library), drops untagged ones.
    tagged = call("POST", f"/api/services/{b['id']}/docs", {"title": "Beta notes", "tags": ["media"]}, expect=201)
    plain = call("POST", f"/api/services/{b['id']}/docs", {"title": "Beta scratch"}, expect=201)
    call("DELETE", f"/api/services/{b['id']}", expect=204)
    assert call("GET", f"/api/docs/{tagged['id']}")["service_id"] is None
    call("GET", f"/api/docs/{plain['id']}", expect=404)

    call("DELETE", f"/api/vault/{pw['id']}", expect=204)
    assert [i["name"] for i in call("GET", f"/api/docs/{doc['id']}/vault")] == ["Gamma admin"]  # link goes with the item
    for d in (doc, own, tagged):
        call("DELETE", f"/api/docs/{d['id']}", expect=204)
    call("DELETE", f"/api/vault/{mine['id']}", expect=204)
    for s in (a, c):
        call("DELETE", f"/api/services/{s['id']}", expect=204)
    step("tags: library docs and passwords reach every service with a matching tag; docs link passwords")

def cloudflare(viewer, secret: str) -> None:
    """The Cloudflare integration against scripts/cloudflare-test's mock API."""
    zone_a, zone_b = "a" * 32, "b" * 32
    assert call("GET", "/api/cloudflare/status", via=viewer) == {"connected": False}
    call("GET", "/api/cloudflare/overview", expect=400)
    call("PUT", "/api/integrations/cloudflare", {"token": "smoke-cf-token"}, via=viewer, expect=403)
    call("PUT", "/api/integrations/cloudflare", {"token": "bad token!"}, expect=422)
    call("PUT", "/api/integrations/cloudflare", {}, expect=400)
    saved = call("PUT", "/api/integrations/cloudflare", {"token": "smoke-cf-token"})
    assert saved["configured"] and saved["token_set"] and "smoke-cf-token" not in json.dumps(saved), saved
    assert "smoke-cf-token" not in json.dumps(call("GET", "/api/integrations/cloudflare"))
    test = call("POST", "/api/integrations/cloudflare/test")
    assert test["ok"] and all(c["ok"] for c in test["checks"].values()), test
    assert len(call("GET", "/api/integrations/cloudflare/zones")) == 2
    call("GET", "/api/integrations/cloudflare/zones", via=viewer, expect=403)
    step("Cloudflare: token saved encrypted and never returned, connection test passes every permission")

    # The token has its own purpose string: key rotation and restoring a backup made with an
    # older key both re-encrypt it.
    rotate = {"password": PASSWORD}
    k1 = call("POST", "/api/auth/recovery-key/rotate", {**rotate, "code": fresh_code(secret)})["recovery_key"]
    assert call("POST", "/api/integrations/cloudflare/test")["ok"]
    b64 = base64.b64encode(call("POST", "/api/backup", {**rotate, "code": fresh_code(secret)})).decode()
    call("POST", "/api/auth/recovery-key/rotate", {**rotate, "code": fresh_code(secret)})
    r = call("POST", "/api/backup/restore", {**rotate, "code": fresh_code(secret), "backup": b64, "recovery_key": k1})
    assert r["restored"], r
    assert call("POST", "/api/integrations/cloudflare/test")["ok"]
    step("Cloudflare: token survives recovery-key rotation and a restore from an older key")

    assert call("GET", "/api/cloudflare/status", via=viewer) == {"connected": True}
    ov = call("GET", "/api/cloudflare/overview", via=viewer)
    zones = {z["name"]: z for z in ov["zones"]}
    assert set(zones) == {"example.com", "lab.example.net"}, zones
    assert zones["lab.example.net"]["under_attack"] and not zones["example.com"]["under_attack"]
    assert zones["example.com"]["traffic"]["requests"] > 0 and zones["example.com"]["traffic"]["cached_pct"] > 0
    assert zones["lab.example.net"]["certificates"]["soonest"]["days_left"] == 12, zones["lab.example.net"]
    assert ov["tunnels"] == {"count": 2, "by_status": {"healthy": 1, "down": 1}, "error": None}, ov["tunnels"]
    week = call("GET", f"/api/cloudflare/zones/{zone_a}/analytics?range=7d", via=viewer)
    assert len(week["series"]) == 7 and week["statuses"]["5xx"] > 0, week
    call("GET", f"/api/cloudflare/zones/{zone_a}/analytics?range=1y", via=viewer, expect=422)
    call("GET", f"/api/cloudflare/zones/{'d' * 32}/analytics", via=viewer, expect=404)
    sec = call("GET", f"/api/cloudflare/zones/{zone_a}/security", via=viewer)
    assert sec["total"] == 12 and sec["by_action"]["block"] == 4 and len(sec["events"]) == 12, sec
    tunnels = {t["name"]: t for t in call("GET", "/api/cloudflare/tunnels", via=viewer)}
    assert tunnels["homelab"]["connectors"] == 1 and len(tunnels["homelab"]["connections"]) == 2
    assert [r["hostname"] for r in tunnels["homelab"]["routes"]] == ["media.example.com", "home.example.com"]
    step("Cloudflare: zones, Under Attack mode, traffic, certificates, security events, tunnels and their routes")

    home = call("POST", "/api/services", {"name": "CF Home", "url": "https://home.example.com"}, expect=201)
    nas = call("POST", "/api/services", {"name": "CF NAS", "url": "http://nas.example.com", "ip": "10.0.0.6"}, expect=201)
    gone = call("POST", "/api/services", {"name": "CF Missing", "url": "https://wiki.example.com"}, expect=201)
    dns = call("GET", "/api/cloudflare/dns", via=viewer)
    recs = {(r["name"], r["type"]): r for r in dns["records"]}
    assert ("example.com", "TXT") not in recs
    tones = lambda r: [n["tone"] for n in r["notes"]]  # noqa: E731
    assert "bad" in tones(recs["home.example.com", "A"]) and recs["home.example.com", "A"]["services"][0]["name"] == "CF Home"
    assert any("tunnel homelab serves" in n["text"] for n in recs["home.example.com", "A"]["notes"])
    assert recs["media.example.com", "CNAME"]["tunnel"]["name"] == "homelab" and not recs["media.example.com", "CNAME"]["notes"]
    assert "bad" in tones(recs["old.example.com", "CNAME"])
    assert set(tones(recs["nas.example.com", "A"])) == {"info", "warn"}, recs["nas.example.com", "A"]
    assert [m["host"] for m in dns["missing"]] == ["wiki.example.com"], dns["missing"]
    assert dns["summary"]["problems"] == 3, dns["summary"]
    for s in (home, nas, gone):
        call("DELETE", f"/api/services/{s['id']}", expect=204)
    step("Cloudflare: DNS records paired with services, private/proxied, dead tunnel and missing records flagged")

    call("POST", f"/api/cloudflare/zones/{zone_a}/purge", {}, via=viewer, expect=403)
    call("POST", f"/api/cloudflare/zones/{zone_a}/purge", {"files": ["/relative"]}, expect=422)
    assert call("POST", f"/api/cloudflare/zones/{zone_a}/purge", {})["purged"] == "everything"
    call("POST", f"/api/cloudflare/zones/{zone_b}/purge", {"files": ["https://grafana.lab.example.net/app.js"]})
    assert any(e["action"] == "cloudflare.purge" for e in call("GET", "/api/audit")["entries"])
    step("Cloudflare: cache purge for editors only, audited")

    w = call("POST", "/api/widgets", {"type": "cloudflare", "config": {"zone": "example.com"}}, expect=201)
    items = {i["label"]: i["value"] for i in call("GET", f"/api/widgets/{w['id']}/data")["items"]}
    assert items["Requests"] > 0 and items["Threats"] >= 0, items
    tw = call("POST", "/api/widgets", {"type": "cloudflare_tunnels", "config": {}}, expect=201)
    items = {i["label"]: i["value"] for i in call("GET", f"/api/widgets/{tw['id']}/data")["items"]}
    assert items == {"Healthy": 1, "Degraded": 0, "Down": 1}, items
    up = call("POST", "/api/monitors", {"name": "tunnel", "type": "cf_tunnel", "target": "homelab"}, expect=201)
    assert call("POST", f"/api/monitors/{up['id']}/run")["status"] == "up"
    down = call("POST", "/api/monitors", {"name": "old tunnel", "type": "cf_tunnel", "target": "old-vps"}, expect=201)
    assert call("POST", f"/api/monitors/{down['id']}/run")["status"] == "down"
    for path in (f"/api/widgets/{w['id']}", f"/api/widgets/{tw['id']}", f"/api/monitors/{up['id']}", f"/api/monitors/{down['id']}"):
        call("DELETE", path, expect=204)
    step("Cloudflare: traffic and tunnel widgets, tunnel monitors")

    call("DELETE", "/api/integrations/cloudflare", expect=204)
    assert call("GET", "/api/cloudflare/status", via=viewer) == {"connected": False}
    step("Cloudflare: disconnect")



def wait_run(run_id: int, timeout: int = 120) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = call("GET", f"/api/recipe-runs/{run_id}")
        if r["status"] not in ("queued", "running"):
            return r
        time.sleep(1)
    raise AssertionError(f"recipe run {run_id} never finished: {r}")


def node_sh(script: str) -> str:
    """Run a shell script on the fake Proxmox node, like an admin pasting into its shell."""
    import subprocess

    docker = ["docker"] if os.access("/var/run/docker.sock", os.W_OK) else ["sudo", "docker"]
    p = subprocess.run([*docker, "exec", "-i", PVE_NODE_CONTAINER, "bash", "-s"], input=script, capture_output=True, text=True,
                       timeout=60)
    assert p.returncode == 0, p.stderr
    return p.stdout


def recipes(viewer, secret: str) -> None:
    """Recipes against scripts/recipe-test: a mock Proxmox API and a fake node with sshd."""
    conn = call("POST", "/api/proxmox/connections", {"name": "recipe-pve", "base_url": PVE_URL, "token_id": "root@pam!hub",
                                                      "secret": "x"}, expect=201)
    cid = conn["id"]
    access = call("GET", f"/api/command-access/{cid}")
    call("GET", f"/api/command-access/{cid}", via=viewer, expect=403)
    assert access["public_key"].startswith("ssh-ed25519 ") and not access["enabled"], access
    assert 'restrict,command="/usr/local/sbin/homelab-hub-helper"' in access["install_script"]
    assert "PRIVATE" not in json.dumps(access)
    host, _, port = PVE_NODE.partition(":")
    access = call("PUT", f"/api/command-access/{cid}", {"enabled": True, "host": host, "port": int(port or 22), "user": "root"})
    t = call("POST", f"/api/command-access/{cid}/test")
    assert not t["ok"] and "refused" in t["error"], t
    step("recipes: the hub's key and setup commands; the node refuses the key before setup")

    node_sh(access["install_script"])
    node_sh(access["install_script"])  # pasting twice keeps one key line
    assert node_sh("grep -c homelab-hub /root/.ssh/authorized_keys").strip() == "1"
    t = call("POST", f"/api/command-access/{cid}/test")
    assert t["ok"] and t["helper_version"] >= 1 and t["helper_current"] and t["host_key_fingerprint"].startswith("SHA256:"), t
    assert call("GET", f"/api/command-access/{cid}")["host_key_fingerprint"] == t["host_key_fingerprint"]
    step("recipes: setup pasted on the node, test passes and pins the node's host key")

    # The key is locked to the helper: no shell, no other verbs.
    from_node = node_sh("""set -e
echo "$(tail -n1 /root/.ssh/authorized_keys)" | grep -q '^restrict,command='
SSH_ORIGINAL_COMMAND='bash 101' /usr/local/sbin/homelab-hub-helper 2>&1 || true
SSH_ORIGINAL_COMMAND='exec 101; id' /usr/local/sbin/homelab-hub-helper 2>&1 || true
SSH_ORIGINAL_COMMAND='exec 999' /usr/local/sbin/homelab-hub-helper 2>&1 || true""")
    assert "not allowed: bash" in from_node and "numeric guest id" in from_node and "isn't on this node" in from_node, from_node
    step("recipes: the helper refuses anything but its own verbs")

    lib = call("GET", "/api/recipes/library")
    assert len(lib) >= 8 and any(x["key"] == "new-ct" for x in lib), [x["key"] for x in lib]
    added = call("POST", "/api/recipes/library/update", expect=201)
    assert added["library_key"] == "update" and next(x for x in call("GET", "/api/recipes/library") if x["key"] == "update")["added"]
    call("GET", "/api/recipes", via=viewer, expect=403)
    bad = {"name": "Bad", "steps": [{"name": "x", "type": "run", "run": "true"}]}
    call("POST", "/api/recipes", {**bad, "variables": [{"name": "HUB_X"}]}, expect=422)
    call("POST", "/api/recipes", {**bad, "variables": [{"name": "T", "secret": True, "default": "oops"}]}, expect=422)
    call("POST", "/api/recipes", {**bad, "applies_to": "qemu", "steps": [{"name": "h", "type": "host", "action": "docker-ready"}]},
         expect=422)
    call("POST", "/api/recipes", {**bad, "steps": [{"name": "empty", "type": "run", "run": " "}]}, expect=422)
    step("recipes: starter library, add a starter, validation of steps and variables")

    recipe = call("POST", "/api/recipes", {
        "name": "Smoke recipe", "applies_to": "any",
        "variables": [{"name": "GREETING", "label": "Greeting", "default": "hello"},
                      {"name": "TOKEN", "label": "Token", "secret": True}],
        "steps": [
            {"name": "Say hello", "type": "run", "run": 'echo "$GREETING from $HUB_GUEST_NAME ($HUB_VMID)"; echo "token=$TOKEN"; '
                                                         'type hub_install >/dev/null && echo prelude-ok'},
            {"name": "Docker features", "type": "host", "action": "docker-ready", "options": {"apparmor": True}},
            {"name": "Restart", "type": "restart"},
            {"name": "Finish", "type": "run", "run": "printf '\\033[32mgreen\\033[0m\\n'; echo done"},
        ],
    }, expect=201)
    web = {"connection_id": cid, "node": "pve", "kind": "lxc", "vmid": 101}
    call("POST", f"/api/recipes/{recipe['id']}/run", {"targets": [web]}, expect=422)  # TOKEN is required
    vault_item = call("POST", "/api/vault", {"type": "password", "name": "smoke token", "secret": "s3cret-token-value"}, expect=201)
    started = call("POST", f"/api/recipes/{recipe['id']}/run",
                   {"targets": [web], "variables": {"TOKEN": {"vault": vault_item["id"]}}, "snapshot": True})
    assert len(started["runs"]) == 1 and started["runs"][0]["status"] == "queued", started
    run = wait_run(started["runs"][0]["id"])
    assert run["status"] == "ok", run
    log = call("GET", f"/api/recipe-runs/{run['id']}")["log"]
    assert "hello from web (101)" in log and "prelude-ok" in log and "token=••••" in log, log
    assert "s3cret-token-value" not in log and "\x1b" not in log and "green" in log, log
    assert run["snapshot"] and run["snapshot"].startswith("hub-") and run["step"] == 4, run
    conf = node_sh("cat /etc/pve/lxc/101.conf")
    assert "features: fuse=1,nesting=1,keyctl=1" in conf, conf
    assert conf.index("lxc.apparmor.profile: unconfined") < conf.index("[before-x]"), conf
    tail = call("GET", f"/api/recipe-runs/{run['id']}?offset={len(log) - 5}")
    assert tail["log"] == log[-5:] and tail["log_size"] == len(log)
    step("recipes: a run on a container streams output, masks a vault secret, snapshots first, turns on Docker features, restarts")

    # Tags pick guests; a VM runs through the guest agent and skips container-only steps.
    by_tag = call("POST", f"/api/recipes/{recipe['id']}/run",
                  {"tags": ["debian"], "variables": {"TOKEN": "typed-token", "GREETING": "hey"}})
    assert sorted(r["vmid"] for r in by_tag["runs"]) == [101, 102], by_tag
    assert all(wait_run(r["id"])["status"] == "ok" for r in by_tag["runs"])
    assert len(call("GET", f"/api/recipe-runs?batch={by_tag['batch']}")) == 2
    vm = call("POST", f"/api/recipes/{recipe['id']}/run",
              {"targets": [{"connection_id": cid, "node": "pve", "kind": "qemu", "vmid": 201}], "variables": {"TOKEN": "vm-token"}})
    vm_run = wait_run(vm["runs"][0]["id"])
    vm_log = call("GET", f"/api/recipe-runs/{vm_run['id']}")["log"]
    assert vm_run["status"] == "ok" and "hello from vm (201)" in vm_log and "Skipped" in vm_log, vm_log
    assert "typed-token" not in call("GET", f"/api/recipe-runs/{by_tag['runs'][0]['id']}")["log"]
    step("recipes: run by Proxmox tag on two containers at once, and on a VM through the guest agent")

    failing = call("POST", "/api/recipes", {"name": "Smoke fail", "applies_to": "lxc", "steps": [
        {"name": "Works", "type": "run", "run": "echo first"},
        {"name": "Breaks", "type": "run", "run": "echo about to fail; exit 3"},
        {"name": "Never", "type": "run", "run": "echo never"}]}, expect=201)
    f = call("POST", f"/api/recipes/{failing['id']}/run",
             {"targets": [{**web, "vmid": 102}], "snapshot": True, "rollback_on_failure": True})
    fr = wait_run(f["runs"][0]["id"])
    assert fr["status"] == "failed" and "exit code 3" in fr["message"] and fr["rolled_back"] and fr["step"] == 1, fr
    assert "never" not in call("GET", f"/api/recipe-runs/{fr['id']}")["log"].replace("Never", "")
    call("DELETE", f"/api/recipe-runs/{fr['id']}/snapshot")
    assert call("GET", f"/api/recipe-runs/{fr['id']}")["snapshot"] is None
    tagged_lxc = call("POST", f"/api/recipes/{failing['id']}/run", {"tags": ["missing-tag"]}, expect=422)
    assert "no guests" in json.dumps(tagged_lxc)
    step("recipes: a failing step stops the run and rolls back to the snapshot; the snapshot can be deleted")

    slow = call("POST", "/api/recipes", {"name": "Smoke slow", "steps": [{"name": "Sleep", "type": "run", "run": "echo sleeping; sleep 60"}]},
                expect=201)
    s_run = call("POST", f"/api/recipes/{slow['id']}/run", {"targets": [web]})["runs"][0]
    for _ in range(30):
        if "sleeping" in call("GET", f"/api/recipe-runs/{s_run['id']}")["log"]:
            break
        time.sleep(0.5)
    call("POST", f"/api/recipe-runs/{s_run['id']}/cancel")
    assert wait_run(s_run["id"], 30)["status"] == "cancelled"
    call("POST", f"/api/recipe-runs/{s_run['id']}/cancel", expect=409)
    step("recipes: a running recipe can be cancelled")

    auto = call("POST", "/api/automations", {"name": "Nightly smoke", "kind": "recipe", "schedule": {"frequency": "daily", "hour": 4},
                                              "config": {"recipe_id": recipe["id"], "targets": [web]},
                                              "secrets": {"TOKEN": "scheduled-token"}}, expect=201)
    assert auto["secrets_set"] == ["TOKEN"] and auto["next_run_at"] and "scheduled-token" not in json.dumps(auto), auto
    call("POST", "/api/automations", {"name": "No targets", "kind": "recipe", "config": {"recipe_id": recipe["id"]}}, expect=422)
    assert call("POST", f"/api/automations/{auto['id']}/run")["ok"]
    deadline = time.time() + 90
    while time.time() < deadline:
        a = next(x for x in call("GET", "/api/automations") if x["id"] == auto["id"])
        if a["last_run_at"]:
            break
        time.sleep(1)
    assert a["last_ok"] and a["last_message"] == "1 of 1 guest OK", a
    scheduled = call("GET", f"/api/recipe-runs?connection_id={cid}&vmid=101&limit=1")[0]
    assert scheduled["automation_id"] == auto["id"] and scheduled["trigger"] == "manual", scheduled
    assert "scheduled-token" not in call("GET", f"/api/recipe-runs/{scheduled['id']}")["log"]
    step("recipes: a scheduled recipe automation keeps its secret encrypted and runs on its guests")

    # The hub's SSH key has its own purpose string: rotating the recovery key keeps it working.
    rotate = {"password": PASSWORD}
    call("POST", "/api/auth/recovery-key/rotate", {**rotate, "code": fresh_code(secret)})
    assert call("POST", f"/api/command-access/{cid}/test")["ok"]
    call("POST", f"/api/command-access/{cid}/forget-host-key")
    assert call("GET", f"/api/command-access/{cid}")["host_key_fingerprint"] is None
    assert call("POST", f"/api/command-access/{cid}/test")["host_key_fingerprint"] == t["host_key_fingerprint"]
    actions = [e["action"] for e in call("GET", "/api/audit")["entries"]]
    assert {"recipe.create", "recipe.start", "recipe.run", "recipe.failed", "recipe.cancel", "proxmox.command_access"} <= set(actions)
    step("recipes: SSH key survives key rotation, host key can be re-pinned, everything is audited")


def totp_exemption() -> None:
    """An admin can turn off the 2FA requirement for a viewer or editor, never for an admin."""
    me = call("GET", "/api/auth/me")
    assert me["totp_required"] is True, me
    call("PATCH", f"/api/users/{me['id']}", {"totp_required": False}, expect=400)
    call("POST", "/api/users", {"username": "boss", "password": PASSWORD, "role": "admin", "totp_required": False}, expect=400)

    family = call("POST", "/api/users", {"username": "family", "password": PASSWORD, "role": "viewer", "totp_required": False},
                  expect=201)
    assert family["totp_required"] is False and family["totp_enabled"] is False, family
    assert any(u["username"] == "family" and u["totp_required"] is False for u in call("GET", "/api/users"))
    fam = new_opener()
    r = call("POST", "/api/auth/login", {"username": "family", "password": PASSWORD}, via=fam)
    assert r["next"] == "done", r
    assert call("GET", "/api/auth/status", via=fam)["stage"] == "full"
    call("GET", "/api/dashboard", via=fam)
    call("GET", "/api/users", via=fam, expect=403)  # still just a viewer
    step("2FA exemption: exempt viewer signs in with only a password; admins can't be exempted")

    call("PATCH", f"/api/users/{family['id']}", {"role": "admin"}, expect=400)
    assert call("PATCH", f"/api/users/{family['id']}", {"role": "editor"})["totp_required"] is False
    actions = [(a["action"], a["target"]) for a in call("GET", "/api/audit?action=user.totp")["entries"]]
    assert ("user.totp_exempted", "family") in actions, actions
    logins = call("GET", "/api/audit?action=auth.login")["entries"]
    assert any(a["action"] == "auth.login" and (a.get("detail") or {}).get("second_step") == "exempt" for a in logins), logins[:3]

    back = call("PATCH", f"/api/users/{family['id']}", {"totp_required": True})
    assert back["totp_required"] is True, back
    call("GET", "/api/dashboard", via=fam, expect=401)  # sessions without a code end
    assert call("POST", "/api/auth/login", {"username": "family", "password": PASSWORD}, via=fam)["next"] == "enroll"
    call("GET", "/api/dashboard", via=fam, expect=401)
    assert ("user.totp_required", "family") in [(a["action"], a["target"]) for a in call("GET", "/api/audit?action=user.totp")["entries"]]
    call("DELETE", f"/api/users/{family['id']}", expect=204)
    step("2FA required again: audited, their sessions end, next sign-in asks for enrolment")


def new_opener():
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def wait_for(fn, timeout: float = 20, every: float = 0.5):
    deadline = time.time() + timeout
    while True:
        value = fn()
        if value or time.time() > deadline:
            return value
        time.sleep(every)


def wait_job(job_id: str, timeout: float = 90) -> dict:
    def finished():
        j = call("GET", f"/api/proxmox/jobs/{job_id}")
        return j if j["state"] != "running" else None

    return wait_for(finished, timeout)


def phase7(viewer, secret: str) -> None:
    """Phase 7: the gaps list."""
    # Signed-in devices: each sign-in is its own session and can be signed out alone.
    other = new_opener()
    call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD}, via=other)
    call("POST", "/api/auth/login/totp", {"code": fresh_code(secret)}, via=other, headers={"User-Agent": "Mozilla/5.0 (iPhone) Safari/1"})
    mine = call("GET", "/api/auth/sessions")
    assert sum(1 for x in mine if x["current"]) == 1 and len(mine) >= 2, mine
    theirs = next(x for x in mine if not x["current"])
    call("DELETE", "/api/auth/sessions/nope", expect=404)
    call("DELETE", f"/api/auth/sessions/{theirs['id']}", via=viewer, expect=404)
    call("DELETE", f"/api/auth/sessions/{theirs['id']}")
    call("GET", "/api/auth/me", via=other, expect=401)
    assert call("GET", "/api/auth/me")["username"] == "admin"
    step("signed-in devices listed; one device signed out on its own")

    # Heartbeat monitors: a check-in URL, down when it reports a failure or goes quiet.
    svc = call("GET", "/api/services/smoke-test")
    hb = call("POST", "/api/monitors", {"name": "nightly-job", "type": "push", "target": "push", "service_id": svc["id"],
                                        "interval_seconds": 3600, "config": {"grace_seconds": 60, "alert_after": 1, "nonce": "mine"}},
              expect=201)
    assert hb["push_path"].startswith(f"/api/hooks/push/{hb['id']}/") and hb["config"]["nonce"] != "mine", hb
    assert "push_path" not in next(m for m in call("GET", "/api/monitors", via=viewer) if m["id"] == hb["id"])
    call("GET", f"/api/hooks/push/{hb['id']}/wrongtoken", csrf=False, expect=404)
    call("GET", hb["push_path"], csrf=False)
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == hb["id"])["status"] == "up"
    call("POST", hb["push_path"] + "?status=down&msg=disk%20full", csrf=False)
    m = next(m for m in call("GET", "/api/monitors") if m["id"] == hb["id"])
    assert m["status"] == "down" and m["last_message"] == "disk full" and m["alert_state"] == "down", m
    step("heartbeat monitor: check-ins by URL, a reported failure alerts")

    # ...which opened an incident, and the recovery resolves it.
    inc = wait_for(lambda: [i for i in call("GET", f"/api/incidents?service_id={svc['id']}&state=open") if i["monitor_id"] == hb["id"]])
    assert inc and inc[0]["automatic"] and inc[0]["title"] == "nightly-job went down", inc
    call("GET", hb["push_path"], csrf=False)
    done = call("GET", f"/api/incidents?service_id={svc['id']}", via=viewer)
    assert next(i for i in done if i["id"] == inc[0]["id"])["status"] == "resolved", done
    renewed = call("POST", f"/api/monitors/{hb['id']}/push-url")
    assert renewed["push_path"] != hb["push_path"]
    call("GET", hb["push_path"], csrf=False, expect=404)
    call("POST", "/api/incidents", {"title": "x"}, via=viewer, expect=403)
    manual = call("POST", "/api/incidents", {"title": "Power cut", "severity": "down", "started_at": "2026-12-01T10:00:00Z"}, expect=201)
    upd = call("PUT", f"/api/incidents/{manual['id']}", {**{k: manual[k] for k in ("title", "severity")}, "status": "resolved",
                                                          "cause": "Storm", "resolved_at": "2026-12-01T11:30:00Z"})
    assert upd["status"] == "resolved" and upd["minutes"] == 90 and upd["cause"] == "Storm", upd
    call("PUT", f"/api/incidents/{manual['id']}", {"title": "Power cut", "status": "resolved", "resolved_at": "2026-11-01T00:00:00Z"},
         expect=400)
    step("incidents: opened and resolved by the monitor; logged, explained and resolved by hand")

    # Recurring maintenance windows silence one service (or the hub) while they're open.
    now = time.gmtime(time.time() - 300)
    window = {"name": "Sunday backups", "days": list(range(7)), "start": f"{now.tm_hour:02d}:{now.tm_min:02d}", "minutes": 60,
              "timezone": "UTC", "service_ids": [svc["id"]]}
    call("PUT", "/api/maintenance/windows", {"windows": [window]}, via=viewer, expect=403)
    call("PUT", "/api/maintenance/windows", {"windows": [{**window, "timezone": "Mars/Base"}]}, expect=400)
    saved = call("PUT", "/api/maintenance/windows", {"windows": [window]})["windows"]
    assert saved[0]["open"] and saved[0]["id"], saved
    assert call("GET", "/api/maintenance", via=viewer)["windows"][0]["name"] == "Sunday backups"
    quiet = call("POST", "/api/monitors", {"name": "in-window", "type": "tcp", "target": "127.0.0.1:1", "service_id": svc["id"],
                                           "timeout_seconds": 2, "interval_seconds": 3600, "config": {"alert_after": 1}}, expect=201)
    assert call("POST", f"/api/monitors/{quiet['id']}/run")["status"] == "down"
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == quiet["id"])["alert_state"] is None
    call("PUT", "/api/maintenance/windows", {"windows": []})
    call("POST", f"/api/monitors/{quiet['id']}/run")
    assert next(m for m in call("GET", "/api/monitors") if m["id"] == quiet["id"])["alert_state"] == "down"
    call("DELETE", f"/api/monitors/{quiet['id']}", expect=204)
    step("recurring maintenance window: open now, holds the service's alerts; they flow again after")

    # Personal notification channels: only what the role may see, filtered by service.
    types = call("GET", "/api/notifications/types", via=viewer)
    assert "security" not in types["allowed_events"] and "monitor.down" in types["allowed_events"], types
    hook = SINK or "http://127.0.0.1:9/hook"
    call("POST", "/api/notifications/mine", {"name": "mine", "type": "webhook", "config": {"url": hook}, "events": ["security"]},
         via=viewer, expect=403)
    mine_ch = call("POST", "/api/notifications/mine", {"name": "mine", "type": "webhook", "config": {"url": hook},
                                                        "events": ["monitor.down", "incident"], "service_ids": [svc["id"]],
                                                        "quiet": {"enabled": True, "start": "00:00", "end": "00:00", "urgent": False}},
                   via=viewer, expect=201)
    assert mine_ch["personal"] and mine_ch["in_quiet_hours"], mine_ch
    assert all(c["id"] != mine_ch["id"] for c in call("GET", "/api/notifications/channels"))
    call("PUT", f"/api/notifications/mine/{mine_ch['id']}", {"name": "x", "type": "webhook"}, expect=404)  # not the admin's
    call("POST", "/api/notifications/channels", {"name": "phone", "type": "webpush", "config": {"subscription": "{}"}}, expect=400)
    assert len(call("GET", "/api/notifications/push-key", via=viewer)["public_key"]) > 80
    call("POST", "/api/incidents", {"title": "Held for later", "service_id": svc["id"]}, expect=201)
    held = wait_for(lambda: call("GET", f"/api/notifications/mine/{mine_ch['id']}/deliveries", via=viewer)["held"])
    assert held == 1, held  # quiet all day: held, not sent
    call("DELETE", f"/api/notifications/mine/{mine_ch['id']}", via=viewer, expect=204)
    step("personal channels: role-limited events, service filter, quiet hours hold events; web push key")

    # Vault: hygiene report and Bitwarden import.
    for name, pw in (("router", "same-password-123"), ("nas", "same-password-123"), ("printer", "admin")):
        call("POST", "/api/vault", {"type": "password", "name": name, "secret": pw}, expect=201)
    h = call("GET", "/api/vault/hygiene")
    assert any({"router", "nas"} <= {r["name"] for r in group} for group in h["reused"]), h["reused"]
    assert any(w["name"] == "printer" and "common" in w["reason"] for w in h["weak"]), h["weak"]
    call("GET", "/api/vault/hygiene", via=viewer, expect=403)
    export = {"encrypted": False, "folders": [{"id": "f1", "name": "Smoke Test"}], "items": [
        {"type": 1, "name": "Admin UI", "folderId": "f1", "login": {"username": "root", "password": "Imp0rted!pass", "totp": "JBSWY3DPEHPK3PXP",
                                                                      "uris": [{"uri": "https://web.example"}]}},
        {"type": 2, "name": "Wi-Fi", "notes": "ssid: home"},
    ]}
    preview = call("POST", "/api/vault/import", {"data": export})
    assert preview["created"] == 0 and preview["new"] == 3, preview
    assert next(i for i in preview["items"] if i["name"] == "Admin UI")["service"]["name"] == "Smoke Test", preview
    done = call("POST", "/api/vault/import", {"data": export, "apply": True})
    assert done["created"] == 3, done
    assert call("POST", "/api/vault/import", {"data": export, "apply": True})["created"] == 0  # already there
    call("POST", "/api/vault/import", {"data": {"encrypted": True, "items": []}}, expect=400)
    item = next(i for i in call("GET", "/api/vault?q=Admin%20UI") if i["type"] == "password")
    assert call("POST", f"/api/vault/{item['id']}/reveal")["secret"] == "Imp0rted!pass"
    step("vault: reused and weak passwords found; Bitwarden export previewed, imported once, placed by folder")

    # Hardware records.
    server = call("POST", "/api/assets", {"name": "PVE node", "kind": "server", "serial": "ABC123", "warranty_until": "2099-01-01"},
                  expect=201)
    drive = call("POST", "/api/assets", {"name": "Exos 2TB", "kind": "drive", "parent_id": server["id"]}, expect=201)
    call("PUT", f"/api/assets/{server['id']}", {"name": "PVE node", "kind": "server", "parent_id": drive["id"]}, expect=400)
    call("POST", "/api/assets", {"name": "x"}, via=viewer, expect=403)
    assert {a["name"] for a in call("GET", "/api/assets", via=viewer)} >= {"PVE node", "Exos 2TB"}
    step("hardware: machines and the drives inside them, no loops")

    # Wall displays: paired by an admin with password + 2FA, then status only.
    display = new_opener()
    pair = call("POST", "/api/display/pair/start", via=display)
    assert call("POST", "/api/display/pair/poll", {"code": pair["code"], "poll": pair["poll"]}, via=display)["paired"] is False
    call("GET", "/api/display/board", via=display, expect=401)
    call("POST", "/api/display/pair/approve", {"pair_code": pair["code"], "name": "Hall", "password": PASSWORD, "code": "000000"},
         expect=400)
    call("POST", "/api/display/pair/approve", {"pair_code": "ZZZZ-ZZZZ", "name": "Hall", "password": PASSWORD, "code": "000000"},
         expect=404)
    call("POST", "/api/display/pair/approve", {"pair_code": pair["code"], "name": "Hall", "password": PASSWORD,
                                               "code": fresh_code(secret)})
    assert call("POST", "/api/display/pair/poll", {"code": pair["code"], "poll": pair["poll"]}, via=display)["paired"] is True
    board = call("GET", "/api/display/board", via=display)
    smoke = next(x for x in board["services"] if x["slug"] == "smoke-test")
    assert "url" not in smoke and "ip" not in smoke and smoke["monitors"], smoke
    call("GET", "/api/dashboard", via=display, expect=401)
    dev = next(d for d in call("GET", "/api/display/devices") if d["name"] == "Hall")
    call("DELETE", f"/api/display/devices/{dev['id']}", expect=204)
    call("GET", "/api/display/board", via=display, expect=401)
    step("wall display: paired with password + 2FA, sees states only, removed at once")

    # Container image updates and discovery work with nothing to find.
    res = call("POST", "/api/updates/images/check")["result"]
    assert "sources" in res and call("GET", "/api/updates/images")["result"]["checked_at"], res
    call("GET", "/api/updates/images", via=viewer, expect=403)
    assert call("GET", "/api/network/proxy-hosts", via=viewer)["sources"] == []
    call("POST", "/api/network/scan", {"ip": "8.8.8.8"}, expect=400)
    assert any(p["port"] == 8000 for p in call("POST", "/api/network/scan", {"ip": "127.0.0.1"})["open"]) or BASE.endswith(":8080")
    for path in ("/updates", "/hardware", "/status/incidents", "/display", "/network/discover", "/network/proxy"):
        if BASE.endswith(":8000"):  # straight at uvicorn: no web container serving pages
            break
        assert b'<div id="root">' in call("GET", path, csrf=False), path
    step("image update check, reverse-proxy cross-check and port scan answer; new pages are served")

    if RECIPES:
        phase7_proxmox(viewer)


def phase7_proxmox(viewer) -> None:
    conn = call("POST", "/api/proxmox/connections", {"name": "health-pve", "base_url": PVE_URL, "token_id": "root@pam!hub",
                                                    "secret": "x", "verify_tls": False}, expect=201)
    cid = conn["id"]
    cov = call("GET", f"/api/proxmox/{cid}/backup-coverage", via=viewer)
    states = {g["vmid"]: g["state"] for g in cov["guests"]}
    assert states[101] == "ok" and states[102] == "stale" and states[201] == "never", states
    assert cov["failed"] and cov["failed"][0]["vmid"] == "102" and cov["jobs"][0]["id"] == "backup-weekly", cov
    nodes = call("GET", f"/api/proxmox/{cid}/nodes", via=viewer)
    assert nodes[0]["cpu_model"].startswith("Intel") and any("enterprise" in w for w in nodes[0]["warnings"]), nodes
    disks = call("GET", f"/api/proxmox/{cid}/pve/disks", via=viewer)
    assert disks["pools"][0]["used_percent"] == 85.0 and "85% full" in disks["pools"][0]["problems"][0], disks
    assert disks["disks"][1]["wearout"] == 97 and not disks["disks"][1]["problems"], disks
    call("GET", f"/api/proxmox/{cid}/pve/updates", via=viewer, expect=403)
    upd = call("GET", f"/api/proxmox/{cid}/pve/updates")
    assert upd["source"] == "api" and upd["packages"][0]["package"] == "pve-manager", upd
    step("Proxmox health: backup coverage, failed backups, node overview with repo warnings, ZFS fill, updates")

    call("PATCH", f"/api/proxmox/{cid}/pve/lxc/101/meta", {"tags": ["Bad Tag"]}, expect=400)
    call("PATCH", f"/api/proxmox/{cid}/pve/lxc/101/meta", {"tags": ["docker"]}, via=viewer, expect=403)
    call("PATCH", f"/api/proxmox/{cid}/pve/lxc/101/meta", {"tags": ["debian", "docker", "web"], "description": "Front door"})
    hist = call("GET", f"/api/proxmox/{cid}/pve/lxc/101/config-history", via=viewer)
    assert hist[0]["config"]["tags"] == "debian;docker;web" and hist[0]["config"]["description"] == "Front door", hist
    call("PATCH", f"/api/proxmox/{cid}/pve/lxc/101/meta", {"description": ""})
    hist = call("GET", f"/api/proxmox/{cid}/pve/lxc/101/config-history")
    assert len(hist) >= 2 and "description" not in hist[0]["config"], hist
    step("guest notes and tags edited; config history keeps each version")

    opts = call("GET", f"/api/proxmox/{cid}/pve/create-options")
    assert opts["templates"][0]["volid"].startswith("local:vztmpl/") and opts["bridges"] == ["vmbr0"], opts
    call("GET", f"/api/proxmox/{cid}/pve/create-options", via=viewer, expect=403)
    base = {"hostname": "fresh", "template": opts["templates"][0]["volid"], "storage": "local-zfs", "update": False, "tools": False,
            "ip": "10.0.0.50/24", "gateway": "10.0.0.1", "tags": ["new"], "service_port": 8080}
    call("POST", f"/api/proxmox/{cid}/pve/lxc", base, expect=400)  # no password or key
    call("POST", f"/api/proxmox/{cid}/pve/lxc", {**base, "password": "hunter22", "ip": "10.0.0.50"}, expect=400)
    job = call("POST", f"/api/proxmox/{cid}/pve/lxc", {**base, "password": "hunter22"}, expect=202)
    job = wait_job(job["id"])
    assert job and job["state"] == "ok", job
    made = call("GET", f"/api/services/{job['service_slug']}")
    assert made["proxmox"]["vmid"] == job["vmid"] and made["ip"] == "10.0.0.50" and made["url"] == "http://10.0.0.50:8080", made
    assert any(a["action"] == "proxmox.create" for a in call("GET", "/api/audit?action=proxmox.create")["entries"])
    step("new container: created from a template, started, with its service page")

    found = call("GET", "/api/network/discover")
    ours = [g for g in found["guests"] if g["connection_id"] == cid]  # the recipes section's connection sees the same mock
    assert any(g["vmid"] == 201 for g in ours) and all(g["vmid"] != job["vmid"] for g in ours), found
    call("POST", "/api/proxmox/stacks", {"connection_id": cid, "node": "pve", "kind": "lxc", "vmid": 101, "name": "web",
                                         "compose": "not: [valid"}, expect=400)
    call("POST", "/api/proxmox/stacks", {"connection_id": cid, "node": "pve", "kind": "lxc", "vmid": 101, "name": "web",
                                         "compose": "version: '3'\nfoo: bar\n"}, expect=400)
    setup = call("POST", "/api/recipes", {"name": "Smoke new guest", "steps": [{"name": "Hi", "type": "run", "run": "echo hi"}]},
                 expect=201)
    rule = call("POST", "/api/automations", {"name": "set up new docker CTs", "kind": "recipe_on_new",
                                             "config": {"recipe_id": setup["id"], "tags": ["docker"]}}, expect=201)
    assert rule["kind"] == "recipe_on_new"
    call("DELETE", f"/api/automations/{rule['id']}", expect=204)
    call("DELETE", f"/api/recipes/{setup['id']}", expect=204)
    call("DELETE", f"/api/proxmox/connections/{cid}", expect=204)
    step("discovery lists unlinked guests; stack files are checked; new-guest recipe rule saved")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
