"""Minimal async Proxmox VE API client.

Two auth modes:
  token     API token (user@realm!name + secret). Recommended for read/power actions.
  password  user@realm + password -> ticket. Needed on some PVE versions for the
            console websocket, which does not always accept API tokens.
"""

from __future__ import annotations

import ssl
import time
from dataclasses import dataclass
from typing import Any

import httpx
from sqlalchemy import select

from .crypto import decrypt_str
from .db import SessionLocal
from .models import ProxmoxConnection

PURPOSE = "proxmox"
_TICKETS: dict[int, tuple[float, str, str]] = {}  # conn id -> (expires, ticket, csrf)


@dataclass(frozen=True)
class ConnInfo:
    id: int
    name: str
    base_url: str
    auth_mode: str
    token_id: str | None
    username: str | None
    secret: str
    verify_tls: bool


def conn_info(c: ProxmoxConnection) -> ConnInfo:
    return ConnInfo(
        id=c.id,
        name=c.name,
        base_url=c.base_url.rstrip("/"),
        auth_mode=c.auth_mode,
        token_id=c.token_id,
        username=c.username,
        secret=decrypt_str(c.secret_enc, PURPOSE),
        verify_tls=c.verify_tls,
    )


def load_conn(conn_id: int) -> ConnInfo | None:
    with SessionLocal() as db:
        c = db.get(ProxmoxConnection, conn_id)
        return conn_info(c) if c else None


def load_all_conns() -> list[ConnInfo]:
    with SessionLocal() as db:
        return [conn_info(c) for c in db.scalars(select(ProxmoxConnection).order_by(ProxmoxConnection.name))]


def forget_ticket(conn_id: int) -> None:
    _TICKETS.pop(conn_id, None)


def forget_all_tickets() -> None:
    _TICKETS.clear()


def ssl_context(verify: bool) -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if not verify:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


class ProxmoxError(Exception):
    pass


class ProxmoxClient:
    def __init__(self, conn: ConnInfo):
        self.conn = conn

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=f"{self.conn.base_url}/api2/json", verify=self.conn.verify_tls, timeout=15)

    async def _ticket(self) -> tuple[str, str]:
        cached = _TICKETS.get(self.conn.id)
        if cached and cached[0] > time.time():
            return cached[1], cached[2]
        async with self._client() as c:
            r = await c.post("/access/ticket", data={"username": self.conn.username, "password": self.conn.secret})
        if r.status_code != 200:
            raise ProxmoxError(f"login failed ({r.status_code})")
        data = r.json()["data"]
        # Tickets live 2h; refresh well before that.
        _TICKETS[self.conn.id] = (time.time() + 3600, data["ticket"], data["CSRFPreventionToken"])
        return data["ticket"], data["CSRFPreventionToken"]

    async def auth_headers(self, write: bool = False) -> dict[str, str]:
        if self.conn.auth_mode == "token":
            return {"Authorization": f"PVEAPIToken={self.conn.token_id}={self.conn.secret}"}
        ticket, csrf = await self._ticket()
        headers = {"Cookie": f"PVEAuthCookie={ticket}"}
        if write:
            headers["CSRFPreventionToken"] = csrf
        return headers

    async def request(self, method: str, path: str, data: dict | None = None, params: dict | None = None) -> Any:
        headers = await self.auth_headers(write=method != "GET")
        async with self._client() as c:
            r = await c.request(method, path, headers=headers, data=data, params=params)
        if r.status_code == 401 and self.conn.auth_mode == "password":
            forget_ticket(self.conn.id)
        if r.status_code >= 400:
            reason = r.reason_phrase or ""
            try:
                errors = r.json().get("errors")
                if errors:
                    reason = f"{reason} {errors}"
            except ValueError:
                pass
            raise ProxmoxError(f"{method} {path}: {r.status_code} {reason}".strip())
        return r.json().get("data")

    def ws_url(self, path: str) -> str:
        base = self.conn.base_url.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
        return f"{base}/api2/json{path}"


async def cluster_resources(conn: ConnInfo) -> dict:
    """Nodes, guests and storage for one connection; never raises."""
    try:
        data = await ProxmoxClient(conn).request("GET", "/cluster/resources")
    except Exception as exc:  # noqa: BLE001 - surface any failure to the UI
        return {"id": conn.id, "name": conn.name, "base_url": conn.base_url, "error": str(exc), "nodes": [], "guests": [], "storage": []}
    return {
        "id": conn.id,
        "name": conn.name,
        "base_url": conn.base_url,
        "error": None,
        "nodes": [r for r in data if r.get("type") == "node"],
        "guests": sorted((r for r in data if r.get("type") in ("lxc", "qemu")), key=lambda r: r.get("vmid", 0)),
        "storage": [r for r in data if r.get("type") == "storage"],
    }
