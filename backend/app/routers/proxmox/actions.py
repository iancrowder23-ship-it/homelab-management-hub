"""Proxmox guest actions: power, and snapshots.

Snapshots need VM.Snapshot (and VM.Snapshot.Rollback for roll back) on the guest in Proxmox."""

import re

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ...audit import audit
from ...db import SessionLocal
from ...deps import require_role
from ...models import User
from ...proxmox import ProxmoxError
from .common import ACTIONS, _client, _guest_path, _pve, linked_service_id

router = APIRouter()

class ActionIn(BaseModel):
    action: str


@router.post("/{conn_id}/{node}/{kind}/{vmid:int}/action")
async def guest_action(
    conn_id: int, node: str, kind: str, vmid: int, body: ActionIn, request: Request, user: User = Depends(require_role("editor"))
):
    if body.action not in ACTIONS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"action must be one of {ACTIONS}")
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    try:
        upid = await client.request("POST", f"{path}/status/{body.action}")
    except ProxmoxError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc

    def _audit():
        with SessionLocal() as db:
            audit(db, user, f"proxmox.{body.action}", f"{conn_id}/{node}/{kind}/{vmid}", {"upid": upid}, request,
                  service_id=linked_service_id(db, conn_id, vmid))

    await run_in_threadpool(_audit)
    return {"upid": upid}


SNAP_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{1,39}$")


def _snap(name: str) -> str:
    if not SNAP_RE.match(name):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "snapshot names start with a letter and use letters, digits, - and _ (2-40)")
    return name


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}/snapshots")
async def list_snapshots(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    """Newest first. Proxmox's "current" pseudo-entry (you are here) is left out."""
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    rows = await _pve(client, "GET", f"{path}/snapshot") or []
    snaps = [r for r in rows if r.get("name") != "current"]
    current_parent = next((r.get("parent") for r in rows if r.get("name") == "current"), None)
    for r in snaps:
        r["current"] = r.get("name") == current_parent
    return sorted(snaps, key=lambda r: r.get("snaptime", 0), reverse=True)


class SnapshotIn(BaseModel):
    name: str = Field(pattern=SNAP_RE.pattern)
    description: str | None = Field(default=None, max_length=1000)
    vmstate: bool = False  # VMs only: include RAM, so a rollback resumes the running VM


async def _snapshot_task(conn_id: int, node: str, kind: str, vmid: int, method: str, sub: str, action: str, user: User,
                         request: Request, data: dict | None = None, detail: dict | None = None) -> dict:
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    upid = await _pve(client, method, f"{path}/snapshot{sub}", data=data)

    def _audit():
        with SessionLocal() as db:
            audit(db, user, f"proxmox.{action}", f"{conn_id}/{node}/{kind}/{vmid}", {"upid": upid, **(detail or {})}, request,
                  service_id=linked_service_id(db, conn_id, vmid))

    await run_in_threadpool(_audit)
    return {"upid": upid}


@router.post("/{conn_id}/{node}/{kind}/{vmid:int}/snapshots")
async def create_snapshot(conn_id: int, node: str, kind: str, vmid: int, body: SnapshotIn, request: Request,
                          user: User = Depends(require_role("editor"))):
    data: dict = {"snapname": body.name}
    if body.description:
        data["description"] = body.description
    if body.vmstate and kind == "qemu":
        data["vmstate"] = 1
    return await _snapshot_task(conn_id, node, kind, vmid, "POST", "", "snapshot_create", user, request, data,
                                {"snapshot": body.name})


@router.post("/{conn_id}/{node}/{kind}/{vmid:int}/snapshots/{snap}/rollback")
async def rollback_snapshot(conn_id: int, node: str, kind: str, vmid: int, snap: str, request: Request,
                            user: User = Depends(require_role("editor"))):
    return await _snapshot_task(conn_id, node, kind, vmid, "POST", f"/{_snap(snap)}/rollback", "snapshot_rollback", user,
                                request, detail={"snapshot": snap})


@router.delete("/{conn_id}/{node}/{kind}/{vmid:int}/snapshots/{snap}")
async def delete_snapshot(conn_id: int, node: str, kind: str, vmid: int, snap: str, request: Request,
                          user: User = Depends(require_role("editor"))):
    return await _snapshot_task(conn_id, node, kind, vmid, "DELETE", f"/{_snap(snap)}", "snapshot_delete", user,
                                request, detail={"snapshot": snap})
