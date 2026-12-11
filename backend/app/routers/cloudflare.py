"""Cloudflare: the connection in Settings → Integrations (admins) and the Cloudflare page's data
(everyone signed in), plus purging a zone's cache (editors). See app/cloudflare.py."""

from __future__ import annotations

import asyncio
import re
from typing import Annotated
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import cloudflare as cf
from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import SessionLocal, get_db
from ..deps import get_current_user, require_role
from ..models import Integration, Service, User

router = APIRouter(tags=["cloudflare"])

ZONE_ID = r"^[a-f0-9]{32}$"
ZoneId = Annotated[str, Path(pattern=ZONE_ID)]
Range = Annotated[str, Query(pattern=r"^(24h|7d|30d)$")]


# --- settings --------------------------------------------------------------------------------


def settings_out(row: Integration | None) -> dict:
    if not row:
        return {"configured": False, "permissions": [{"name": n, "why": w} for n, w in cf.PERMISSIONS]}
    secrets = decrypt_json(row.secret_config_enc, cf.PURPOSE, {}) or {}
    cfg = row.config or {}
    return {
        "configured": bool(secrets.get("token")),
        "token_set": bool(secrets.get("token")),
        "account_id": cfg.get("account_id"),
        "zone_ids": cfg.get("zone_ids") or [],
        "permissions": [{"name": n, "why": w} for n, w in cf.PERMISSIONS],
    }


@router.get("/integrations/cloudflare")
def get_settings(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return settings_out(cf.get_row(db))


class CloudflareIn(BaseModel):
    # Left empty, the stored token is kept.
    token: str | None = Field(default=None, max_length=256, pattern=r"^[A-Za-z0-9_\-]*$")
    account_id: str | None = Field(default=None, pattern=r"^([a-f0-9]{32})?$")
    zone_ids: list[str] = Field(default_factory=list, max_length=200)


@router.put("/integrations/cloudflare")
def put_settings(body: CloudflareIn, request: Request, db: Session = Depends(get_db),
                 admin: User = Depends(require_role("admin"))):
    for z in body.zone_ids:
        if not re.fullmatch(ZONE_ID, z):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "zone ids are 32 hex characters")
    row = cf.get_row(db)
    created = row is None
    if created:
        row = Integration(type=cf.KIND, config={})
        db.add(row)
    secrets = decrypt_json(row.secret_config_enc, cf.PURPOSE, {}) or {}
    if body.token:
        secrets["token"] = body.token.strip()
    if not secrets.get("token"):
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "paste an API token")
    row.config = {"account_id": body.account_id or None, "zone_ids": sorted(set(body.zone_ids))}
    row.secret_config_enc = encrypt_json(secrets, cf.PURPOSE)
    db.commit()
    cf.forget()
    audit(db, admin, "integration.cloudflare_create" if created else "integration.cloudflare_update", None,
          {"token_changed": bool(body.token), "zones": len(body.zone_ids) or "all"}, request)
    return settings_out(row)


