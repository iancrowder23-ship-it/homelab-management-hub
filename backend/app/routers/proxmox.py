"""Proxmox: connections (admin), inventory, power actions and the xterm.js console proxy."""

import asyncio
import contextlib
import json
import logging
import re
import secrets
import time
from dataclasses import dataclass
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session
from websockets.asyncio.client import connect as ws_connect

from ..audit import audit
from ..crypto import encrypt_str
from ..db import SessionLocal, get_db
from ..deps import ROLE_RANK, require_role, websocket_user
from ..models import ProxmoxConnection, Service, User
from ..proxmox import (
    PURPOSE,
    ProxmoxClient,
    ProxmoxError,
    cluster_resources,
    forget_ticket,
    load_all_conns,
    load_conn,
    ssl_context,
)

router = APIRouter(prefix="/proxmox", tags=["proxmox"])
log = logging.getLogger("hub.proxmox")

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


# --- connections (admin) ----------------------------------------------------------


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


# --- inventory ----------------------------------------------------------------------


@router.get("/resources")
async def resources(_: User = Depends(require_role("viewer"))):
    conns = await run_in_threadpool(load_all_conns)
    return {"connections": await asyncio.gather(*(cluster_resources(c) for c in conns))}


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}")
async def guest_detail(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    try:
        current, config, rrd = await asyncio.gather(
            client.request("GET", f"{path}/status/current"),
            client.request("GET", f"{path}/config"),
            client.request("GET", f"{path}/rrddata", params={"timeframe": "hour", "cf": "AVERAGE"}),
        )
    except ProxmoxError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc
    return {"status": current, "config": config, "rrd": rrd}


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


# --- snapshots and addresses ----------------------------------------------------------
# Snapshots need VM.Snapshot (and VM.Snapshot.Rollback for roll back) on the guest in Proxmox.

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


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}/addresses")
async def guest_addresses(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    """The guest's IP addresses, for "Create service from this guest". Containers report them
    directly; VMs need the QEMU guest agent. Never fails: ``error`` says why there are none."""
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    out: list[dict] = []
    try:
        if kind == "lxc":
            for i in await client.request("GET", f"{path}/interfaces") or []:
                ips = [a.split("/")[0] for a in (i.get("inet"), i.get("inet6")) if a]
                out.append({"name": i.get("name"), "ips": ips})
        else:
            data = await client.request("GET", f"{path}/agent/network-get-interfaces") or {}
            for i in data.get("result", []):
                ips = [a.get("ip-address") for a in i.get("ip-addresses", []) if a.get("ip-address")]
                out.append({"name": i.get("name"), "ips": ips})
    except (ProxmoxError, OSError) as exc:
        return {"interfaces": [], "error": str(exc)}
    out = [i for i in out if i["name"] != "lo" and i["ips"]]
    for i in out:
        i["ips"] = [ip for ip in i["ips"] if not ip.startswith(("127.", "::1", "fe80:"))]
    return {"interfaces": [i for i in out if i["ips"]], "error": None}


# --- storage, backups, tasks --------------------------------------------------------
# Read-only views plus "back up now" (vzdump). Restoring and deleting backups, and storage
# configuration, stay in the Proxmox UI on purpose.


@router.get("/{conn_id}/tasks")
async def cluster_tasks(conn_id: int, limit: int = 50, _: User = Depends(require_role("viewer"))):
    """Recent and running tasks across the cluster, newest first."""
    client = await _client(conn_id)
    tasks = await _pve(client, "GET", "/cluster/tasks") or []
    tasks.sort(key=lambda t: t.get("starttime", 0), reverse=True)
    return tasks[: max(1, min(limit, 500))]


@router.get("/{conn_id}/{node}/tasks/{upid}")
async def task_detail(conn_id: int, node: str, upid: str, _: User = Depends(require_role("viewer"))):
    if not UPID_RE.match(upid):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad task id")
    client = await _client(conn_id)
    base = f"/nodes/{_node(node)}/tasks/{quote(upid, safe='')}"
    st, log_lines = await asyncio.gather(_pve(client, "GET", f"{base}/status"), _pve(client, "GET", f"{base}/log", params={"limit": 1000}))
    return {"status": st, "log": [line.get("t", "") for line in log_lines or []]}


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


# --- console ------------------------------------------------------------------------
#
# Browser <-> hub: JSON text frames {"type":"data","data":"..."} / {"type":"resize","cols":..,"rows":..}
# Hub <-> Proxmox: the termproxy protocol used by Proxmox's own xterm.js console:
#   first frame "<user>:<ticket>\n", then "0:<bytelen>:<data>" (input), "1:<cols>:<rows>:" (resize), "2" (ping).


@router.websocket("/{conn_id}/{node}/{kind}/{vmid}/console")
async def console(ws: WebSocket, conn_id: int, node: str, kind: str, vmid: int):
    user = await run_in_threadpool(websocket_user, ws)
    origin, host = ws.headers.get("origin", ""), ws.headers.get("host", "")
    same_origin = origin.split("://", 1)[-1] == host
    if not user or ROLE_RANK.get(user.role, -1) < ROLE_RANK["admin"] or not same_origin:
        await ws.close(code=4403)
        return
    if not NODE_RE.match(node) or kind not in ("lxc", "qemu", "node"):
        await ws.close(code=4400)
        return
    await ws.accept()

    info = await run_in_threadpool(load_conn, conn_id)
    if not info:
        await ws.send_text("\r\n\x1b[31mconnection not found\x1b[0m\r\n")
        await ws.close()
        return
    client = ProxmoxClient(info)
    base = f"/nodes/{node}" if kind == "node" else f"/nodes/{node}/{kind}/{vmid}"
    target = f"{conn_id}/{node}/{kind}/{vmid}"

    try:
        tp = await client.request("POST", f"{base}/termproxy")
        url = client.ws_url(f"{base}/vncwebsocket?port={tp['port']}&vncticket={quote(tp['ticket'], safe='')}")
        headers = await client.auth_headers()
        ssl_arg = ssl_context(info.verify_tls) if url.startswith("wss://") else None
        upstream_cm = ws_connect(url, additional_headers=headers, subprotocols=["binary"], ssl=ssl_arg, max_size=None, open_timeout=10)
        upstream = await upstream_cm.__aenter__()
    except Exception as exc:  # noqa: BLE001
        log.warning("console %s failed: %s", target, exc)
        with contextlib.suppress(Exception):  # the browser may already have gone
            await ws.send_text(f"\r\n\x1b[31mCould not open console: {exc}\x1b[0m\r\n")
            if info.auth_mode == "token":
                await ws.send_text("\x1b[33mTip: some PVE versions only allow consoles with password (ticket) auth.\x1b[0m\r\n")
            await ws.close()
        return

    def _audit():
        with SessionLocal() as db:
            audit(db, user, "proxmox.console", target, service_id=_service_for_target(db, target))

    await run_in_threadpool(_audit)

    try:
        await upstream.send(f"{tp['user']}:{tp['ticket']}\n")

        async def pve_to_browser():
            first = True
            async for msg in upstream:
                data = msg if isinstance(msg, bytes) else msg.encode()
                if first:
                    first = False
                    if data.startswith(b"OK"):
                        data = data[2:]
                if data:
                    await ws.send_bytes(data)

        async def browser_to_pve():
            while True:
                msg = json.loads(await ws.receive_text())
                if msg.get("type") == "data":
                    d = str(msg.get("data", ""))
                    await upstream.send(f"0:{len(d.encode())}:{d}")
                elif msg.get("type") == "resize":
                    await upstream.send(f"1:{int(msg['cols'])}:{int(msg['rows'])}:")

        async def keepalive():
            while True:
                await asyncio.sleep(30)
                await upstream.send("2")

        tasks = [asyncio.create_task(t()) for t in (pve_to_browser, browser_to_pve, keepalive)]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        for t in done:
            exc = t.exception()
            if exc and not isinstance(exc, WebSocketDisconnect):
                log.info("console %s closed: %s", target, exc)
    finally:
        await upstream_cm.__aexit__(None, None, None)
        with contextlib.suppress(Exception):
            await ws.close()


# --- graphical (noVNC) console -----------------------------------------------------
#
# Two steps, so the Proxmox VNC ticket never reaches the browser:
#   POST …/qemu/<vmid>/vnc   hub calls vncproxy (generate-password), keeps port + ticket under a
#                            random single-use session id (30 s), returns {session, password}.
#                            The password is a one-off VNC password for this session only.
#   WS   /proxmox/vnc/<id>   hub opens vncwebsocket with the ticket and relays raw RFB bytes;
#                            noVNC in the browser does the VNC handshake with the password.


@dataclass
class _VncSession:
    user_id: int
    conn_id: int
    path: str  # /nodes/<node>/qemu/<vmid>
    port: str
    ticket: str
    expires: float


_VNC: dict[str, _VncSession] = {}
VNC_SESSION_SECONDS = 30


@router.post("/{conn_id}/{node}/{kind}/{vmid:int}/vnc")
async def vnc_session(conn_id: int, node: str, kind: str, vmid: int, user: User = Depends(require_role("admin"))):
    if kind != "qemu":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "the graphical console is for VMs; containers use the text console")
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    data = await _pve(client, "POST", f"{path}/vncproxy", data={"websocket": 1, "generate-password": 1})
    now = time.monotonic()
    for sid in [k for k, v in _VNC.items() if v.expires < now]:
        del _VNC[sid]
    sid = secrets.token_urlsafe(24)
    _VNC[sid] = _VncSession(user.id, conn_id, path, str(data["port"]), data["ticket"], now + VNC_SESSION_SECONDS)
    # Older PVE versions without generate-password use the ticket itself as the VNC password.
    return {"session": sid, "password": data.get("password") or data["ticket"]}


