"""Network inventory, certificates and domains, Wake-on-LAN and Docker containers (Phase 5)."""

from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from collections import defaultdict
from datetime import UTC, date, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from ..audit import audit
from ..crypto import decrypt_json
from ..db import SessionLocal, get_db
from ..deps import get_current_user, require_role
from ..models import Monitor, Service, ServiceGroup, User, Widget
from ..proxmox import ProxmoxError
from ..widgets.engine import WidgetError, fetch_json
from ..widgets.registry import REGISTRY
from .services import own_status

router = APIRouter(tags=["network"])

EXPIRY_RE = re.compile(r"expires in (-?\d+) days \((\d{4}-\d{2}-\d{2})\)")
CONTAINER_WIDGETS = ("docker", "portainer_containers")


# --- inventory ------------------------------------------------------------------------


def _address(s: Service) -> str | None:
    return (s.ip or s.host or "").strip().lower() or None


def inventory(db: Session) -> list[dict]:
    services = list(db.scalars(select(Service).options(selectinload(Service.monitors)).order_by(Service.name)))
    groups = {g.id: g.name for g in db.scalars(select(ServiceGroup))}
    by_addr: dict[str, list[Service]] = defaultdict(list)
    by_mac: dict[str, list[Service]] = defaultdict(list)
    for s in services:
        if addr := _address(s):
            by_addr[addr].append(s)
        if s.mac:
            by_mac[s.mac].append(s)
    rows = []
    for s in services:
        addr = _address(s)
        shared = [o.name for o in by_addr.get(addr, []) if o.id != s.id] if addr else []
        clashes = []
        if addr:
            mine = {(p.get("port"), p.get("protocol", "tcp")) for p in s.ports or []}
            for o in by_addr[addr]:
                if o.id == s.id:
                    continue
                for p in o.ports or []:
                    key = (p.get("port"), p.get("protocol", "tcp"))
                    if key in mine:
                        clashes.append({"port": key[0], "protocol": key[1], "service": o.name})
        rows.append({
            "id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon, "group": groups.get(s.group_id),
            "host": s.host, "ip": s.ip, "ports": s.ports or [], "mac": s.mac, "url": s.url,
            "proxmox": ({"connection_id": s.proxmox_connection_id, "node": s.proxmox_node, "kind": s.proxmox_kind,
                         "vmid": s.proxmox_vmid} if s.proxmox_connection_id and s.proxmox_vmid else None),
            "status": own_status(s),
            "shared_with": shared,
            "port_clashes": clashes,
            "mac_clash": [o.name for o in by_mac.get(s.mac, []) if o.id != s.id] if s.mac else [],
        })
    return rows


