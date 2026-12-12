"""Service groups, services ("sites") and the dashboard layout."""

import re
from datetime import date

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session, object_session, selectinload

from .. import logos
from ..audit import audit
from ..db import SessionLocal, get_db
from ..deps import get_current_user, require_role
from ..models import Bookmark, Doc, Monitor, Service, ServiceDependency, ServiceGroup, User, Widget
from .hub_metrics import firing_alerts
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


STATUS_ORDER = ("down", "warn", "unknown", "up")


def own_status(s: Service) -> str | None:
    """Worst monitor status (down > warn > unknown > up), or None with no monitors."""
    statuses = [m.status for m in s.monitors if m.enabled]
    return min(statuses, key=STATUS_ORDER.index) if statuses else None


def degraded_by(s: Service, by_id: dict[int, Service]) -> list[str]:
    """Names of services this one depends on (directly or through others) that are down,
    nearest first. Lets a card say "degraded, because the NAS is down"."""
    out: list[str] = []
    seen = {s.id}
    queue = [d.depends_on_id for d in s.dependencies]
    while queue:
        dep = by_id.get(queue.pop(0))
        if not dep or dep.id in seen:
            continue
        seen.add(dep.id)
        if own_status(dep) == "down":
            out.append(dep.name)
        queue.extend(d.depends_on_id for d in dep.dependencies)
    return out


def service_out(s: Service, full: bool = False, by_id: dict[int, Service] | None = None) -> dict:
    """``by_id`` (every service, for dependency names and status) is loaded when not given."""
    by_id = by_id if by_id is not None else {}
    data = {
        "id": s.id,
        "group_id": s.group_id,
        "name": s.name,
        "slug": s.slug,
        "icon": s.icon,
        "icon_auto": s.icon_auto,
        "url": s.url,
        "links": s.links or [],
        "description": s.description,
        "ip": s.ip,
        "host": s.host,
        "mac": s.mac,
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
        "maintenance": (
            {"since": s.maintenance_since, "until": s.maintenance_until, "reason": s.maintenance_reason}
            if s.in_maintenance
            else None
        ),
        "status": own_status(s),
        "degraded_by": degraded_by(s, by_id),
        "dependencies": [
            {"id": d.depends_on_id, "kind": d.kind, "name": by_id[d.depends_on_id].name if d.depends_on_id in by_id else None,
             "slug": by_id[d.depends_on_id].slug if d.depends_on_id in by_id else None}
            for d in s.dependencies
        ],
        "monitors": [monitor_brief(m) for m in s.monitors],
        "widgets": [widget_out(w) for w in sorted(s.widgets, key=lambda w: w.position)],
    }
    if full:
        data.update(
            notes=s.notes,
            ports=s.ports or [],
            commands=s.commands or [],
            owner_id=s.owner_id,
            owner=({"id": s.owner.id, "name": s.owner.display_name or s.owner.username} if s.owner else None),
            version=s.version,
            last_updated_on=s.last_updated_on,
            update_notes=s.update_notes,
            dependents=[
                {"id": o.id, "name": o.name, "slug": o.slug, "kind": d.kind}
                for o in by_id.values() for d in o.dependencies if d.depends_on_id == s.id
            ],
            grafana=s.grafana or {},
            wol_broadcast=s.wol_broadcast,
            grafana_alerts=firing_alerts(object_session(s), s.id),
            updated_at=s.updated_at,
            created_at=s.created_at,
        )
    return data


def bookmark_out(b: Bookmark) -> dict:
    return {
        "id": b.id,
        "category": b.category,
        "name": b.name,
        "url": b.url,
        "icon": b.icon,
        "abbr": b.abbr,
        "description": b.description,
        "position": b.position,
    }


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
    return select(Service).options(
        selectinload(Service.monitors), selectinload(Service.widgets), selectinload(Service.dependencies)
    )


def all_services(db: Session) -> dict[int, Service]:
    return {s.id: s for s in db.scalars(_service_query().order_by(Service.position, Service.id))}