@router.websocket("/vnc/{sid}")
async def vnc_relay(ws: WebSocket, sid: str):
    user = await run_in_threadpool(websocket_user, ws)
    origin, host = ws.headers.get("origin", ""), ws.headers.get("host", "")
    session = _VNC.pop(sid, None)
    if (
        not user
        or ROLE_RANK.get(user.role, -1) < ROLE_RANK["admin"]
        or origin.split("://", 1)[-1] != host
        or not session
        or session.user_id != user.id
        or session.expires < time.monotonic()
    ):
        await ws.close(code=4403)
        return
    requested = ws.headers.get("sec-websocket-protocol", "")
    await ws.accept(subprotocol="binary" if "binary" in requested else None)

    info = await run_in_threadpool(load_conn, session.conn_id)
    if not info:
        await ws.close(code=4404)
        return
    client = ProxmoxClient(info)
    target = f"{session.conn_id}{session.path}"
    try:
        url = client.ws_url(f"{session.path}/vncwebsocket?port={session.port}&vncticket={quote(session.ticket, safe='')}")
        headers = await client.auth_headers()
        ssl_arg = ssl_context(info.verify_tls) if url.startswith("wss://") else None
        upstream_cm = ws_connect(url, additional_headers=headers, subprotocols=["binary"], ssl=ssl_arg, max_size=None, open_timeout=10)
        upstream = await upstream_cm.__aenter__()
    except Exception as exc:  # noqa: BLE001
        log.warning("vnc %s failed: %s", target, exc)
        await ws.close(code=4502, reason=str(exc)[:120])
        return

    def _audit():
        with SessionLocal() as db:
            audit(db, user, "proxmox.console", target, {"type": "vnc"}, service_id=_service_for_target(db, target))

    await run_in_threadpool(_audit)

    async def pve_to_browser():
        async for msg in upstream:
            await ws.send_bytes(msg if isinstance(msg, bytes) else msg.encode())

    async def browser_to_pve():
        while True:
            await upstream.send(await ws.receive_bytes())

    tasks = [asyncio.create_task(t()) for t in (pve_to_browser, browser_to_pve)]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        for t in done:
            exc = t.exception()
            if exc and not isinstance(exc, WebSocketDisconnect):
                log.info("vnc %s closed: %s", target, exc)
    finally:
        await upstream_cm.__aexit__(None, None, None)
        with contextlib.suppress(Exception):
            await ws.close()
