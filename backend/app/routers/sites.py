"""The parts of a service's site beyond its basic record: uptime, maintenance mode, "check all
monitors now", the Activity timeline and service templates."""

import asyncio
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import SessionLocal, get_db
from ..deps import ROLE_RANK, get_current_user, require_role
from ..models import AuditLog, Doc, Monitor, MonitorResult, Service, User, Widget
from ..monitoring import run_check, save_result, snapshot
from ..proxmox import ProxmoxClient, ProxmoxError, load_conn
from ..widgets.templates import TEMPLATE_MAP, TEMPLATES, runbook
from .services import LinkIn, ProxmoxLink, _get_service, _slugify, all_services, service_out

router = APIRouter(tags=["sites"])


def _service_or_404(db: Session, service_id: int) -> Service:
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    return s


# --- uptime ---------------------------------------------------------------------------

WINDOWS = {"24h": 1, "7d": 7, "30d": 30}  # key -> days


@router.get("/services/{service_id}/uptime")
def uptime(service_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Share of checks that were up (warn counts as up) over 24 h, 7 d and 30 d, per monitor and
    for the whole service. Worked out from monitor_results; null where there is no history."""
    _service_or_404(db, service_id)
    monitors = db.scalars(select(Monitor).where(Monitor.service_id == service_id).order_by(Monitor.name)).all()
    if not monitors:
        return {"service": dict.fromkeys(WINDOWS), "monitors": []}
    cols = []
    for key, days in WINDOWS.items():
        since = func.now() - func.make_interval(0, 0, 0, days)  # make_interval(years, months, weeks, days)
        cols.append(func.count().filter(MonitorResult.checked_at > since).label(f"n_{key}"))
        cols.append(func.count().filter(MonitorResult.checked_at > since, MonitorResult.status.in_(("up", "warn"))).label(f"u_{key}"))
    rows = {
        r.monitor_id: r
        for r in db.execute(
            select(MonitorResult.monitor_id, *cols)
            .where(MonitorResult.monitor_id.in_([m.id for m in monitors]),
                   MonitorResult.checked_at > func.now() - func.make_interval(0, 0, 0, 30))
            .group_by(MonitorResult.monitor_id)
        )
    }

    def pct(up: int, n: int) -> float | None:
        return round(up * 100 / n, 2) if n else None

    per_monitor = []
    totals = {k: [0, 0] for k in WINDOWS}
    for m in monitors:
        r = rows.get(m.id)
        entry = {"id": m.id, "name": m.name}
        for k in WINDOWS:
            n, u = (getattr(r, f"n_{k}"), getattr(r, f"u_{k}")) if r else (0, 0)
            entry[k] = pct(u, n)
            if m.enabled:
                totals[k][0] += u
                totals[k][1] += n
        per_monitor.append(entry)
    return {"service": {k: pct(*totals[k]) for k in WINDOWS}, "monitors": per_monitor}


# --- maintenance ----------------------------------------------------------------------


class MaintenanceIn(BaseModel):
    enabled: bool
    until: datetime | None = None
    reason: str | None = Field(default=None, max_length=500)


@router.post("/services/{service_id}/maintenance")
def set_maintenance(
    service_id: int, body: MaintenanceIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    """Switch maintenance on (optionally until a time) or off. Monitors keep running but don't
    alert while it's on; it switches itself off at ``until`` (see monitoring.end_expired_maintenance)."""
    s = _service_or_404(db, service_id)
    if body.enabled:
        until = body.until
        if until is not None:
            if until.tzinfo is None:
                until = until.replace(tzinfo=UTC)
            if until <= datetime.now(UTC):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "the end time is in the past")
        action = "service.maintenance_update" if s.in_maintenance else "service.maintenance_start"
        s.maintenance_since = s.maintenance_since or datetime.now(UTC)
        s.maintenance_until, s.maintenance_reason = until, (body.reason or "").strip() or None
        detail = {"until": until.isoformat() if until else None, "reason": s.maintenance_reason}
    else:
        if not s.in_maintenance:
            return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))
        action, detail = "service.maintenance_end", {"reason": s.maintenance_reason, "automatic": False}
        s.maintenance_since = s.maintenance_until = s.maintenance_reason = None
    db.commit()
    audit(db, user, action, s.slug, detail, request, service_id=s.id)
    return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))


