"""Widget CRUD and data. Secret config fields (API keys) are encrypted at rest and never
sent back to the browser; the form only learns which ones are set."""

import asyncio
import json
import time

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import cloudflare as cf
from ..crypto import decrypt_json, encrypt_json
from ..db import SessionLocal, get_db
from ..deps import get_current_user, require_role
from ..grafana import GrafanaError, fill, load_conn, prom_query, service_vars
from ..models import Monitor, Service, User, Widget
from ..proxmox import cluster_resources, load_all_conns
from ..widgets.engine import WidgetError, run_api_widget
from ..widgets.registry import REGISTRY, secret_field_names

router = APIRouter(tags=["widgets"])

PURPOSE = "widget"
_CACHE: dict[int, tuple[float, dict]] = {}
CACHE_SECONDS = 15


def clear_widget_cache() -> None:
    _CACHE.clear()


def widget_out(w: Widget) -> dict:
    secrets = decrypt_json(w.secret_config_enc, PURPOSE, {}) or {}
    return {
        "id": w.id,
        "service_id": w.service_id,
        "type": w.type,
        "title": w.title,
        "area": w.area,
        "position": w.position,
        "config": w.config or {},
        "secrets_set": sorted(k for k, v in secrets.items() if v not in (None, "")),
    }


class WidgetIn(BaseModel):
    type: str
    title: str | None = None
    service_id: int | None = None
    area: str = Field(default="card", pattern=r"^(card|header)$")
    # All field values, secret ones included. Secret fields left empty keep their stored value.
    config: dict = {}


def _split(body: WidgetIn, existing_secrets: dict) -> tuple[dict, dict]:
    if body.type not in REGISTRY:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown widget type {body.type!r}")
    secret_names = secret_field_names(body.type)
    plain = {k: v for k, v in body.config.items() if k not in secret_names}
    secrets = dict(existing_secrets)
    for name in secret_names:
        v = body.config.get(name)
        if v not in (None, ""):
            secrets[name] = v
    return plain, secrets


@router.get("/widgets/types")
def widget_types(_: User = Depends(get_current_user)):
    return [d.meta() for d in REGISTRY.values()]


