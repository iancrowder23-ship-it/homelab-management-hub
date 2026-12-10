"""Integrations (Phase 3): the Grafana connection, the dashboard and panel pickers, the Metrics
page's dashboards, a service's Metrics-tab dashboard, and the hub's own tokens (the /api/metrics
scrape token and the Grafana alert webhook token)."""

import re

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import get_current_user, require_role
from ..grafana import (
    PURPOSE,
    GrafanaConn,
    GrafanaError,
    conn_from_row,
    dashboard_detail,
    forget_conn,
    get_row,
    hub_tokens,
    list_dashboards,
    load_conn,
    test_conn,
)
from ..models import Integration, Service, User
from .services import _get_service, all_services, service_out

router = APIRouter(tags=["integrations"])

UID = r"^[A-Za-z0-9_-]{1,64}$"
VAR_NAME = r"^[A-Za-z0-9_]{1,64}$"


def grafana_out(row: Integration | None) -> dict:
    if not row or not row.url:
        return {"configured": False}
    c = conn_from_row(row)
    return {
        "configured": True,
        "url": c.url,
        "mode": c.mode,
        "browser_url": c.browser_url,
        "prometheus_url": c.prometheus_url,
        "verify_tls": c.verify_tls,
        "admin_as_editor": c.admin_as_editor,
        "token_set": bool(c.token),
        "metrics_dashboards": c.metrics_dashboards,
    }


@router.get("/integrations/grafana")
def get_grafana(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return grafana_out(get_row(db, "grafana"))


class GrafanaIn(BaseModel):
    url: str = Field(pattern=r"^https?://\S+$", max_length=1024)
    mode: str = Field(default="proxy", pattern=r"^(proxy|direct)$")
    browser_url: str | None = Field(default=None, pattern=r"^(https?://\S+)?$", max_length=1024)
    prometheus_url: str | None = Field(default=None, pattern=r"^(https?://\S+)?$", max_length=1024)
    verify_tls: bool = True
    admin_as_editor: bool = False
    # Left empty, the stored token is kept.
    token: str | None = Field(default=None, max_length=512)


@router.put("/integrations/grafana")
def put_grafana(body: GrafanaIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    row = get_row(db, "grafana")
    created = row is None
    if created:
        row = Integration(type="grafana", config={})
        db.add(row)
    secrets = decrypt_json(row.secret_config_enc, PURPOSE, {}) or {}
    if body.token:
        secrets["token"] = body.token.strip()
    row.url = body.url.rstrip("/")
    row.config = {
        **(row.config or {}),
        "mode": body.mode,
        "browser_url": (body.browser_url or "").rstrip("/") or None,
        "prometheus_url": (body.prometheus_url or "").rstrip("/") or None,
        "verify_tls": body.verify_tls,
        "admin_as_editor": body.admin_as_editor,
    }
    row.secret_config_enc = encrypt_json(secrets, PURPOSE) if secrets else None
    db.commit()
    forget_conn()
    audit(db, admin, "integration.grafana_create" if created else "integration.grafana_update", row.url,
          {"mode": body.mode, "token_changed": bool(body.token)}, request)
    return grafana_out(row)


@router.delete("/integrations/grafana", status_code=204)
def delete_grafana(request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    row = get_row(db, "grafana")
    if row:
        db.delete(row)
        db.commit()
        forget_conn()
        audit(db, admin, "integration.grafana_delete", row.url, request=request)


def _conn_or_400() -> GrafanaConn:
    conn = load_conn(fresh=True)
    if not conn:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Grafana is not connected (Settings → Integrations)")
    return conn


@router.post("/integrations/grafana/test")
async def test_grafana(_: User = Depends(require_role("admin"))):
    conn = await run_in_threadpool(_conn_or_400)
    checks = await test_conn(conn)
    return {"ok": all(c["ok"] for c in checks.values()) and "token" in checks, "checks": checks}


@router.get("/integrations/grafana/embed")
def grafana_embed(_: User = Depends(get_current_user)):
    """What the browser needs to embed panels: no secrets, readable by every signed-in user.
    It also decides whether the sidebar shows Metrics."""
    conn = load_conn()
    if not conn:
        return {"connected": False}
    return {"connected": True, "mode": conn.mode, "base": conn.embed_base, "metrics_dashboards": conn.metrics_dashboards}


async def _grafana_call(fn, *args):
    conn = await run_in_threadpool(_conn_or_400)
    try:
        return await fn(conn, *args)
    except GrafanaError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc


@router.get("/integrations/grafana/dashboards")
async def grafana_dashboards(q: str = "", _: User = Depends(require_role("editor"))):
    return await _grafana_call(list_dashboards, q[:100])


@router.get("/integrations/grafana/dashboards/{uid}")
async def grafana_dashboard(uid: str, _: User = Depends(require_role("editor"))):
    return await _grafana_call(dashboard_detail, uid)


# --- the Metrics page's dashboards and a service's Metrics tab --------------------------------


class DashboardRef(BaseModel):
    uid: str = Field(pattern=UID)
    title: str = Field(min_length=1, max_length=128)
    vars: dict[str, str] = Field(default={}, max_length=20)


class MetricsDashboardsIn(BaseModel):
    dashboards: list[DashboardRef] = Field(max_length=20)


@router.put("/integrations/grafana/metrics-dashboards")
def put_metrics_dashboards(body: MetricsDashboardsIn, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    row = get_row(db, "grafana")
    if not row:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Grafana is not connected")
    row.config = {**(row.config or {}), "metrics_dashboards": [d.model_dump() for d in body.dashboards]}
    db.commit()
    forget_conn()
    return {"metrics_dashboards": row.config["metrics_dashboards"]}


class ServiceGrafanaIn(BaseModel):
    dashboard_uid: str | None = Field(default=None, pattern=UID)
    dashboard_title: str | None = Field(default=None, max_length=128)
    # Dashboard variables, values may use {{ip}}, {{host}}, {{slug}}, {{name}}, {{vmid}}, {{node}}.
    vars: dict[str, str] = Field(default={}, max_length=20)


@router.put("/services/{service_id}/grafana")
def put_service_grafana(
    service_id: int, body: ServiceGrafanaIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    for name, value in body.vars.items():
        if not re.match(VAR_NAME, name) or len(value) > 256:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"bad variable {name!r}")
    s.grafana = body.model_dump() if body.dashboard_uid else {}
    db.commit()
    audit(db, user, "service.grafana", s.slug, {"dashboard": body.dashboard_title or body.dashboard_uid}, request, service_id=s.id)
    return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))


# --- hub tokens ----------------------------------------------------------------------------------


@router.post("/integrations/hub-tokens")
def reveal_hub_tokens(request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    """The /api/metrics scrape token and the Grafana webhook token. A POST, because it's a
    reveal: it is audited, like vault reveals."""
    tokens = hub_tokens(db)
    db.commit()
    audit(db, admin, "integration.tokens_shown", None, request=request)
    return tokens


class RotateIn(BaseModel):
    token: str = Field(pattern=r"^(scrape_token|webhook_token)$")


@router.post("/integrations/hub-tokens/rotate")
def rotate_hub_token(body: RotateIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    tokens = hub_tokens(db, rotate=body.token)
    db.commit()
    audit(db, admin, "integration.token_rotated", body.token, request=request)
    return tokens

