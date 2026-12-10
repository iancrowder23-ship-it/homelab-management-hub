"""Grafana and Prometheus (Phase 3): the connection, Grafana's HTTP API, PromQL queries, and
filling service values into templates.

There is at most one Grafana connection (an ``integrations`` row of type ``grafana``). Its
service-account token (Viewer role) is encrypted with purpose ``integration`` and only used
server-side: to list dashboards and panels for the pickers, to test the connection, and to
reach Prometheus through Grafana's data source proxy when no Prometheus URL is set.

Embedding modes (``config.mode``):
  proxy   the browser loads Grafana from the hub at /grafana/, signed in through Grafana's
          auth proxy header (app/routers/grafana_proxy.py). The default.
  direct  the browser loads Grafana from its own address (``browser_url`` or ``url``), which
          must allow anonymous viewers and embedding.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy.orm import Session

from .crypto import decrypt_json, encrypt_json
from .db import SessionLocal
from .models import Integration, Service

PURPOSE = "integration"
MODES = ("proxy", "direct")
SUBPATH = "/grafana"  # where the hub serves Grafana in proxy mode


class GrafanaError(Exception):
    pass


@dataclass
class GrafanaConn:
    url: str  # how the hub reaches Grafana, e.g. http://10.0.0.30:3000
    mode: str = "proxy"
    browser_url: str | None = None
    prometheus_url: str | None = None
    verify_tls: bool = True
    admin_as_editor: bool = False
    token: str | None = None
    metrics_dashboards: list = field(default_factory=list)

    @property
    def api_base(self) -> str:
        """Grafana's API answers both at its root and, with serve_from_sub_path, under the
        sub path, so the URL is used as given."""
        return self.url.rstrip("/")

    @property
    def origin(self) -> str:
        """Scheme, host and port only: the proxy adds /grafana/... itself."""
        u = urlparse(self.url)
        return f"{u.scheme}://{u.netloc}"

    @property
    def embed_base(self) -> str:
        """The address the browser loads panels from."""
        if self.mode == "proxy":
            return SUBPATH
        return (self.browser_url or self.url).rstrip("/")


# --- loading and saving ------------------------------------------------------------------------


def get_row(db: Session, kind: str) -> Integration | None:
    return db.query(Integration).filter(Integration.type == kind).one_or_none()


def conn_from_row(row: Integration) -> GrafanaConn:
    cfg = row.config or {}
    secrets = decrypt_json(row.secret_config_enc, PURPOSE, {}) or {}
    return GrafanaConn(
        url=row.url or "",
        mode=cfg.get("mode") if cfg.get("mode") in MODES else "proxy",
        browser_url=cfg.get("browser_url") or None,
        prometheus_url=cfg.get("prometheus_url") or None,
        verify_tls=cfg.get("verify_tls", True),
        admin_as_editor=bool(cfg.get("admin_as_editor")),
        token=secrets.get("token") or None,
        metrics_dashboards=cfg.get("metrics_dashboards") or [],
    )


_conn_cache: tuple[float, GrafanaConn | None] | None = None
CONN_CACHE_SECONDS = 5


def load_conn(fresh: bool = False) -> GrafanaConn | None:
    """The Grafana connection, cached for a few seconds (the proxy asks on every request)."""
    global _conn_cache
    if not fresh and _conn_cache and time.monotonic() - _conn_cache[0] < CONN_CACHE_SECONDS:
        return _conn_cache[1]
    with SessionLocal() as db:
        row = get_row(db, "grafana")
        conn = conn_from_row(row) if row and row.url else None
    _conn_cache = (time.monotonic(), conn)
    return conn


def forget_conn() -> None:
    global _conn_cache, _prom_ds
    _conn_cache = None
    _prom_ds = None


# --- Grafana HTTP API ---------------------------------------------------------------------------


def _client(conn: GrafanaConn, timeout: float = 8) -> httpx.AsyncClient:
    headers = {"Authorization": f"Bearer {conn.token}"} if conn.token else {}
    return httpx.AsyncClient(timeout=timeout, verify=conn.verify_tls, headers=headers, follow_redirects=False)


async def grafana_get(conn: GrafanaConn, path: str, params: dict | None = None) -> Any:
    if not conn.token:
        raise GrafanaError("no service-account token saved (Settings → Integrations)")
    async with _client(conn) as c:
        try:
            r = await c.get(conn.api_base + path, params=params)
        except httpx.HTTPError as exc:
            raise GrafanaError(f"can't reach Grafana: {exc.__class__.__name__}: {exc}") from exc
    if r.status_code in (401, 403):
        raise GrafanaError(f"Grafana refused the token ({r.status_code}); check it is a service-account token with the Viewer role")
    if r.status_code >= 400:
        raise GrafanaError(f"Grafana answered {r.status_code} for {path}")
    try:
        return r.json()
    except ValueError as exc:
        raise GrafanaError(f"{path} did not return JSON; is the URL Grafana's address?") from exc


async def test_conn(conn: GrafanaConn) -> dict:
    """Check health, the token and Prometheus. Each check reports ok + a message."""
    out: dict[str, dict] = {}
    try:
        async with _client(conn) as c:
            r = await c.get(conn.api_base + "/api/health")
        health = r.json()
        out["health"] = {"ok": r.status_code == 200, "message": f"Grafana {health.get('version', '?')}, database {health.get('database', '?')}"}
    except (httpx.HTTPError, ValueError) as exc:
        out["health"] = {"ok": False, "message": f"can't reach Grafana at {conn.url}: {exc.__class__.__name__}"}
        return out
    try:
        me = await grafana_get(conn, "/api/user")
        out["token"] = {"ok": True, "message": f"signed in as {me.get('login') or me.get('name')}"}
    except GrafanaError as exc:
        out["token"] = {"ok": False, "message": str(exc)}
        return out
    try:
        res = await prom_query(conn, "vector(1)")
        out["prometheus"] = {"ok": bool(res), "message": "Prometheus answers queries" + (" (through Grafana)" if not conn.prometheus_url else "")}
    except GrafanaError as exc:
        out["prometheus"] = {"ok": False, "message": str(exc)}
    return out


async def list_dashboards(conn: GrafanaConn, query: str = "") -> list[dict]:
    rows = await grafana_get(conn, "/api/search", {"type": "dash-db", "query": query, "limit": 500})
    return [
        {"uid": d["uid"], "title": d.get("title", d["uid"]), "folder": d.get("folderTitle"), "tags": d.get("tags", [])}
        for d in rows
        if d.get("uid")
    ]


def _flatten_panels(panels: list) -> list[dict]:
    out = []
    for p in panels or []:
        if p.get("type") == "row":
            out.extend(_flatten_panels(p.get("panels", [])))  # collapsed rows hold their panels
            continue
        if "id" in p:
            out.append({"id": p["id"], "title": p.get("title") or f"Panel {p['id']}", "type": p.get("type")})
    return out


async def dashboard_detail(conn: GrafanaConn, uid: str) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", uid):
        raise GrafanaError("bad dashboard uid")
    data = await grafana_get(conn, f"/api/dashboards/uid/{uid}")
    dash = data.get("dashboard", {})
    return {
        "uid": uid,
        "title": dash.get("title", uid),
        "panels": _flatten_panels(dash.get("panels", [])),
        "variables": [v["name"] for v in dash.get("templating", {}).get("list", []) if v.get("name")],
    }


# --- Prometheus ---------------------------------------------------------------------------------

_prom_ds: tuple[float, str] | None = None


async def _prom_datasource_uid(conn: GrafanaConn) -> str:
    """Grafana's default Prometheus data source (or its first one), cached for 5 minutes."""
    global _prom_ds
    if _prom_ds and time.monotonic() - _prom_ds[0] < 300:
        return _prom_ds[1]
    sources = [d for d in await grafana_get(conn, "/api/datasources") if d.get("type") == "prometheus"]
    if not sources:
        raise GrafanaError("Grafana has no Prometheus data source; add one or set a Prometheus URL")
    uid = next((d for d in sources if d.get("isDefault")), sources[0])["uid"]
    _prom_ds = (time.monotonic(), uid)
    return uid


