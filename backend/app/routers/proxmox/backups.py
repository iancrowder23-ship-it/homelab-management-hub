"""Proxmox storage and backups: read-only views plus "back up now" (vzdump).

Restoring and deleting backups, and storage configuration, stay in the Proxmox UI on purpose."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from ...audit import audit
from ...db import SessionLocal
from ...deps import require_role
from ...models import User
from .common import STORAGE_RE, _client, _guest_path, _node, _pve, linked_service_id

router = APIRouter()

@router.get("/{conn_id}/{node}/storage")
async def node_storage(conn_id: int, node: str, _: User = Depends(require_role("viewer"))):
    client = await _client(conn_id)
    rows = await _pve(client, "GET", f"/nodes/{_node(node)}/storage") or []
    return sorted(rows, key=lambda r: r.get("storage", ""))


@router.get("/{conn_id}/{node}/storage/{storage}/backups")
async def storage_backups(conn_id: int, node: str, storage: str, vmid: int | None = None, _: User = Depends(require_role("viewer"))):
    if not STORAGE_RE.match(storage):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad storage name")
    client = await _client(conn_id)
    params: dict = {"content": "backup"}
    if vmid is not None:
        params["vmid"] = vmid
    rows = await _pve(client, "GET", f"/nodes/{_node(node)}/storage/{storage}/content", params=params) or []
    return sorted(rows, key=lambda r: r.get("ctime", 0), reverse=True)


class BackupIn(BaseModel):
    storage: str = Field(pattern=STORAGE_RE.pattern)
    mode: str = Field(default="snapshot", pattern=r"^(snapshot|suspend|stop)$")
    notes: str | None = Field(default=None, max_length=255)


@router.post("/{conn_id}/{node}/{kind}/{vmid:int}/backup")
async def backup_now(
    conn_id: int, node: str, kind: str, vmid: int, body: BackupIn, request: Request, user: User = Depends(require_role("editor"))
):
    """Start a vzdump of one guest (needs VM.Backup and Datastore.AllocateSpace in Proxmox)."""
    _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    data = {"vmid": vmid, "storage": body.storage, "mode": body.mode, "compress": "zstd"}
    if body.notes:
        data["notes-template"] = body.notes.replace("\n", " ")
    upid = await _pve(client, "POST", f"/nodes/{node}/vzdump", data=data)

    def _audit():
        with SessionLocal() as db:
            audit(db, user, "proxmox.backup", f"{conn_id}/{node}/{kind}/{vmid}", {"upid": upid, "storage": body.storage, "mode": body.mode},
                  request, service_id=linked_service_id(db, conn_id, vmid))

    await run_in_threadpool(_audit)
    return {"upid": upid}