@router.get("/network/inventory")
def get_inventory(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Every service's host, IP, ports and MAC. Services on the same address share it
    (normal for Docker hosts); the same port and protocol twice on one address is a clash."""
    rows = inventory(db)
    return {
        "services": rows,
        "summary": {
            "services": len(rows),
            "with_address": sum(1 for r in rows if r["ip"] or r["host"]),
            "addresses": len({(r["ip"] or r["host"] or "").lower() for r in rows if r["ip"] or r["host"]}),
            "port_clashes": sum(len(r["port_clashes"]) for r in rows) // 2,
        },
    }


class FillIn(BaseModel):
    apply: bool = False


def _first_ipv4(ips: list[str]) -> str | None:
    for ip in ips:
        try:
            if ipaddress.ip_address(ip).version == 4:
                return ip
        except ValueError:
            continue
    return ips[0] if ips else None


async def _proxmox_suggestions(services: list[Service]) -> tuple[list[dict], list[str]]:
    from .proxmox import guest_addresses  # the same lookup "Create service from this guest" uses

    out, errors = [], []
    linked = [s for s in services if s.proxmox_connection_id and s.proxmox_vmid and s.proxmox_node and not s.ip]

    async def one(s: Service):
        try:
            res = await guest_addresses(s.proxmox_connection_id, s.proxmox_node, s.proxmox_kind, s.proxmox_vmid)
        except (ProxmoxError, HTTPException, OSError) as exc:
            errors.append(f"{s.name}: {getattr(exc, 'detail', None) or exc}")
            return
        if res.get("error"):
            errors.append(f"{s.name}: {res['error']}")
        ip = _first_ipv4([ip for i in res.get("interfaces", []) for ip in i["ips"]])
        if ip:
            out.append({"service_id": s.id, "name": s.name, "field": "ip", "value": ip, "source": "Proxmox"})

    await asyncio.gather(*(one(s) for s in linked))
    return out, errors


def _unifi_widgets() -> list[tuple[dict, str | None]]:
    with SessionLocal() as db:
        rows = []
        for w in db.scalars(select(Widget).where(Widget.type == "unifi")):
            cfg = {**(w.config or {}), **(decrypt_json(w.secret_config_enc, "widget", {}) or {})}
            svc = db.get(Service, w.service_id) if w.service_id else None
            if not cfg.get("url") and svc:
                cfg["url"] = svc.url
            rows.append((cfg, svc.name if svc else "header widget"))
        return rows


async def _unifi_suggestions(services: list[Service]) -> tuple[list[dict], list[str]]:
    """Match UniFi clients to services by MAC address (fills the IP), or by host name or service
    name (fills the IP and the MAC)."""
    out, errors, clients = [], [], []
    for cfg, where in await run_in_threadpool(_unifi_widgets):
        try:
            data = await fetch_json(REGISTRY["unifi"], cfg, "{prefix}/api/s/{site}/stat/sta")
            clients.extend(data.get("data", []) if isinstance(data, dict) else [])
        except (WidgetError, OSError, ValueError) as exc:
            errors.append(f"UniFi ({where}): {exc}")
        except Exception as exc:  # noqa: BLE001 - httpx errors and the like; reported, not fatal
            errors.append(f"UniFi ({where}): {exc.__class__.__name__}: {exc}")
    by_mac = {str(c.get("mac", "")).upper(): c for c in clients if c.get("mac")}
    by_name: dict[str, dict] = {}
    for c in clients:
        for n in (c.get("name"), c.get("hostname")):
            if n:
                by_name.setdefault(str(n).lower(), c)
    for s in services:
        c = by_mac.get(s.mac or "") or by_name.get((s.host or "").lower().split(".")[0]) or by_name.get(s.name.lower())
        if not c:
            continue
        if not s.ip and c.get("ip"):
            out.append({"service_id": s.id, "name": s.name, "field": "ip", "value": c["ip"], "source": "UniFi"})
        if not s.mac and c.get("mac"):
            out.append({"service_id": s.id, "name": s.name, "field": "mac", "value": str(c["mac"]).upper(), "source": "UniFi"})
    return out, errors


@router.post("/network/fill")
async def fill_inventory(body: FillIn, request: Request, user: User = Depends(require_role("editor"))):
    """Suggest missing IPs (and MACs) from Proxmox guests and UniFi clients. Only empty fields
    are filled. With ``apply`` the suggestions are saved."""

    def load():
        with SessionLocal() as db:
            rows = list(db.scalars(select(Service)))
            db.expunge_all()
            return rows

    services = await run_in_threadpool(load)
    (pve, pve_err), (uni, uni_err) = await asyncio.gather(_proxmox_suggestions(services), _unifi_suggestions(services))
    # Proxmox wins over UniFi for the same service's IP.
    seen, suggestions = set(), []
    for sug in pve + uni:
        key = (sug["service_id"], sug["field"])
        if key not in seen:
            seen.add(key)
            suggestions.append(sug)
    if body.apply and suggestions:
        def save():
            with SessionLocal() as db:
                for sug in suggestions:
                    s = db.get(Service, sug["service_id"])
                    if s and not getattr(s, sug["field"]):
                        setattr(s, sug["field"], sug["value"])
                db.commit()
                audit(db, user, "network.fill", None, {"changes": len(suggestions)}, request)
        await run_in_threadpool(save)
    return {"suggestions": suggestions, "errors": pve_err + uni_err, "applied": body.apply}


# --- certificates and domains -----------------------------------------------------------


@router.get("/network/certificates")
def certificates(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Every TLS and domain monitor, soonest expiry first (unknown last)."""
    today = datetime.now(UTC).date()
    rows = []
    for m in db.scalars(select(Monitor).options(selectinload(Monitor.service)).where(Monitor.type.in_(("tls", "domain")))):
        match = EXPIRY_RE.search(m.last_message or "")
        expires = date.fromisoformat(match.group(2)) if match else None
        rows.append({
            "monitor_id": m.id, "name": m.name, "type": m.type, "target": m.target, "status": m.status,
            "enabled": m.enabled, "message": m.last_message, "last_checked": m.last_checked,
            "expires_on": expires, "days_left": (expires - today).days if expires else None,
            "warn_days": (m.config or {}).get("warn_days"),
            "service": {"name": m.service.name, "slug": m.service.slug} if m.service else None,
        })
    rows.sort(key=lambda r: (r["days_left"] is None, r["days_left"] if r["days_left"] is not None else 0, r["name"].lower()))
    return rows


# --- Wake-on-LAN ------------------------------------------------------------------------


def magic_packet(mac: str) -> bytes:
    raw = bytes.fromhex(re.sub(r"[^0-9A-Fa-f]", "", mac))
    if len(raw) != 6:
        raise ValueError("a MAC address has 6 bytes")
    return b"\xff" * 6 + raw * 16


def send_wol(mac: str, broadcast: str | None, unicast: str | None) -> list[str]:
    """Send the magic packet to UDP port 9 of the broadcast address (and of the machine's own IP
    when known, which helps where broadcasts don't leave the hub's network). Returns where."""
    packet = magic_packet(mac)
    targets = [broadcast or "255.255.255.255"]
    if unicast:
        try:
            ipaddress.ip_address(unicast)
            targets.append(unicast)
        except ValueError:
            pass  # a host name: skip rather than resolve and maybe wait
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for t in targets:
            sock.sendto(packet, (t, 9))
    return targets


@router.post("/services/{service_id}/wake")
def wake_service(service_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if not s.mac:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "set the machine's MAC address in the service's settings first")
    try:
        sent_to = send_wol(s.mac, s.wol_broadcast, s.ip)
    except (OSError, ValueError) as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"couldn't send the wake packet: {exc}") from exc
    audit(db, user, "service.wake", s.slug, {"mac": s.mac, "sent_to": sent_to}, request, service_id=s.id)
    return {"ok": True, "sent_to": sent_to}