# --- dashboard ----------------------------------------------------------------


@router.get("/dashboard")
def dashboard(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    groups = db.scalars(select(ServiceGroup).order_by(ServiceGroup.position, ServiceGroup.id)).all()
    by_id = all_services(db)
    header_widgets = db.scalars(
        select(Widget).where(Widget.service_id.is_(None)).order_by(Widget.position, Widget.id)
    ).all()
    return {
        "groups": [group_out(g) for g in groups],
        "services": [service_out(s, by_id=by_id) for s in by_id.values()],
        "header_widgets": [widget_out(w) for w in header_widgets],
        "bookmarks": [bookmark_out(b) for b in db.scalars(select(Bookmark).order_by(Bookmark.position, Bookmark.id))],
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


# Any scheme with "//" (http, https, smb, ssh, vnc…), which rules out javascript: and data: links.
LINK_URL = r"^[A-Za-z][A-Za-z0-9+.-]*://\S+$"


class LinkIn(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    url: str = Field(pattern=LINK_URL, max_length=1024)
    icon: str | None = Field(default=None, max_length=255)


class PortIn(BaseModel):
    port: int = Field(ge=1, le=65535)
    protocol: str = Field(default="tcp", pattern=r"^(tcp|udp)$")
    label: str | None = Field(default=None, max_length=64)


class CommandIn(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    command: str = Field(min_length=1, max_length=2000)


class DependencyIn(BaseModel):
    id: int
    kind: str = Field(default="depends_on", pattern=r"^(runs_on|depends_on)$")


class ServiceIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    group_id: int | None = None
    icon: str | None = Field(default=None, max_length=512)
    # True: the hub detects the logo (app/logos.py). Left out, it's on when no icon is given.
    icon_auto: bool | None = None
    # Older clients send one URL; it becomes the only link. With links, url is ignored and set
    # to the first link's URL.
    url: str | None = None
    links: list[LinkIn] | None = Field(default=None, max_length=20)
    description: str | None = None
    ip: str | None = None
    host: str | None = Field(default=None, max_length=255)
    ports: list[PortIn] = Field(default=[], max_length=50)
    commands: list[CommandIn] = Field(default=[], max_length=20)
    notes: str | None = None
    tags: list[str] = []
    show_on_dashboard: bool = True
    proxmox: ProxmoxLink | None = None
    owner_id: int | None = None
    version: str | None = Field(default=None, max_length=64)
    last_updated_on: date | None = None
    update_notes: str | None = None
    dependencies: list[DependencyIn] = Field(default=[], max_length=50)
    mac: str | None = Field(default=None, pattern=r"^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$")
    wol_broadcast: str | None = Field(default=None, max_length=255)


def _apply(db: Session, s: Service, body: ServiceIn) -> None:
    previous_icon = s.icon
    data = body.model_dump(exclude={"proxmox", "links", "url", "ports", "commands", "dependencies", "icon", "icon_auto"})
    for k, v in data.items():
        setattr(s, k, v)
    s.icon = (body.icon or "").strip() or None
    s.icon_auto = body.icon_auto if body.icon_auto is not None else not s.icon
    s.mac = body.mac.upper().replace("-", ":") if body.mac else None
    s.wol_broadcast = (body.wol_broadcast or "").strip() or None
    if body.links is not None:
        links = [link.model_dump() for link in body.links]
    elif body.url:
        try:
            links = [LinkIn(label="Web UI", url=body.url).model_dump()]
        except ValidationError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "url must start with a scheme, such as http://") from exc
    else:
        links = []
    s.links = links
    s.url = links[0]["url"] if links else None
    s.ports = [p.model_dump() for p in body.ports]
    s.commands = [c.model_dump() for c in body.commands]
    if body.owner_id is not None and not db.get(User, body.owner_id):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "owner not found")
    p = body.proxmox
    s.proxmox_connection_id = p.connection_id if p else None
    s.proxmox_node = p.node if p else None
    s.proxmox_kind = p.kind if p else None
    s.proxmox_vmid = p.vmid if p else None
    if s.icon_auto:
        found = logos.detect_local(**logos.service_hints(s))
        # Nothing known by name: keep a logo found earlier (such as the site's own favicon).
        s.icon = found.icon or s.icon or previous_icon


def probe_logo_later(service_id: int) -> None:
    """After saving: if no logo was found offline, ask the service itself (page title, favicon)."""
    with SessionLocal() as db:
        s = db.get(Service, service_id)
        if not s or not s.icon_auto or s.icon:
            return
        found = logos.detect_for_service(db, s, allow_probe=True)
        if found.icon:
            s.icon = found.icon
            db.commit()


def _set_dependencies(db: Session, s: Service, deps: list[DependencyIn]) -> None:
    wanted: dict[int, str] = {}
    for d in deps:
        if d.id == s.id:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "a service can't depend on itself")
        if not db.get(Service, d.id):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"dependency {d.id} not found")
        wanted[d.id] = d.kind
    # Update in place rather than replace the list, so an unchanged row isn't deleted and
    # re-inserted with the same key in one flush.
    for existing in list(s.dependencies):
        if existing.depends_on_id in wanted:
            existing.kind = wanted.pop(existing.depends_on_id)
        else:
            s.dependencies.remove(existing)
    for dep_id, kind in wanted.items():
        s.dependencies.append(ServiceDependency(service_id=s.id, depends_on_id=dep_id, kind=kind))


