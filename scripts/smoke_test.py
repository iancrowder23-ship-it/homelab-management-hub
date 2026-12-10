"""End-to-end smoke test against a running stack (used by CI).

    pip install pyotp && python scripts/smoke_test.py [base_url]

Walks the first-visit flow (recovery key, admin, 2FA) and touches every major API:
services, preferences, app routes, docs, vault, monitors, widgets, search, Proxmox, CSRF guard,
and service sites (links, dependencies, maintenance, uptime, activity, templates, viewer access).
"""

import base64
import http.cookiejar
import json
import os
import sys
import time
import urllib.error
import urllib.request

import pyotp

# Optional URL that accepts webhook POSTs (reachable from the api container). Without one,
# deliveries are expected to fail, which still proves they were attempted and recorded.
SINK = os.environ.get("SMOKE_WEBHOOK_SINK")
BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080").rstrip("/")
jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


def call(method: str, path: str, body=None, csrf: bool = True, expect: int = 200, via=None):
    """``via`` is another signed-in opener (e.g. a viewer's); the admin's by default."""
    data = json.dumps(body).encode() if body is not None else (b"{}" if method != "GET" else None)
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if csrf:
        req.add_header("X-Requested-With", "homelab-hub")
    try:
        with (via or opener).open(req, timeout=30) as r:
            status, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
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
    step("preferences: pinned, collapsed groups, view and sort saved per user; bad values rejected")

    # New app routes, and the old ones that now redirect in the app, all serve the SPA.
    for path in ("/services", "/services/smoke-test", "/services/smoke-test/docs?doc=1", "/status", "/vault",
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
    assert any(a["action"] == "vault.reveal" for a in call("GET", "/api/audit"))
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
    assert any(a["action"] == "backup.restore" for a in call("GET", "/api/audit"))
    step("restore from a backup made with the old recovery key re-encrypts its secrets")

    service_sites()

    call("POST", "/api/auth/logout")
    call("GET", "/api/dashboard", expect=401)
    assert call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD})["next"] == "totp"
    step("logout, password step asks for TOTP")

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


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
