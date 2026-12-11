"""Finding things the hub doesn't know about yet, for the Network page:

* Reverse proxy: every Nginx Proxy Manager widget's proxy hosts, matched to services by domain or
  by forward address and port, with their certificate's expiry. Hosts without a service and
  services whose address no proxy host forwards to are listed so either can be fixed.
* Discover: Proxmox guests that no service links to, with their addresses, and an on-demand scan
  of a guest's well-known ports to suggest what runs there.
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
from datetime import UTC, datetime
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select

from ..crypto import decrypt_json
from ..db import SessionLocal
from ..deps import require_role
from ..models import Service, Widget
from ..proxmox import cluster_resources, load_all_conns
from ..widgets.engine import WidgetError, fetch_json
from ..widgets.registry import REGISTRY

router = APIRouter(prefix="/network", tags=["network"])


def _hosts_of(s: Service) -> set[str]:
    out = set()
    for u in [s.url] + [link.get("url") for link in s.links or []]:
        if u:
            host = (urlparse(u if "://" in u else f"http://{u}").hostname or "").lower()
            if host:
                out.add(host)
    if s.host:
        out.add(s.host.lower())
    return out


def _addr_ports(s: Service) -> set[tuple[str, int]]:
    addrs = {a.lower() for a in (s.ip, s.host) if a}
    ports = {int(p["port"]) for p in s.ports or [] if str(p.get("port", "")).isdigit()}
    for u in [s.url] + [link.get("url") for link in s.links or []]:
        if u:
            p = urlparse(u if "://" in u else f"http://{u}")
            with contextlib.suppress(ValueError):
                if p.hostname and p.port:
                    addrs.add(p.hostname.lower())
                    ports.add(p.port)
    return {(a, p) for a in addrs for p in ports}


def _npm_widgets() -> tuple[list[dict], list[dict]]:
    with SessionLocal() as db:
        services = list(db.scalars(select(Service).order_by(Service.name)))
        by_id = {s.id: s for s in services}
        widgets = []
        for w in db.scalars(select(Widget).where(Widget.type == "npm")):
            cfg = {**(w.config or {}), **(decrypt_json(w.secret_config_enc, "widget", {}) or {})}
            if not cfg.get("url") and w.service_id and by_id.get(w.service_id):
                cfg["url"] = by_id[w.service_id].url
            widgets.append({"id": w.id, "title": w.title or "Nginx Proxy Manager", "cfg": cfg,
                            "service": by_id[w.service_id].name if w.service_id in by_id else None})
        svc = [{"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon, "hosts": _hosts_of(s), "addr_ports": _addr_ports(s),
                "has_address": bool(s.ip or s.host or s.url)} for s in services]
        return widgets, svc


def _expiry(cert: dict | None) -> tuple[str | None, int | None]:
    exp = (cert or {}).get("expires_on")
    if not exp:
        return None, None
    try:
        when = datetime.fromisoformat(str(exp).replace(" ", "T").replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        return when.isoformat(), (when - datetime.now(UTC)).days
    except ValueError:
        return str(exp), None


@router.get("/proxy-hosts")
async def proxy_hosts(_=Depends(require_role("viewer"))):
    widgets, services = await run_in_threadpool(_npm_widgets)
    sources, hosts = [], []
    for w in widgets:
        try:
            rows = await fetch_json(REGISTRY["npm"], w["cfg"], "/api/nginx/proxy-hosts?expand=certificate")
            sources.append({"widget_id": w["id"], "title": w["title"], "service": w["service"], "error": None, "count": len(rows or [])})
        except (WidgetError, Exception) as exc:  # noqa: BLE001 - shown on the page
            sources.append({"widget_id": w["id"], "title": w["title"], "service": w["service"], "error": str(exc) or exc.__class__.__name__,
                            "count": 0})
            continue
        for h in rows or []:
            domains = [d.lower() for d in h.get("domain_names") or []]
            fwd = (str(h.get("forward_host") or "").lower(), int(h.get("forward_port") or 0))
            matched = [s for s in services if set(domains) & s["hosts"]] or [s for s in services if fwd in s["addr_ports"]]
            expires, days = _expiry(h.get("certificate"))
            hosts.append({
                "id": h.get("id"), "widget_id": w["id"], "domains": domains, "enabled": bool(h.get("enabled", True)),
                "forward": f"{h.get('forward_scheme') or 'http'}://{fwd[0]}:{fwd[1]}", "forward_host": fwd[0], "forward_port": fwd[1],
                "ssl": bool(h.get("certificate_id")), "ssl_forced": bool(h.get("ssl_forced")),
                "certificate": ((h.get("certificate") or {}).get("nice_name") if h.get("certificate") else None),
                "cert_expires": expires, "cert_days_left": days,
                "services": [{"id": s["id"], "name": s["name"], "slug": s["slug"], "icon": s["icon"]} for s in matched],
            })
    proxied = {s["id"] for h in hosts for s in h["services"]}
    unproxied = [{"id": s["id"], "name": s["name"], "slug": s["slug"], "icon": s["icon"]}
                 for s in services if s["id"] not in proxied and s["has_address"]]
    hosts.sort(key=lambda h: (bool(h["services"]), h["domains"][0] if h["domains"] else ""))
    return {"sources": sources, "hosts": hosts, "services_without_proxy": unproxied if widgets else []}


# --- unlinked guests and port scans ----------------------------------------------------------------

# Well-known homelab ports and what usually answers there (first match wins for the suggestion).
PORTS: list[tuple[int, str, str | None]] = [
    (8006, "Proxmox VE", "proxmox"), (8007, "Proxmox Backup Server", "pbs"), (32400, "Plex", "plex"),
    (8096, "Jellyfin", "jellyfin"), (8920, "Jellyfin (HTTPS)", "jellyfin"), (5055, "Overseerr / Jellyseerr", "jellyseerr"),
    (8989, "Sonarr", "sonarr"), (7878, "Radarr", "radarr"), (8686, "Lidarr", "lidarr"), (8787, "Readarr", "readarr"),
    (9696, "Prowlarr", "prowlarr"), (6767, "Bazarr", "bazarr"), (8191, "FlareSolverr", "flaresolverr"),
    (8181, "Tautulli", "tautulli"), (8080, "qBittorrent / web app", "qbittorrent"), (9091, "Transmission", "transmission"),
    (8081, "MeTube / web app", "metube"), (81, "Nginx Proxy Manager (admin)", "npm"), (9443, "Portainer", "portainer"),
    (9000, "Portainer (HTTP) / web app", "portainer"), (8123, "Home Assistant", "homeassistant"), (3000, "Grafana / web app", None),
    (9090, "Prometheus", "prometheus"), (9100, "Node exporter", None), (3001, "Uptime Kuma", "uptimekuma"),
    (2283, "Immich", "immich"), (8000, "Paperless-ngx / web app", "paperless"), (8384, "Syncthing", "syncthing"),
    (11443, "UniFi OS Server", "unifi"), (8443, "UniFi Network", "unifi"), (5000, "Web app", None), (61208, "Glances", "glances"),
    (8384, "Syncthing", "syncthing"), (6875, "BookStack", None), (2342, "PhotoPrism", None), (8200, "Duplicati", None),
    (9925, "Mealie", None), (8088, "Wallos / web app", "wallos"), (5006, "Actual Budget", "actual"), (8222, "Vaultwarden", "vaultwarden"),
    (25565, "Minecraft", None), (9987, "TeamSpeak (voice, UDP)", None), (10011, "TeamSpeak query", None), (8443, "Web app (HTTPS)", None),
    (80, "Web server", None), (443, "Web server (HTTPS)", None), (53, "DNS (Pi-hole, AdGuard…)", "pihole"), (22, "SSH", None),
]


async def _open(ip: str, port: int, timeout: float = 0.6) -> bool:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout)
    except (OSError, TimeoutError):
        return False
    writer.close()
    with contextlib.suppress(OSError):
        await writer.wait_closed()
    return True


@router.get("/discover")
async def discover(_=Depends(require_role("editor"))):
    """Proxmox guests that no service links to (templates left out), with their addresses."""
    from .proxmox import guest_addresses

    conns = await run_in_threadpool(load_all_conns)
    resources = await asyncio.gather(*(cluster_resources(c) for c in conns))

    def linked():
        with SessionLocal() as db:
            return {(s.proxmox_connection_id, s.proxmox_vmid) for s in db.scalars(select(Service).where(Service.proxmox_vmid.is_not(None)))}

    have = await run_in_threadpool(linked)
    out, errors = [], []
    for res in resources:
        if res.get("error"):
            errors.append(f"{res['name']}: {res['error']}")
        for g in res["guests"]:
            if g.get("template") or (res["id"], int(g["vmid"])) in have:
                continue
            out.append({"connection_id": res["id"], "connection": res["name"], "node": g["node"], "kind": g["type"],
                        "vmid": int(g["vmid"]), "name": g.get("name") or str(g["vmid"]), "status": g.get("status"),
                        "tags": [t for t in (g.get("tags") or "").replace(",", ";").split(";") if t]})

    async def addr(g: dict) -> None:
        if g["status"] != "running":
            g["ips"] = []
            return
        res = await guest_addresses(g["connection_id"], g["node"], g["kind"], g["vmid"], None)  # type: ignore[arg-type]
        g["ips"] = [ip for i in res.get("interfaces") or [] for ip in i.get("ips") or [] if ":" not in ip]
        g["address_error"] = res.get("error")

    await asyncio.gather(*(addr(g) for g in out))
    out.sort(key=lambda g: (g["status"] != "running", g["vmid"]))
    return {"guests": out, "errors": errors}


class ScanIn(BaseModel):
    ip: str = Field(max_length=64)


@router.post("/scan")
async def scan(body: ScanIn, _=Depends(require_role("editor"))):
    """Try the well-known ports on one private address and say what probably runs there."""
    try:
        ip = ipaddress.ip_address(body.ip)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "that isn't an IP address") from exc
    if not (ip.is_private or ip.is_loopback) or ip.is_multicast:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "only addresses on your own network can be scanned")
    ports = sorted({p for p, _, _ in PORTS})
    found = await asyncio.gather(*(_open(str(ip), p) for p in ports))
    open_ports = [p for p, ok in zip(ports, found, strict=True) if ok]
    labels = {}
    for p, label, widget in PORTS:
        labels.setdefault(p, (label, widget))
    rows = [{"port": p, "label": labels[p][0], "widget": labels[p][1]} for p in open_ports]
    best = next((r for r in rows if r["widget"] and r["port"] not in (22, 53, 80, 443, 9100)), None) or \
        next((r for r in rows if r["port"] not in (22, 9100)), None)
    return {"ip": str(ip), "open": rows, "suggestion": best}