# --- check all monitors now -------------------------------------------------------------


def _snapshots(service_id: int):
    with SessionLocal() as db:
        return [snapshot(m) for m in db.scalars(select(Monitor).where(Monitor.service_id == service_id, Monitor.enabled))]


@router.post("/services/{service_id}/check")
async def check_now(service_id: int, _: User = Depends(require_role("editor"))):
    snaps = await run_in_threadpool(_snapshots, service_id)
    results = await asyncio.gather(*(run_check(m) for m in snaps))
    for m, res in zip(snaps, results, strict=True):
        await run_in_threadpool(save_result, m.id, res)
    return [{"id": m.id, "status": r.status, "latency_ms": r.latency_ms, "message": r.message} for m, r in zip(snaps, results, strict=True)]


# --- activity ---------------------------------------------------------------------------

TITLES = {
    "service.create": "Service created",
    "service.update": "Service settings changed",
    "service.maintenance_start": "Maintenance started",
    "service.maintenance_update": "Maintenance changed",
    "service.maintenance_end": "Maintenance ended",
    "vault.create": "Vault item added",
    "vault.update": "Vault item changed",
    "vault.delete": "Vault item deleted",
    "vault.reveal": "Vault item revealed",
    "vault.copy": "Vault item copied",
    "vault.pin": "Vault item pinned to Overview",
    "vault.unpin": "Vault item unpinned",
    "doc.create": "Doc created",
    "doc.update": "Doc edited",
    "doc.delete": "Doc deleted",
    "doc.vault_links": "Doc linked passwords changed",
    "monitor.down": "Monitor down",
    "monitor.warn": "Monitor warning",
    "monitor.up": "Monitor recovered",
    "proxmox.start": "Guest started",
    "proxmox.stop": "Guest force-stopped",
    "proxmox.shutdown": "Guest shut down",
    "proxmox.reboot": "Guest rebooted",
    "proxmox.suspend": "Guest suspended",
    "proxmox.resume": "Guest resumed",
    "proxmox.backup": "Backup started",
    "proxmox.console": "Console opened",
    "service.grafana": "Metrics dashboard changed",
    "grafana.firing": "Grafana alert firing",
    "grafana.resolved": "Grafana alert resolved",
}
SEVERITY = {"monitor.down": "bad", "monitor.warn": "warn", "monitor.up": "good", "service.maintenance_start": "warn",
            "service.maintenance_end": "good",
            "grafana.firing": "bad", "grafana.resolved": "good"}
# What each audit action is filed under in the timeline's filter.
CATEGORY = {"service": "changes", "vault": "vault", "doc": "docs", "monitor": "monitors", "grafana": "monitors", "proxmox": "proxmox"}


def _audit_entries(service_id: int, limit: int, include_vault: bool) -> list[dict]:
    with SessionLocal() as db:
        q = (
            select(AuditLog, User.username)
            .outerjoin(User, User.id == AuditLog.user_id)
            .where(AuditLog.service_id == service_id)
            .order_by(AuditLog.created_at.desc())
            .limit(limit)
        )
        if not include_vault:
            q = q.where(~AuditLog.action.like("vault.%"))
        out = []
        for a, username in db.execute(q):
            prefix = a.action.split(".", 1)[0]
            category = "maintenance" if "maintenance" in a.action else CATEGORY.get(prefix, "changes")
            out.append({
                "at": a.created_at,
                "source": "hub",
                "category": category,
                "action": a.action,
                "title": TITLES.get(a.action, a.action),
                "target": a.target,
                "user": username,
                "detail": a.detail or {},
                "severity": SEVERITY.get(a.action, "info"),
            })
        return out


def _guest_of(service_id: int) -> tuple[int, int] | None:
    with SessionLocal() as db:
        s = db.get(Service, service_id)
        if not s:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
        return (s.proxmox_connection_id, s.proxmox_vmid) if s.proxmox_connection_id and s.proxmox_vmid else None


