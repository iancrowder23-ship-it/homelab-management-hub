"""Proxmox connections (admin): add, edit, remove and test."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ...audit import audit
from ...crypto import encrypt_str
from ...db import get_db
from ...deps import require_role
from ...models import ProxmoxConnection, User
from ...proxmox import PURPOSE, ProxmoxError, forget_ticket
from .common import _client

router = APIRouter()

class ConnectionIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    base_url: str = Field(pattern=r"^https?://")
    auth_mode: str = Field(default="token", pattern=r"^(token|password)$")
    token_id: str | None = None
    username: str | None = None
    secret: str | None = None  # omit on update to keep
    verify_tls: bool = False


def connection_out(c: ProxmoxConnection) -> dict:
    return {
        "id": c.id,
        "name": c.name,
        "base_url": c.base_url,
        "auth_mode": c.auth_mode,
        "token_id": c.token_id,
        "username": c.username,
        "verify_tls": c.verify_tls,
        "ssh_enabled": c.ssh_enabled,
    }


@router.get("/connections")
def list_connections(db: Session = Depends(get_db), _: User = Depends(require_role("viewer"))):
    return [connection_out(c) for c in db.scalars(select(ProxmoxConnection).order_by(ProxmoxConnection.name))]


@router.post("/connections", status_code=201)
def create_connection(body: ConnectionIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    if not body.secret:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "secret is required")
    c = ProxmoxConnection(**body.model_dump(exclude={"secret"}), secret_enc=encrypt_str(body.secret, PURPOSE))
    c.base_url = c.base_url.rstrip("/")
    db.add(c)
    db.commit()
    audit(db, admin, "proxmox.connection_create", c.name, request=request)
    return connection_out(c)


@router.put("/connections/{conn_id}")
def update_connection(
    conn_id: int, body: ConnectionIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))
):
    c = db.get(ProxmoxConnection, conn_id)
    if not c:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    for k, v in body.model_dump(exclude={"secret"}).items():
        setattr(c, k, v)
    c.base_url = c.base_url.rstrip("/")
    if body.secret:
        c.secret_enc = encrypt_str(body.secret, PURPOSE)
    db.commit()
    forget_ticket(c.id)
    audit(db, admin, "proxmox.connection_update", c.name, request=request)
    return connection_out(c)


@router.delete("/connections/{conn_id}", status_code=204)
def delete_connection(conn_id: int, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    c = db.get(ProxmoxConnection, conn_id)
    if not c:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = c.name
    db.delete(c)
    db.commit()
    forget_ticket(conn_id)
    audit(db, admin, "proxmox.connection_delete", name, request=request)


@router.post("/connections/{conn_id}/test")
async def test_connection(conn_id: int, _: User = Depends(require_role("admin"))):
    client = await _client(conn_id)
    try:
        version = await client.request("GET", "/version")
    except (ProxmoxError, OSError, Exception) as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)}
    return {"ok": True, "version": version}
