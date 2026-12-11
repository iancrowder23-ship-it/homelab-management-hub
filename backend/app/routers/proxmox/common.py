"""Shared helpers for the Proxmox routers: path validation, the client and error mapping."""

import re

from fastapi import HTTPException, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.orm import Session

from ...models import Service
from ...proxmox import ProxmoxClient, ProxmoxError, load_conn

NODE_RE = re.compile(r"^[A-Za-z0-9.-]{1,64}$")
STORAGE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
# UPID:<node>:<pid>:<pstart>:<starttime>:<type>:<id>:<user>:
UPID_RE = re.compile(r"^UPID:[A-Za-z0-9.-]+:[0-9A-Fa-f]+:[0-9A-Fa-f]+:[0-9A-Fa-f]+:[A-Za-z0-9_-]+:[^/\s:]*:[^/\s:]+:$")
ACTIONS = ("start", "stop", "shutdown", "reboot", "suspend", "resume")


def _guest_path(node: str, kind: str, vmid: int) -> str:
    if not NODE_RE.match(node) or kind not in ("lxc", "qemu"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad node or guest type")
    return f"/nodes/{node}/{kind}/{vmid}"


def _node(node: str) -> str:
    if not NODE_RE.match(node):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad node name")
    return node


async def _pve(client: ProxmoxClient, method: str, path: str, **kw):
    try:
        return await client.request(method, path, **kw)
    except ProxmoxError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc


def linked_service_id(db: Session, conn_id: int, vmid: int) -> int | None:
    """The service linked to this guest, so its power actions and consoles show in that
    service's Activity. VMIDs are unique per cluster, so the node isn't compared (guests migrate)."""
    return db.scalar(
        select(Service.id).where(Service.proxmox_connection_id == conn_id, Service.proxmox_vmid == vmid).limit(1)
    )


def _service_for_target(db: Session, target: str) -> int | None:
    """linked_service_id for a "<conn>/…/<vmid>" audit target."""
    conn, _, rest = target.partition("/")
    vmid = rest.rsplit("/", 1)[-1]
    return linked_service_id(db, int(conn), int(vmid)) if conn.isdigit() and vmid.isdigit() else None


async def _client(conn_id: int) -> ProxmoxClient:
    info = await run_in_threadpool(load_conn, conn_id)
    if not info:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "connection not found")
    return ProxmoxClient(info)