@router.delete("/integrations/cloudflare", status_code=204)
def delete_settings(request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    row = cf.get_row(db)
    if row:
        db.delete(row)
        db.commit()
        cf.forget()
        audit(db, admin, "integration.cloudflare_delete", request=request)


def _conn_or_400(fresh: bool = False) -> cf.CfConn:
    conn = cf.load_conn(fresh=fresh)
    if not conn:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Cloudflare is not connected (Settings → Integrations)")
    return conn


@router.post("/integrations/cloudflare/test")
async def test_settings(_: User = Depends(require_role("admin"))):
    conn = await run_in_threadpool(_conn_or_400, True)
    checks = await cf.test(conn)
    return {"ok": checks.get("token", {}).get("ok", False) and checks.get("zones", {}).get("ok", False), "checks": checks}


@router.get("/integrations/cloudflare/zones")
async def settings_zones(_: User = Depends(require_role("admin"))):
    """Every zone the saved token can read, for the zone picker (ignores the current pick)."""
    conn = await run_in_threadpool(_conn_or_400, True)
    return await _call(cf.all_zones(conn))


@router.get("/cloudflare/status")
def connected(_: User = Depends(get_current_user)):
    """Whether the sidebar shows Cloudflare. No secrets."""
    return {"connected": cf.load_conn() is not None}


# --- the Cloudflare page --------------------------------------------------------------------------


async def _call(coro):
    try:
        return await coro
    except cf.CloudflareError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc


async def _zone_or_404(conn: cf.CfConn, zone_id: str) -> dict:
    try:
        return await cf.zone(conn, zone_id)
    except cf.CloudflareError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc


async def _zone_summary(conn: cf.CfConn, z: dict) -> dict:
    (settings, s_err), (traffic, t_err), (certs, c_err) = await asyncio.gather(
        cf.safely(cf.zone_settings(conn, z["id"])),
        cf.safely(cf.traffic(conn, z["id"], "24h")),
        cf.safely(cf.certificates(conn, z["id"])),
    )
    soonest = next((c for c in certs or [] if c["status"] == "active" and c["days_left"] is not None), None)
    return {
        **z,
        "settings": settings,
        "under_attack": (settings or {}).get("security_level") == "under_attack",
        "traffic": traffic["totals"] if traffic else None,
        "series": [{"ts": p["ts"], "requests": p["requests"]} for p in traffic["series"]] if traffic else [],
        "certificates": {"count": len(certs), "soonest": soonest} if certs is not None else None,
        "errors": {k: v for k, v in {"settings": s_err, "traffic": t_err, "certificates": c_err}.items() if v},
    }


@router.get("/cloudflare/overview")
async def overview(_: User = Depends(get_current_user)):
    conn = await run_in_threadpool(_conn_or_400)
    zones = await _call(cf.zones(conn))
    summaries, (tunnels, tun_err) = await asyncio.gather(
        asyncio.gather(*(_zone_summary(conn, z) for z in zones)),
        cf.safely(cf.tunnels(conn)),
    )
    by_status: dict[str, int] = {}
    for t in tunnels or []:
        by_status[t["status"]] = by_status.get(t["status"], 0) + 1
    return {
        "zones": list(summaries),
        "tunnels": {"count": len(tunnels or []), "by_status": by_status, "error": tun_err},
    }


@router.get("/cloudflare/zones/{zone_id}/analytics")
async def zone_analytics(zone_id: ZoneId, range: Range = "24h", _: User = Depends(get_current_user)):
    conn = await run_in_threadpool(_conn_or_400)
    await _zone_or_404(conn, zone_id)
    return await _call(cf.traffic(conn, zone_id, range))


@router.get("/cloudflare/zones/{zone_id}/security")
async def zone_security(zone_id: ZoneId, range: Range = "24h", _: User = Depends(get_current_user)):
    conn = await run_in_threadpool(_conn_or_400)
    await _zone_or_404(conn, zone_id)
    return await _call(cf.security_events(conn, zone_id, range))


@router.get("/cloudflare/zones/{zone_id}/certificates")
async def zone_certificates(zone_id: ZoneId, _: User = Depends(get_current_user)):
    conn = await run_in_threadpool(_conn_or_400)
    await _zone_or_404(conn, zone_id)
    return await _call(cf.certificates(conn, zone_id))


@router.get("/cloudflare/tunnels")
async def tunnels(_: User = Depends(get_current_user)):
    conn = await run_in_threadpool(_conn_or_400)
    return await _call(cf.tunnels(conn))


def _service_hosts() -> list[dict]:
    """Every service with the host names it is known by: its URL, its links and its host."""
    out = []
    with SessionLocal() as db:
        for s in db.scalars(select(Service).order_by(Service.name)):
            hosts = set()
            for u in [s.url, *[(link or {}).get("url") for link in s.links or []]]:
                if u and (h := urlparse(u if "://" in u else f"http://{u}").hostname):
                    hosts.add(h.lower())
            if s.host and not cf._is_ip(s.host):
                hosts.add(s.host.strip().lower())
            hosts = {h for h in hosts if "." in h and not cf._is_ip(h)}
            out.append({"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon,
                        "ip": (s.ip or "").strip().lower() or None, "hosts": sorted(hosts)})
    return out


@router.get("/cloudflare/dns")
async def dns(_: User = Depends(get_current_user)):
    """Every zone's DNS records, each paired with the hub's services and checked against them."""
    conn = await run_in_threadpool(_conn_or_400)
    zones = await _call(cf.zones(conn))
    results = await asyncio.gather(*(cf.safely(cf.dns_records(conn, z["id"])) for z in zones))
    errors = {z["name"]: err for z, (_, err) in zip(zones, results, strict=True) if err}
    tun, _ = await cf.safely(cf.tunnels(conn))
    services = await run_in_threadpool(_service_hosts)
    checked = cf.cross_check([(z, recs) for z, (recs, _) in zip(zones, results, strict=True) if recs is not None],
                             services, tun or [])
    return {**checked, "errors": errors}


class PurgeIn(BaseModel):
    # Empty purges everything.
    files: list[str] = Field(default_factory=list, max_length=30)


@router.post("/cloudflare/zones/{zone_id}/purge")
async def purge_cache(zone_id: ZoneId, body: PurgeIn, request: Request, user: User = Depends(require_role("editor"))):
    conn = await run_in_threadpool(_conn_or_400)
    z = await _zone_or_404(conn, zone_id)
    files = [f.strip() for f in body.files if f.strip()]
    for f in files:
        if not f.startswith(("http://", "https://")):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "files must be full URLs")
    await _call(cf.purge(conn, zone_id, files or None))

    def log():
        with SessionLocal() as db:
            audit(db, user, "cloudflare.purge", z["name"], {"files": files} if files else {"everything": True}, request)

    await run_in_threadpool(log)
    return {"ok": True, "zone": z["name"], "purged": files or "everything"}
