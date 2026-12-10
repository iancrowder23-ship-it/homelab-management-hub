"""Grafana through the hub (embedding mode "proxy", the default).

The browser loads Grafana from the hub's own address at /grafana/. Every request is checked
against the hub session first, then streamed to Grafana with Grafana's auth-proxy headers:

  X-WEBAUTH-USER   "hub-" + the hub username (Grafana signs the user up on first sight). The
                   prefix keeps hub accounts apart from Grafana's local ones: without it a hub
                   user called "admin" would be signed in as Grafana's built-in server admin.
  X-WEBAUTH-NAME   the display name
  X-WEBAUTH-ROLE   Viewer, or Editor for hub admins when the connection allows it

Grafana must only trust those headers from the hub's address (``[auth.proxy] whitelist``).
Headers of the same name sent by the browser are dropped, and so is the hub's session cookie,
so Grafana never sees it. X-Forwarded-* headers are dropped too, so Grafana sees the hub's
address and nothing a browser could forge. Grafana Live's websocket (/grafana/api/live/ws) is relayed the same
way. In "direct" mode, or with no connection, everything here answers 404.

Mounted at the app root (not under /api); nginx routes /grafana/ here.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import ssl
import time
from http.cookies import SimpleCookie

import httpx
from fastapi import APIRouter, Request, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from starlette.background import BackgroundTask
from starlette.responses import PlainTextResponse, StreamingResponse
from websockets.asyncio.client import connect as ws_connect

from ..db import SessionLocal
from ..deps import _user_from_cookie
from ..grafana import SUBPATH, GrafanaConn, load_conn
from ..security import SESSION_COOKIE

router = APIRouter(include_in_schema=False)
log = logging.getLogger("hub.grafana")

HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "trailers",
    "transfer-encoding", "upgrade", "host", "content-length",
}
AUTH_HEADERS = {"x-webauth-user", "x-webauth-name", "x-webauth-role", "x-webauth-email", "authorization"}
FORWARDING = {"x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port", "x-real-ip", "forwarded"}
USER_PREFIX = "hub-"
# Grafana sends X-Frame-Options: deny unless allow_embedding is on. The hub's nginx adds
# SAMEORIGIN to every response, which is what embedding from the hub needs.
DROP_RESPONSE = HOP_BY_HOP | {"x-frame-options"}

_client: httpx.AsyncClient | None = None
_client_key: tuple | None = None


def _http(conn: GrafanaConn) -> httpx.AsyncClient:
    """One pooled client per connection setting."""
    global _client, _client_key
    key = (conn.origin, conn.verify_tls)
    if _client is None or _client_key != key:
        _client = httpx.AsyncClient(verify=conn.verify_tls, timeout=httpx.Timeout(60, connect=10), follow_redirects=False)
        _client_key = key
    return _client


# --- who is asking ------------------------------------------------------------------------------

_user_cache: dict[str, tuple[float, tuple[str, str, str] | None]] = {}
USER_CACHE_SECONDS = 10  # a dashboard loads dozens of files; don't hit the database for each


def _lookup(token: str) -> tuple[str, str, str] | None:
    with SessionLocal() as db:
        res = _user_from_cookie(token, db)
        if not res or res[1] != "full":
            return None
        u = res[0]
        return u.username, u.display_name or u.username, u.role


async def _identity(token: str | None) -> tuple[str, str, str] | None:
    if not token:
        return None
    now = time.monotonic()
    hit = _user_cache.get(token)
    if hit and now - hit[0] < USER_CACHE_SECONDS:
        return hit[1]
    ident = await run_in_threadpool(_lookup, token)
    if len(_user_cache) > 1000:
        _user_cache.clear()
    _user_cache[token] = (now, ident)
    return ident


def _auth_headers(conn: GrafanaConn, ident: tuple[str, str, str]) -> dict[str, str]:
    username, name, role = ident
    grafana_role = "Editor" if role == "admin" and conn.admin_as_editor else "Viewer"
    return {"X-WEBAUTH-USER": USER_PREFIX + username, "X-WEBAUTH-NAME": name, "X-WEBAUTH-ROLE": grafana_role}


def _strip_hub_cookie(raw: str | None) -> str | None:
    if not raw:
        return None
    jar = SimpleCookie()
    try:
        jar.load(raw)
    except Exception:  # noqa: BLE001 - an unparsable cookie header is just dropped
        return None
    rest = "; ".join(f"{k}={m.value}" for k, m in jar.items() if k != SESSION_COOKIE)
    return rest or None


def _raw_path(scope) -> str:
    """The path exactly as the browser sent it (still percent-encoded, so an encoded "/" or ":"
    reaches Grafana unchanged). Routing guarantees it starts with /grafana."""
    raw = scope.get("raw_path")
    return raw.decode("latin-1").split("?", 1)[0] if raw else scope["path"]


async def _conn_for_proxy() -> GrafanaConn | None:
    conn = await run_in_threadpool(load_conn)
    return conn if conn and conn.mode == "proxy" else None


# --- HTTP -----------------------------------------------------------------------------------------


@router.api_route(SUBPATH, methods=["GET", "HEAD"])
@router.api_route(SUBPATH + "/{path:path}", methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
async def proxy(request: Request, path: str = ""):
    conn = await _conn_for_proxy()
    if not conn:
        return PlainTextResponse("Grafana is not served through the hub", status_code=404)
    ident = await _identity(request.cookies.get(SESSION_COOKIE))
    if not ident:
        return PlainTextResponse("sign in to the hub first", status_code=401)

    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_BY_HOP | AUTH_HEADERS | FORWARDING | {"cookie"}}
    if cookie := _strip_hub_cookie(request.headers.get("cookie")):
        headers["cookie"] = cookie
    headers.update(_auth_headers(conn, ident))
    # httpx would ask for gzip itself; only pass on what the browser accepts.
    headers.setdefault("accept-encoding", "identity")

    url = conn.origin + _raw_path(request.scope)
    client = _http(conn)
    upstream_req = client.build_request(
        request.method, url, params=request.url.query or None, headers=headers,
        content=request.stream() if request.method not in ("GET", "HEAD", "OPTIONS") else None,
    )
    try:
        upstream = await client.send(upstream_req, stream=True)
    except httpx.HTTPError as exc:
        log.warning("grafana proxy: %s %s failed: %s", request.method, path, exc)
        return PlainTextResponse(f"can't reach Grafana: {exc.__class__.__name__}", status_code=502)

    out_headers = [(k, v) for k, v in upstream.headers.multi_items() if k.lower() not in DROP_RESPONSE]
    # Keep the length (and encoding) of the raw bytes we pass through.
    if "content-length" in upstream.headers:
        out_headers.append(("content-length", upstream.headers["content-length"]))
    response = StreamingResponse(upstream.aiter_raw(), status_code=upstream.status_code, background=BackgroundTask(upstream.aclose))
    response.raw_headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in out_headers]
    return response


# --- websocket (Grafana Live) ---------------------------------------------------------------------


@router.websocket(SUBPATH + "/{path:path}")
async def proxy_ws(ws: WebSocket, path: str):
    conn = await _conn_for_proxy()
    origin, host = ws.headers.get("origin", ""), ws.headers.get("host", "")
    ident = await _identity(ws.cookies.get(SESSION_COOKIE))
    if not conn or not ident or origin.split("://", 1)[-1] != host:
        await ws.close(code=4403)
        return

    scheme = "wss" if conn.origin.startswith("https") else "ws"
    url = f"{scheme}://{conn.origin.split('://', 1)[1]}{_raw_path(ws.scope)}"
    if ws.url.query:
        url += f"?{ws.url.query}"
    headers = _auth_headers(conn, ident)
    if cookie := _strip_hub_cookie(ws.headers.get("cookie")):
        headers["Cookie"] = cookie
    protocols = [p.strip() for p in ws.headers.get("sec-websocket-protocol", "").split(",") if p.strip()]
    ssl_arg = None
    if scheme == "wss" and not conn.verify_tls:
        ssl_arg = ssl.create_default_context()
        ssl_arg.check_hostname = False
        ssl_arg.verify_mode = ssl.CERT_NONE
    try:
        upstream_cm = ws_connect(url, additional_headers=headers, origin=origin or None, subprotocols=protocols or None,
                                 ssl=ssl_arg, max_size=None, open_timeout=10)
        upstream = await upstream_cm.__aenter__()
    except Exception as exc:  # noqa: BLE001
        log.info("grafana live websocket failed: %s", exc)
        await ws.close(code=1011)
        return
    await ws.accept(subprotocol=upstream.subprotocol)

    async def to_browser():
        async for msg in upstream:
            if isinstance(msg, bytes):
                await ws.send_bytes(msg)
            else:
                await ws.send_text(msg)

    async def to_grafana():
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                return
            if msg.get("bytes") is not None:
                await upstream.send(msg["bytes"])
            elif msg.get("text") is not None:
                await upstream.send(msg["text"])

    tasks = [asyncio.create_task(t()) for t in (to_browser, to_grafana)]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        for t in done:
            exc = t.exception()
            if exc and not isinstance(exc, WebSocketDisconnect):
                log.debug("grafana live websocket closed: %s", exc)
    finally:
        await upstream_cm.__aexit__(None, None, None)
        with contextlib.suppress(Exception):
            await ws.close()