@router.post("/widgets", status_code=201)
def create_widget(body: WidgetIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    if body.service_id and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    plain, secrets = _split(body, {})
    pos = (db.scalar(select(func.max(Widget.position)).where(Widget.service_id == body.service_id)) or 0) + 1
    w = Widget(
        type=body.type,
        title=body.title,
        service_id=body.service_id,
        area="card" if body.service_id else "header",
        config=plain,
        secret_config_enc=encrypt_json(secrets, PURPOSE) if secrets else None,
        position=pos,
    )
    db.add(w)
    db.commit()
    return widget_out(w)


class OrderIn(BaseModel):
    ids: list[int]


# Declared before /widgets/{widget_id} so "order" is not parsed as an id.
@router.put("/widgets/order")
def reorder_widgets(body: OrderIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    widgets = {w.id: w for w in db.scalars(select(Widget).where(Widget.id.in_(body.ids)))}
    for pos, wid in enumerate(body.ids):
        if wid in widgets:
            widgets[wid].position = pos
    db.commit()
    return {"ok": True}


@router.put("/widgets/{widget_id}")
def update_widget(widget_id: int, body: WidgetIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    w = db.get(Widget, widget_id)
    if not w:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    existing = decrypt_json(w.secret_config_enc, PURPOSE, {}) if body.type == w.type else {}
    plain, secrets = _split(body, existing or {})
    w.type, w.title, w.config = body.type, body.title, plain
    w.secret_config_enc = encrypt_json(secrets, PURPOSE) if secrets else None
    db.commit()
    _CACHE.pop(w.id, None)
    return widget_out(w)


@router.delete("/widgets/{widget_id}", status_code=204)
def delete_widget(widget_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    w = db.get(Widget, widget_id)
    if not w:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    db.delete(w)
    db.commit()
    _CACHE.pop(widget_id, None)


# --- data -----------------------------------------------------------------------


def _load_for_run(widget_id: int) -> tuple[str, dict, dict] | None:
    """(type, merged config, the service's template values)."""
    with SessionLocal() as db:
        w = db.get(Widget, widget_id)
        if not w:
            return None
        cfg = {**(w.config or {}), **(decrypt_json(w.secret_config_enc, PURPOSE, {}) or {})}
        svc = db.get(Service, w.service_id) if w.service_id else None
        if not cfg.get("url") and svc:
            cfg["url"] = svc.url
        return w.type, cfg, service_vars(svc)


async def _promql(cfg: dict, values: dict) -> list[dict]:
    """The PromQL widget: one value per query; several series are added up."""
    conn = await run_in_threadpool(load_conn)
    if not conn:
        raise WidgetError("Grafana is not connected (Settings → Integrations)")
    more = cfg.get("more") or []
    if isinstance(more, str):
        more = json.loads(more or "[]")
    specs = [{"label": cfg.get("label") or "Value", "query": cfg.get("query"), "fmt": cfg.get("fmt")}, *more]
    items = []
    for spec in specs[:6]:
        if not spec.get("query"):
            raise WidgetError("no query set")
        try:
            series = await prom_query(conn, fill(str(spec["query"]), values))
        except GrafanaError as exc:
            raise WidgetError(str(exc)) from exc
        value = sum(v for _, v in series) if series else None
        fmt = spec.get("fmt") or "number"
        if isinstance(value, float) and fmt in ("number", "percent"):
            value = round(value, 2 if abs(value) < 10 else 1)
        items.append({"label": spec.get("label") or "Value", "value": value, "fmt": fmt})
    return items


def _monitor_counts() -> list[dict]:
    with SessionLocal() as db:
        rows = dict(db.execute(select(Monitor.status, func.count()).where(Monitor.enabled).group_by(Monitor.status)).all())
    return [
        {"label": "Up", "value": rows.get("up", 0), "fmt": "number", "tone": "good"},
        {"label": "Warn", "value": rows.get("warn", 0), "fmt": "number", "tone": "warn"},
        {"label": "Down", "value": rows.get("down", 0), "fmt": "number", "tone": "bad"},
    ]


async def _proxmox_summary(cfg: dict) -> list[dict]:
    conns = await run_in_threadpool(load_all_conns)
    if cfg.get("connection_id"):
        conns = [c for c in conns if c.id == int(cfg["connection_id"])]
    if not conns:
        raise WidgetError("no Proxmox connection configured (Settings → Proxmox)")
    results = await asyncio.gather(*(cluster_resources(c) for c in conns))
    errors = [r["error"] for r in results if r["error"]]
    if errors and len(errors) == len(results):
        raise WidgetError(errors[0])
    guests = [g for r in results for g in r["guests"] if not g.get("template")]
    nodes = [n for r in results for n in r["nodes"] if n.get("status") == "online"]
    maxcpu = sum(n.get("maxcpu", 0) for n in nodes) or 1
    cpu = sum(n.get("cpu", 0) * n.get("maxcpu", 0) for n in nodes) / maxcpu
    mem, maxmem = sum(n.get("mem", 0) for n in nodes), sum(n.get("maxmem", 0) for n in nodes) or 1
    return [
        {"label": "Running", "value": f"{sum(g.get('status') == 'running' for g in guests)}/{len(guests)}", "fmt": "text"},
        {"label": "CPU", "value": round(cpu * 100, 1), "fmt": "percent"},
        {"label": "RAM", "value": round(mem / maxmem * 100, 1), "fmt": "percent"},
    ]


async def _cloudflare_traffic(cfg: dict) -> list[dict]:
    conn = await run_in_threadpool(cf.load_conn)
    if not conn:
        raise WidgetError("Cloudflare is not connected (Settings → Integrations)")
    zones = await cf.zones(conn)
    if cfg.get("zone"):
        zones = [z for z in zones if z["name"] == str(cfg["zone"]).strip().lower()]
        if not zones:
            raise WidgetError(f"no zone called {cfg['zone']}")
    results = await asyncio.gather(*(cf.traffic(conn, z["id"]) for z in zones))
    req = sum(r["totals"]["requests"] for r in results)
    cached = sum(r["totals"]["cached_requests"] for r in results)
    return [
        {"label": "Requests", "value": req, "fmt": "number"},
        {"label": "Cached", "value": round(cached / req * 100, 1) if req else None, "fmt": "percent"},
        {"label": "Bandwidth", "value": sum(r["totals"]["bytes"] for r in results), "fmt": "bytes"},
        {"label": "Threats", "value": sum(r["totals"]["threats"] for r in results), "fmt": "number"},
    ]


async def _cloudflare_tunnels(cfg: dict) -> list[dict]:
    conn = await run_in_threadpool(cf.load_conn)
    if not conn:
        raise WidgetError("Cloudflare is not connected (Settings → Integrations)")
    tunnels = await cf.tunnels(conn)
    if cfg.get("tunnel"):
        tunnels = [t for t in tunnels if t["name"] == cfg["tunnel"] or t["id"] == cfg["tunnel"]]
        if not tunnels:
            raise WidgetError(f"no tunnel called {cfg['tunnel']}")
    if len(tunnels) == 1:
        t = tunnels[0]
        tone = {"healthy": "good", "degraded": "warn"}.get(t["status"], "bad")
        return [
            {"label": "Status", "value": t["status"], "fmt": "text", "tone": tone},
            {"label": "Connections", "value": len(t["connections"]), "fmt": "number"},
        ]
    count = lambda *s: sum(1 for t in tunnels if t["status"] in s)  # noqa: E731
    return [
        {"label": "Healthy", "value": count("healthy"), "fmt": "number", "tone": "good"},
        {"label": "Degraded", "value": count("degraded"), "fmt": "number", "tone": "warn"},
        {"label": "Down", "value": count("down", "inactive"), "fmt": "number", "tone": "bad"},
    ]


@router.get("/widgets/{widget_id}/data")
async def widget_data(widget_id: int, _: User = Depends(get_current_user)):
    cached = _CACHE.get(widget_id)
    if cached and time.time() - cached[0] < CACHE_SECONDS:
        return cached[1]
    loaded = await run_in_threadpool(_load_for_run, widget_id)
    if not loaded:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    wtype, cfg, values = loaded
    defn = REGISTRY.get(wtype)
    if not defn:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown widget type {wtype!r}")
    try:
        if defn.kind == "api":
            items = await run_api_widget(defn, cfg)
        elif wtype == "proxmox":
            items = await _proxmox_summary(cfg)
        elif wtype == "promql":
            items = await _promql(cfg, values)
        elif wtype == "cloudflare":
            items = await _cloudflare_traffic(cfg)
        elif wtype == "cloudflare_tunnels":
            items = await _cloudflare_tunnels(cfg)
        elif wtype == "monitors":
            items = await run_in_threadpool(_monitor_counts)
        else:
            items = []
        result = {"items": items, "error": None}
    except Exception as exc:  # noqa: BLE001 - widget errors are shown on the card
        result = {"items": [], "error": str(exc) or exc.__class__.__name__}
    _CACHE[widget_id] = (time.time(), result)
    return result