def _get_service(db: Session, key: str) -> Service:
    q = _service_query()
    s = db.scalar(q.where(Service.id == int(key)) if key.isdigit() else q.where(Service.slug == key))
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    return s


@router.get("/services")
def list_services(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    by_id = all_services(db)
    return [service_out(s, by_id=by_id) for s in sorted(by_id.values(), key=lambda s: s.name.lower())]


@router.get("/services/{key}")
def get_service(key: str, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Look up by numeric id or slug."""
    return service_out(_get_service(db, key), full=True, by_id=all_services(db))


@router.post("/services", status_code=201)
def create_service(body: ServiceIn, request: Request, tasks: BackgroundTasks, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    pos = (db.scalar(select(func.max(Service.position)).where(Service.group_id == body.group_id)) or 0) + 1
    s = Service(slug=_slugify(db, body.name), position=pos, created_by=user.id)
    _apply(db, s, body)
    db.add(s)
    db.flush()
    _set_dependencies(db, s, body.dependencies)
    db.commit()
    audit(db, user, "service.create", s.slug, request=request, service_id=s.id)
    if s.icon_auto and not s.icon:
        tasks.add_task(probe_logo_later, s.id)
    return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))


@router.put("/services/{service_id}")
def update_service(
    service_id: int, body: ServiceIn, request: Request, tasks: BackgroundTasks, db: Session = Depends(get_db),
    user: User = Depends(require_role("editor")),
):
    s = _get_service(db, str(service_id))
    if body.name != s.name:
        s.slug = _slugify(db, body.name, exclude_id=s.id)
    _apply(db, s, body)
    _set_dependencies(db, s, body.dependencies)
    db.commit()
    audit(db, user, "service.update", s.slug, request=request, service_id=s.id)
    if s.icon_auto and not s.icon:
        tasks.add_task(probe_logo_later, s.id)
    return service_out(_get_service(db, str(s.id)), full=True, by_id=all_services(db))


@router.delete("/services/{service_id}", status_code=204)
def delete_service(service_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    slug = s.slug
    # Tagged docs still reach other services, so they move to the library instead of going too.
    db.execute(update(Doc).where(Doc.service_id == s.id, func.jsonb_array_length(Doc.tags) > 0).values(service_id=None))
    db.expire(s, ["docs"])
    db.delete(s)
    db.commit()
    audit(db, user, "service.delete", slug, request=request)
