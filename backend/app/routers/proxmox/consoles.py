"""Proxmox consoles: the xterm.js text console and the noVNC graphical console."""

import asyncio
import contextlib
import json
import logging
import secrets
import time
from dataclasses import dataclass
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect, status
from fastapi.concurrency import run_in_threadpool
from websockets.asyncio.client import connect as ws_connect

from ...audit import audit
from ...db import SessionLocal
from ...deps import ROLE_RANK, require_role, websocket_user
from ...models import User
from ...proxmox import ProxmoxClient, load_conn, ssl_context
from .common import NODE_RE, _client, _guest_path, _pve, _service_for_target

router = APIRouter()
log = logging.getLogger("hub.proxmox")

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