async def _task_entries(conn_id: int, vmid: int, limit: int) -> list[dict]:
    """Proxmox tasks for the guest (backups, starts, stops…), from the cluster task list."""
    info = await run_in_threadpool(load_conn, conn_id)
    if not info:
        return []
    tasks = await asyncio.wait_for(ProxmoxClient(info).request("GET", "/cluster/tasks"), 10) or []
    out = []
    for t in tasks:
        if str(t.get("id", "")) != str(vmid):
            continue
        ok = t.get("status") in (None, "OK") or str(t.get("status", "")).startswith("WARNINGS")
        out.append({
            "at": datetime.fromtimestamp(t.get("starttime", 0), UTC),
            "source": "proxmox",
            "category": "proxmox",
            "action": f"task.{t.get('type')}",
            "title": f"Proxmox task: {t.get('type')}",
            "target": t.get("node"),
            "user": t.get("user"),
            "detail": {"upid": t.get("upid"), "node": t.get("node"), "status": t.get("status"),
                       "endtime": t.get("endtime"), "running": "endtime" not in t},
            "severity": "info" if ok else "bad",
        })
    return out[:limit]


@router.get("/services/{service_id}/activity")
async def activity(service_id: int, limit: int = 100, user: User = Depends(get_current_user)):
    """One timeline for the service, newest first: hub events (edits, vault, docs, power
    actions, consoles, maintenance, monitor outages and recoveries) and the linked guest's
    Proxmox tasks. Vault events are left out for viewers, who can't see the vault."""
    limit = max(1, min(limit, 500))
    guest = await run_in_threadpool(_guest_of, service_id)
    include_vault = ROLE_RANK.get(user.role, 0) >= ROLE_RANK["editor"]
    entries = await run_in_threadpool(_audit_entries, service_id, limit, include_vault)
    proxmox_error = None
    if guest:
        try:
            entries += await _task_entries(guest[0], guest[1], limit)
        except (ProxmoxError, OSError, TimeoutError) as exc:
            proxmox_error = str(exc) or exc.__class__.__name__
    entries.sort(key=lambda e: e["at"], reverse=True)
    return {"entries": entries[:limit], "proxmox_error": proxmox_error}


# --- templates --------------------------------------------------------------------------


@router.get("/service-templates")
def list_templates(_: User = Depends(get_current_user)):
    return [t.meta() for t in TEMPLATES]


class FromTemplateIn(BaseModel):
    template: str
    name: str | None = Field(default=None, max_length=128)
    group_id: int | None = None
    # Either the app's URL, or a host (IP or name) to which the template adds its usual port.
    url: str | None = None
    host: str | None = Field(default=None, max_length=255)
    proxmox: ProxmoxLink | None = None


@router.post("/services/from-template", status_code=201)
def create_from_template(
    body: FromTemplateIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    """Create a service with the template's icon, tags, a widget of the right type, an HTTP
    monitor on the usual port and a starter runbook. The widget's API key is left for the user
    to fill in."""
    t = TEMPLATE_MAP.get(body.template)
    if not t:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "unknown template")
    host = (body.host or "").strip() or None
    url = (body.url or "").strip() or (f"{t.scheme}://{host}:{t.port}" if host else None)
    if url:
        try:
            LinkIn(label="Web UI", url=url)
        except ValueError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "url must start with a scheme, such as http://") from exc
    name = (body.name or "").strip() or t.name
    pos = (db.scalar(select(func.max(Service.position)).where(Service.group_id == body.group_id)) or 0) + 1
    s = Service(
        name=name, slug=_slugify(db, name), group_id=body.group_id, icon=t.icon, description=t.description,
        tags=list(t.tags), url=url, links=[{"label": "Web UI", "url": url, "icon": None}] if url else [],
        host=host, ports=[{"port": t.port, "protocol": "tcp", "label": "Web UI"}], update_notes=t.update_notes or None,
        position=pos, created_by=user.id,
    )
    if body.proxmox:
        p = body.proxmox
        s.proxmox_connection_id, s.proxmox_node, s.proxmox_kind, s.proxmox_vmid = p.connection_id, p.node, p.kind, p.vmid
    db.add(s)
    db.flush()
    if t.widget:
        db.add(Widget(service_id=s.id, type=t.widget, area="card", config={}, position=1))
    if url:
        db.add(Monitor(service_id=s.id, name=f"{t.name} web", type="http", target=url.rstrip("/") + t.health_path,
                       config={"verify_tls": False} if t.scheme == "https" else {}))
    db.add(Doc(service_id=s.id, title="Runbook", content=runbook(t, name), position=1, updated_by=user.id))
    db.commit()
    audit(db, user, "service.create", s.slug, {"template": t.key}, request, service_id=s.id)
    return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))
