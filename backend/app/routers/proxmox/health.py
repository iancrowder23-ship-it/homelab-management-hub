"""Proxmox health views: backup coverage, node overview, disks and ZFS, pending updates, a guest's
config history, and editing a guest's notes and tags. The gathering is in app/health.py."""

from __future__ import annotations

import asyncio
import re

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select

from ... import health
from ...audit import audit
from ...db import SessionLocal
from ...deps import require_role
from ...models import AppSetting, GuestConfig, User
from ...proxmox import ProxmoxError, load_conn
from .common import _client, _guest_path, _node, _pve, linked_service_id

router = APIRouter()


async def _conn(conn_id: int):
    info = await run_in_threadpool(load_conn, conn_id)
    if not info:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "connection not found")
    return info


@router.get("/{conn_id}/backup-coverage")
async def backup_coverage(conn_id: int, _: User = Depends(require_role("viewer"))):
    conn = await _conn(conn_id)
    cfg = await run_in_threadpool(health.settings)
    try:
        return await health.backup_coverage(conn, int(cfg["backup_stale_days"]))
    except (ProxmoxError, OSError) as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc


@router.get("/{conn_id}/nodes")
async def nodes_overview(conn_id: int, _: User = Depends(require_role("viewer"))):
    """Every node of the connection with its overview (status, versions, repositories)."""
    conn = await _conn(conn_id)
    client = await _client(conn_id)
    nodes = await _pve(client, "GET", "/nodes") or []
    online = [n for n in nodes if n.get("status") == "online"]
    overviews = await asyncio.gather(*(health.node_overview(conn, n["node"]) for n in online))
    by_name = {o["node"]: o for o in overviews}
    return [{"node": n["node"], "status": n.get("status"), **by_name.get(n["node"], {})} for n in sorted(nodes, key=lambda n: n["node"])]


@router.get("/{conn_id}/{node}/disks")
async def node_disks(conn_id: int, node: str, _: User = Depends(require_role("viewer"))):
    conn = await _conn(conn_id)
    cfg = await run_in_threadpool(health.settings)
    return await health.node_disks(conn, _node(node), int(cfg["pool_warn_percent"]))


@router.get("/{conn_id}/{node}/updates")
async def node_updates(conn_id: int, node: str, _: User = Depends(require_role("editor"))):
    conn = await _conn(conn_id)
    return await health.node_updates(conn, _node(node))


# --- health settings ------------------------------------------------------------------------------


class HealthSettingsIn(BaseModel):
    backup_stale_days: int = Field(default=8, ge=1, le=365)
    pool_warn_percent: int = Field(default=80, ge=50, le=99)
    notify: bool = True


@router.get("/health-settings")
def get_health_settings(_: User = Depends(require_role("viewer"))):
    return health.settings()


@router.put("/health-settings")
def put_health_settings(body: HealthSettingsIn, request: Request, user: User = Depends(require_role("admin"))):
    with SessionLocal() as db:
        row = db.get(AppSetting, health.SETTINGS_KEY)
        if row:
            row.value = body.model_dump()
        else:
            db.add(AppSetting(key=health.SETTINGS_KEY, value=body.model_dump()))
        db.commit()
        audit(db, user, "settings.health", "hub", body.model_dump(), request)
    return health.settings()


# --- a guest's config history and metadata ------------------------------------------------------


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}/config-history")
async def config_history(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    """The guest's config versions, newest first (the current config is recorded first)."""
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    try:
        cfg = await client.request("GET", f"{path}/config") or {}
        await run_in_threadpool(health.record_config, conn_id, node, kind, vmid, str(cfg.get("hostname") or cfg.get("name") or ""), cfg)
    except (ProxmoxError, OSError):
        pass  # the history is still worth showing

    def load():
        with SessionLocal() as db:
            rows = db.scalars(select(GuestConfig).where(GuestConfig.connection_id == conn_id, GuestConfig.vmid == vmid)
                              .order_by(GuestConfig.id.desc()).limit(health.CONFIG_KEEP))
            return [{"id": r.id, "captured_at": r.captured_at, "node": r.node, "config": r.config} for r in rows]

    return await run_in_threadpool(load)


TAG_RE = re.compile(r"^[a-z0-9_][a-z0-9_.+-]{0,63}$")


class GuestMetaIn(BaseModel):
    description: str | None = Field(default=None, max_length=8000)
    tags: list[str] | None = Field(default=None, max_length=30)


@router.patch("/{conn_id}/{node}/{kind}/{vmid:int}/meta")
async def guest_meta(conn_id: int, node: str, kind: str, vmid: int, body: GuestMetaIn, request: Request,
                     user: User = Depends(require_role("editor"))):
    """Change a guest's notes (Proxmox's description) and tags. Needs VM.Config.Options."""
    path = _guest_path(node, kind, vmid)
    data: dict = {}
    delete: list[str] = []
    if body.description is not None:
        if body.description.strip():
            data["description"] = body.description
        else:
            delete.append("description")
    if body.tags is not None:
        tags = sorted({t.strip().lower() for t in body.tags if t.strip()})
        bad = [t for t in tags if not TAG_RE.match(t)]
        if bad:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"tags use lowercase letters, digits and - _ . + ({', '.join(bad)})")
        if tags:
            data["tags"] = ";".join(tags)
        else:
            delete.append("tags")
    if delete:
        data["delete"] = ",".join(delete)
    if not data:
        return {"ok": True}
    client = await _client(conn_id)
    await _pve(client, "PUT", f"{path}/config", data=data)

    def _audit():
        with SessionLocal() as db:
            audit(db, user, "proxmox.guest_meta", f"{conn_id}/{node}/{kind}/{vmid}",
                  {"tags": body.tags, "description_changed": body.description is not None}, request,
                  service_id=linked_service_id(db, conn_id, vmid))

    await run_in_threadpool(_audit)
    return {"ok": True}