# --- Docker containers ------------------------------------------------------------------


def _container_widgets(service_id: int) -> list[dict]:
    with SessionLocal() as db:
        s = db.get(Service, service_id)
        if not s:
            raise HTTPException(status.HTTP_404_NOT_FOUND)
        out = []
        for w in db.scalars(select(Widget).where(Widget.service_id == service_id, Widget.type.in_(CONTAINER_WIDGETS))
                            .order_by(Widget.position, Widget.id)):
            cfg = {**(w.config or {}), **(decrypt_json(w.secret_config_enc, "widget", {}) or {})}
            if not cfg.get("url") and w.type == "portainer_containers":
                cfg["url"] = s.url
            out.append({"id": w.id, "type": w.type, "title": w.title, "cfg": cfg})
        return out


def _container_row(c: dict) -> dict:
    names = [n.lstrip("/") for n in c.get("Names") or []]
    return {"id": (c.get("Id") or "")[:12], "name": names[0] if names else (c.get("Id") or "")[:12], "image": c.get("Image"),
            "state": c.get("State"), "status": c.get("Status"), "created": c.get("Created"),
            "ports": sorted({f"{p.get('PublicPort')}→{p.get('PrivatePort')}/{p.get('Type')}" for p in c.get("Ports") or []
                             if p.get("PublicPort")})}


@router.get("/services/{service_id}/containers")
async def service_containers(service_id: int, _: User = Depends(get_current_user)):
    """Containers from the service's Docker or Portainer containers widgets, filtered by each
    widget's name filter. Read-only: starting and stopping stays in Docker / Portainer."""
    sources = []
    for w in await run_in_threadpool(_container_widgets, service_id):
        cfg = w["cfg"]
        try:
            data = await fetch_json(REGISTRY[w["type"]], cfg, REGISTRY[w["type"]].requests["containers"])
            rows = [_container_row(c) for c in data if isinstance(c, dict)] if isinstance(data, list) else []
            wanted = [p.strip().lower() for p in str(cfg.get("filter") or "").split(",") if p.strip()]
            if wanted:
                rows = [r for r in rows if any(p in r["name"].lower() for p in wanted)]
            rows.sort(key=lambda r: (r["state"] != "running", r["name"]))
            sources.append({"widget_id": w["id"], "type": w["type"], "title": w["title"], "containers": rows, "error": None})
        except Exception as exc:  # noqa: BLE001 - shown next to the list
            sources.append({"widget_id": w["id"], "type": w["type"], "title": w["title"], "containers": [],
                            "error": str(exc) or exc.__class__.__name__})
    return {"sources": sources}