async def prom_query(conn: GrafanaConn, query: str) -> list[tuple[dict, float]]:
    """An instant query. Returns (labels, value) per series; scalars come back as one series."""
    if conn.prometheus_url:
        url, headers = conn.prometheus_url.rstrip("/") + "/api/v1/query", {}
    else:
        if not conn.token:
            raise GrafanaError("set a Prometheus URL, or save a Grafana token so queries can go through Grafana")
        url = f"{conn.api_base}/api/datasources/proxy/uid/{await _prom_datasource_uid(conn)}/api/v1/query"
        headers = {"Authorization": f"Bearer {conn.token}"}
    try:
        async with httpx.AsyncClient(timeout=8, verify=conn.verify_tls) as c:
            r = await c.get(url, params={"query": query}, headers=headers)
    except httpx.HTTPError as exc:
        raise GrafanaError(f"can't reach Prometheus: {exc.__class__.__name__}: {exc}") from exc
    try:
        body = r.json()
    except ValueError as exc:
        raise GrafanaError(f"Prometheus answered {r.status_code} without JSON") from exc
    if body.get("status") != "success":
        raise GrafanaError(f"PromQL error: {body.get('error') or r.status_code}")
    data = body.get("data", {})
    kind, result = data.get("resultType"), data.get("result")
    if kind == "vector":
        return [(s.get("metric", {}), float(s["value"][1])) for s in result]
    if kind == "scalar":
        return [({}, float(result[1]))]
    raise GrafanaError(f"the query returned a {kind}; use an instant vector or scalar")


# --- service values in templates ---------------------------------------------------------------

VAR_RE = re.compile(r"\{\{\s*([a-z_]+)\s*\}\}")


def service_vars(s: Service | None) -> dict[str, str]:
    """Values a template may use: {{ip}}, {{host}}, {{slug}}, {{name}}, {{vmid}}, {{node}}."""
    if not s:
        return {}
    values = {"ip": s.ip, "host": s.host or s.ip, "slug": s.slug, "name": s.name,
              "vmid": s.proxmox_vmid, "node": s.proxmox_node}
    return {k: str(v) for k, v in values.items() if v not in (None, "")}


def fill(template: str, values: dict[str, str]) -> str:
    def sub(m: re.Match) -> str:
        key = m.group(1)
        if key not in values:
            raise GrafanaError(f"{{{{{key}}}}} has no value here" + ("" if values else " (not on a service)"))
        return values[key]

    return VAR_RE.sub(sub, template)


# --- hub tokens (scrape token for /api/metrics, Grafana webhook token) -------------------------


def hub_tokens(db: Session, rotate: str | None = None) -> dict[str, str]:
    """The ``hub_metrics`` row's tokens, generated on first use. ``rotate`` names one to replace.
    The caller commits."""
    import secrets as _secrets

    row = get_row(db, "hub_metrics")
    if not row:
        row = Integration(type="hub_metrics", config={})
        db.add(row)
    tokens = decrypt_json(row.secret_config_enc, PURPOSE, {}) or {}
    changed = False
    for name in ("scrape_token", "webhook_token"):
        if not tokens.get(name) or rotate == name:
            tokens[name] = _secrets.token_urlsafe(32)
            changed = True
    if changed:
        row.secret_config_enc = encrypt_json(tokens, PURPOSE)
    return tokens
