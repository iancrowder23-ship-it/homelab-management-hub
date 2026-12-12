"""Seed a fresh hub with demo data for the Playwright visual checks and README screenshots.

    python scripts/visual_seed.py http://127.0.0.1:8080 frontend/e2e/.auth/state.json

Runs the first-visit setup (admin + TOTP) on a stack with an empty database, adds a few groups,
services, monitors (one of them down), docs, vault items and bookmarks, and saves the signed-in
session as a Playwright storage state. Reuses the helpers in smoke_test.py.
"""

import json
import os
import sys

import pyotp

sys.path.insert(0, os.path.dirname(__file__))
import smoke_test as st  # noqa: E402  (reads the base URL from argv like the smoke test)
from smoke_test import PASSWORD, call, fresh_code  # noqa: E402

OUT = sys.argv[2] if len(sys.argv) > 2 else "frontend/e2e/.auth/state.json"

SERVICES = [
    # (group index, name, icon, url, description, tags). No icons: the hub detects the logos.
    (0, "Jellyfin", None, "http://jellyfin.lan:8096", "Movies, shows and music for the family", ["media"]),
    (0, "Sonarr", None, "http://sonarr.lan:8989", "TV series downloads", ["media", "arr"]),
    (0, "Radarr", None, "http://radarr.lan:7878", "Movie downloads", ["media", "arr"]),
    (0, "Immich", None, "http://photos.lan:2283", "Photo and video backup from everyone's phones", ["photos"]),
    (1, "Pi-hole", None, "http://pihole.lan/admin", "Network-wide ad blocking and local DNS", ["dns", "network"]),
    (1, "Home Assistant", None, "http://ha.lan:8123", "Lights, heating and the garage door", ["home"]),
    (1, "Uptime Kuma", None, "http://kuma.lan:3001", "External status checks", ["monitoring"]),
    (1, "A service with a really long name that has to be truncated", None, "http://long.lan",
     "And an equally long description that keeps going well past the edge of any card", []),
]

RUNBOOK = """# Runbook

Jellyfin runs in an LXC on **pve1** with the media library on the NAS (`/mnt/media`).

## Restart

1. Open the console from the *Infrastructure* tab.
2. `systemctl restart jellyfin`

| Port | Use |
|------|-----|
| 8096 | Web UI |
| 1900 | DLNA |

See also [[Sonarr]].
"""


def main() -> None:
    st.wait_for_health()
    status = call("GET", "/api/auth/status")
    if not status["setup_required"]:
        raise SystemExit("visual_seed.py needs a fresh stack (empty database)")
    call("POST", "/api/auth/setup", {"username": "admin", "password": PASSWORD})
    secret = call("POST", "/api/auth/totp/setup")["secret"]
    call("POST", "/api/auth/totp/enable", {"code": fresh_code(secret)})

    dash = call("GET", "/api/dashboard")
    groups = [g["id"] for g in dash["groups"]]
    made = {}
    for gi, name, icon, url, desc, tags in SERVICES:
        made[name] = call("POST", "/api/services", {
            "name": name, "icon": icon, "url": url, "description": desc, "tags": tags,
            "group_id": groups[gi % len(groups)], "ip": f"192.168.1.{20 + len(made)}",
        }, expect=201)

    # Monitors: the hub's own web container is up; one target that never answers is down.
    up = call("POST", "/api/monitors", {"name": "Web UI", "type": "http", "target": "http://web/", "service_id": made["Jellyfin"]["id"]}, expect=201)
    call("POST", f"/api/monitors/{up['id']}/run")
    for n in ("Sonarr", "Radarr", "Pi-hole"):
        m = call("POST", "/api/monitors", {"name": f"{n} DB", "type": "tcp", "target": "db:5432", "service_id": made[n]["id"]}, expect=201)
        call("POST", f"/api/monitors/{m['id']}/run")
    down = call("POST", "/api/monitors", {"name": "Home Assistant", "type": "tcp", "target": "127.0.0.1:1", "timeout_seconds": 2,
                                          "service_id": made["Home Assistant"]["id"]}, expect=201)
    call("POST", f"/api/monitors/{down['id']}/run")

    call("POST", f"/api/services/{made['Jellyfin']['id']}/docs", {"title": "Runbook", "content": RUNBOOK}, expect=201)
    call("POST", f"/api/services/{made['Jellyfin']['id']}/vault",
         {"type": "password", "name": "Admin login", "username": "admin", "secret": "not-a-real-password"}, expect=201)
    call("POST", f"/api/services/{made['Pi-hole']['id']}/vault", {"type": "totp", "name": "Pi-hole 2FA", "secret": pyotp.random_base32()}, expect=201)
    # A library doc and a shared password tagged "media": both show on every media service too.
    media_doc = call("POST", "/api/documents", {"title": "Media stack", "tags": ["media"],
                                                 "content": "# Media stack\n\nShared notes for every media service."}, expect=201)
    nas = call("POST", "/api/vault", {"type": "password", "name": "NAS media share", "username": "media",
                                      "secret": "not-a-real-password-2", "tags": ["media"]}, expect=201)
    call("PUT", f"/api/docs/{media_doc['id']}/vault", {"vault_ids": [nas["id"]]})
    for cat, name, url in [("Homelab", "Proxmox docs", "https://pve.proxmox.com/wiki/Main_Page"),
                           ("Homelab", "Tailscale admin", "https://login.tailscale.com/admin"),
                           ("Daily", "Weather", "https://weather.gov")]:
        call("POST", "/api/bookmarks", {"category": cat, "name": name, "url": url}, expect=201)
    call("PUT", "/api/me/preferences", {"pinned": [made["Jellyfin"]["id"], made["Home Assistant"]["id"]]})

    cookies = [{
        "name": c.name, "value": c.value, "domain": c.domain.lstrip("."), "path": c.path,
        "expires": c.expires or -1, "httpOnly": True, "secure": bool(c.secure), "sameSite": "Lax",
    } for c in st.jar]
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump({"cookies": cookies, "origins": []}, f)
    print(f"seeded {len(made)} services; session saved to {OUT}")


if __name__ == "__main__":
    main()
