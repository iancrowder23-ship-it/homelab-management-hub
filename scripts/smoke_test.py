"""End-to-end smoke test against a running stack (used by CI).

    pip install pyotp && python scripts/smoke_test.py [base_url]

Walks the first-visit flow (recovery key, admin, 2FA) and touches every major API:
services, preferences, app routes, docs, vault, monitors, widgets, search, Proxmox, CSRF guard.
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


def call(method: str, path: str, body=None, csrf: bool = True, expect: int = 200):
    data = json.dumps(body).encode() if body is not None else (b"{}" if method != "GET" else None)
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if csrf:
        req.add_header("X-Requested-With", "homelab-hub")
    try:
        with opener.open(req, timeout=30) as r:
            status, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
    if status != expect:
        raise AssertionError(f"{method} {path}: expected {expect}, got {status}: {raw[:500]!r}")
    return json.loads(raw) if raw and raw[:1] in (b"{", b"[") else raw


PASSWORD = "correct-horse-battery"
_last_step = [0]


def fresh_code(secret: str) -> str:
    """A TOTP code from a newer time step than the last one used (the hub rejects replays)."""
    while True:
        now = time.time()
        for s in (int(now // 30), int(now // 30) + 1):  # the hub allows one step of clock drift
            if s > _last_step[0]:
                _last_step[0] = s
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

    call("POST", "/api/auth/logout")
    call("GET", "/api/dashboard", expect=401)
    assert call("POST", "/api/auth/login", {"username": "admin", "password": PASSWORD})["next"] == "totp"
    step("logout, password step asks for TOTP")

    print("Smoke test passed")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
