"""Service groups, services ("sites") and the dashboard layout."""

import re

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import Monitor, Service, ServiceGroup, User, Widget
from .widgets import widget_out

router = APIRouter(tags=["services"])


# --- serialisers --------------------------------------------------------------


def monitor_brief(m: Monitor) -> dict:
    return {
        "id": m.id,
        "name": m.name,
        "type": m.type,
        "status": m.status,
        "last_latency_ms": m.last_latency_ms,
        "last_checked": m.last_checked,
        "last_message": m.last_message,
    }


def service_out(s: Service, full: bool = False) -> dict:
    data = {
        "id": s.id,
        "group_id": s.group_id,
        "name": s.name,
        "slug": s.slug,
        "icon": s.icon,
        "url": s.url,
        "description": s.description,
        "ip": s.ip,
        "tags": s.tags or [],
        "position": s.position,
        "show_on_dashboard": s.show_on_dashboard,
        "proxmox": (
            {
                "connection_id": s.proxmox_connection_id,
                "node": s.proxmox_node,
                "kind": s.proxmox_kind,
                "vmid": s.proxmox_vmid,
            }
            if s.proxmox_connection_id and s.proxmox_vmid
            else None
        ),
        "monitors": [monitor_brief(m) for m in s.monitors],
        "widgets": [widget_out(w) for w in sorted(s.widgets, key=lambda w: w.position)],
    }
    if full:
        data["notes"] = s.notes
        data["updated_at"] = s.updated_at
        data["created_at"] = s.created_at
    return data


def group_out(g: ServiceGroup) -> dict:
    return {"id": g.id, "name": g.name, "icon": g.icon, "position": g.position, "collapsed": g.collapsed, "columns": g.columns}


def _slugify(db: Session, name: str, exclude_id: int | None = None) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "service"
    slug, n = base, 2
    while True:
        q = select(Service.id).where(Service.slug == slug)
        if exclude_id:
            q = q.where(Service.id != exclude_id)
        if not db.scalar(q):
            return slug
        slug, n = f"{base}-{n}", n + 1


def _service_query():
    return select(Service).options(selectinload(Service.monitors), selectinload(Service.widgets))


# --- dashboard ----------------------------------------------------------------


@router.get("/dashboard")
def dashboard(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    groups = db.scalars(select(ServiceGroup).order_by(ServiceGroup.position, ServiceGroup.id)).all()
    services = db.scalars(_service_query().order_by(Service.position, Service.id)).all()
    header_widgets = db.scalars(
        select(Widget).where(Widget.service_id.is_(None)).order_by(Widget.position, Widget.id)
    ).all()
    return {
        "groups": [group_out(g) for g in groups],
        "services": [service_out(s) for s in services],
        "header_widgets": [widget_out(w) for w in header_widgets],
    }


class LayoutGroup(BaseModel):
    id: int
    service_ids: list[int]


class LayoutIn(BaseModel):
    groups: list[LayoutGroup]
    ungrouped: list[int] = []


@router.put("/layout")
def save_layout(body: LayoutIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    """Persist drag-and-drop order: group order and service placement in one call."""
    groups = {g.id: g for g in db.scalars(select(ServiceGroup))}
    services = {s.id: s for s in db.scalars(select(Service))}
    for gpos, lg in enumerate(body.groups):
        if lg.id in groups:
            groups[lg.id].position = gpos
        for spos, sid in enumerate(lg.service_ids):
            if sid in services:
                services[sid].group_id = lg.id if lg.id in groups else None
                services[sid].position = spos
    for spos, sid in enumerate(body.ungrouped):
        if sid in services:
            services[sid].group_id = None
            services[sid].position = spos
    db.commit()
    return {"ok": True}


# --- groups ---------------------------------------------------------------------


class GroupIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    icon: str | None = None
    collapsed: bool = False
    columns: int = Field(default=4, ge=1, le=8)


@router.post("/groups", status_code=201)
def create_group(body: GroupIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    pos = (db.scalar(select(func.max(ServiceGroup.position))) or 0) + 1
    g = ServiceGroup(**body.model_dump(), position=pos)
    db.add(g)
    db.commit()
    return group_out(g)


@router.patch("/groups/{group_id}")
def update_group(group_id: int, body: GroupIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    g = db.get(ServiceGroup, group_id)
    if not g:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    for k, v in body.model_dump().items():
        setattr(g, k, v)
    db.commit()
    return group_out(g)


@router.delete("/groups/{group_id}", status_code=204)
def delete_group(group_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    g = db.get(ServiceGroup, group_id)
    if not g:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    db.delete(g)  # services fall back to ungrouped (ON DELETE SET NULL)
    db.commit()


# --- services ---------------------------------------------------------------------


class ProxmoxLink(BaseModel):
    connection_id: int
    node: str
    kind: str = Field(pattern=r"^(lxc|qemu)$")
    vmid: int


class ServiceIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    group_id: int | None = None
    icon: str | None = None
    url: str | None = None
    description: str | None = None
    ip: str | None = None
    notes: str | None = None
    tags: list[str] = []
    show_on_dashboard: bool = True
    proxmox: ProxmoxLink | None = None


def _apply(s: Service, body: ServiceIn) -> None:
    data = body.model_dump(exclude={"proxmox"})
    for k, v in data.items():
        setattr(s, k, v)
    p = body.proxmox
    s.proxmox_connection_id = p.connection_id if p else None
    s.proxmox_node = p.node if p else None
    s.proxmox_kind = p.kind if p else None
    s.proxmox_vmid = p.vmid if p else None


def _get_service(db: Session, key: str) -> Service:
    q = _service_query()
    s = db.scalar(q.where(Service.id == int(key)) if key.isdigit() else q.where(Service.slug == key))
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    return s


@router.get("/services")
def list_services(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return [service_out(s) for s in db.scalars(_service_query().order_by(Service.name))]


@router.get("/services/{key}")
def get_service(key: str, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Look up by numeric id or slug."""
    return service_out(_get_service(db, key), full=True)


@router.post("/services", status_code=201)
def create_service(body: ServiceIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    pos = (db.scalar(select(func.max(Service.position)).where(Service.group_id == body.group_id)) or 0) + 1
    s = Service(slug=_slugify(db, body.name), position=pos, created_by=user.id)
    _apply(s, body)
    db.add(s)
    db.commit()
    audit(db, user, "service.create", s.slug, request=request)
    return service_out(_get_service(db, str(s.id)), full=True)


@router.put("/services/{service_id}")
def update_service(
    service_id: int, body: ServiceIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    s = _get_service(db, str(service_id))
    if body.name != s.name:
        s.slug = _slugify(db, body.name, exclude_id=s.id)
    _apply(s, body)
    db.commit()
    audit(db, user, "service.update", s.slug, request=request)
    return service_out(_get_service(db, str(s.id)), full=True)


@router.delete("/services/{service_id}", status_code=204)
def delete_service(service_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    slug = s.slug
    db.delete(s)
    db.commit()
    audit(db, user, "service.delete", slug, request=request)
