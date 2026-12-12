"""Global (admin-editable) appearance/layout settings, global search, the audit log and the
hub-wide maintenance window."""

import csv
import io
import json
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import ROLE_RANK, get_current_user, require_role
from ..look import LOOK_DEFAULTS, LookIn
from ..maintenance import clear_window, hub_window, next_open, open_windows, save_windows, set_window, windows
from ..models import AppSetting, AuditLog, Bookmark, Doc, Service, User, VaultItem
from .backgrounds import BackgroundStyle, check_source

router = APIRouter(tags=["settings"])

# Longest admin custom CSS accepted.
MAX_CUSTOM_CSS = 20_000

DEFAULT_APPEARANCE = {
    "title": "Homelab Hub",
    # theme, accent, palette, font, text size, card_style (density), corners, card layout and
    # clock format: the hub's defaults, which each user can override (app/look.py).
    **LOOK_DEFAULTS,
    "wallpaper": "aurora",  # preset name, an uploaded image ("bg:<id>") or an image URL
    "wallpaper_dark": "",  # optional different background while the dark theme is on
    "background": BackgroundStyle().model_dump(),  # how a custom image is fitted
    "glass_blur": 24,
    "glass_opacity": 0.55,
    "show_descriptions": True,
    "custom_css": "",  # admin-only extra CSS, applied after the built-in styles
}


@router.get("/settings")
def get_settings(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    row = db.get(AppSetting, "appearance")
    return {"appearance": {**DEFAULT_APPEARANCE, **(row.value if row else {})}}


@router.put("/settings/appearance")
def put_appearance(body: dict, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    clean = {k: v for k, v in body.items() if k in DEFAULT_APPEARANCE}
    look = {k: clean[k] for k in LOOK_DEFAULTS if k in clean}
    try:
        checked = LookIn.model_validate(look).model_dump(exclude_none=True)
    except ValidationError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    for k in look:
        if k not in checked:  # None is not a valid hub default
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"{k} needs a value")
    clean.update(checked)
    if "custom_css" in clean:
        css = clean["custom_css"]
        if not isinstance(css, str) or len(css) > MAX_CUSTOM_CSS:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"Custom CSS must be text, at most {MAX_CUSTOM_CSS} characters")
    for key in ("wallpaper", "wallpaper_dark"):
        if key in clean:
            if not isinstance(clean[key], str):
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"{key} must be text")
            check_source(clean[key])
    if "background" in clean:
        try:
            clean["background"] = BackgroundStyle.model_validate(clean["background"] or {}).model_dump()
        except ValidationError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    row = db.get(AppSetting, "appearance")
    if row:
        row.value = {**row.value, **clean}
    else:
        row = AppSetting(key="appearance", value=clean)
        db.add(row)
    db.commit()
    return {**DEFAULT_APPEARANCE, **row.value}


@router.get("/search")
def search(q: str, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    q = q.strip()
    if not q:
        return []
    like = f"%{q}%"
    out: list[dict] = []
    for s in db.scalars(
        select(Service)
        .where(or_(Service.name.ilike(like), Service.description.ilike(like), Service.ip.ilike(like), Service.host.ilike(like), Service.url.ilike(like)))
        .limit(15)
    ):
        out.append({"kind": "service", "title": s.name, "subtitle": s.url or s.host or s.ip, "slug": s.slug, "icon": s.icon, "url": s.url})
    for d, s in db.execute(
        select(Doc, Service).outerjoin(Service).where(or_(Doc.title.ilike(like), Doc.content.ilike(like))).limit(15)
    ):
        out.append({"kind": "doc", "title": d.title, "subtitle": s.name if s else "Documents", "slug": s.slug if s else None,
                    "doc_id": d.id})
    for b in db.scalars(
        select(Bookmark).where(or_(Bookmark.name.ilike(like), Bookmark.url.ilike(like), Bookmark.category.ilike(like))).limit(10)
    ):
        out.append({"kind": "bookmark", "title": b.name, "subtitle": b.description or b.url, "icon": b.icon, "url": b.url,
                    "category": b.category})
    if ROLE_RANK[user.role] >= ROLE_RANK["editor"]:
        for v, s in db.execute(select(VaultItem, Service).outerjoin(Service).where(VaultItem.name.ilike(like)).limit(10)):
            out.append({"kind": "vault", "title": v.name, "subtitle": f"{s.name if s else 'Shared'} · {v.type}",
                        "slug": s.slug if s else None, "vault_id": v.id, "vault_type": v.type})
    return out


# --- audit log ------------------------------------------------------------------------


def _audit_query(user: str | None, action: str | None, since: datetime | None, until: datetime | None):
    q = select(AuditLog, User.username).outerjoin(User, User.id == AuditLog.user_id)
    if user == "(system)":
        q = q.where(AuditLog.user_id.is_(None))
    elif user:
        q = q.where(User.username == user)
    if action:
        # "vault." matches every vault action; anything else is a prefix too ("auth.login" also
        # finds "auth.login_failed").
        q = q.where(AuditLog.action.startswith(action, autoescape=True))
    if since:
        q = q.where(AuditLog.created_at >= since)
    if until:
        q = q.where(AuditLog.created_at < until)
    return q


def _audit_row(a: AuditLog, name: str | None) -> dict:
    return {"id": a.id, "user": name, "action": a.action, "target": a.target, "detail": a.detail, "ip": a.ip,
            "created_at": a.created_at}


@router.get("/audit")
def audit_log(
    user: str | None = None,
    action: str | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    before: int | None = Query(default=None, description="only entries older than this id (the previous page's next_before)"),
    limit: int = 100,
    db: Session = Depends(get_db),
    _: User = Depends(require_role("admin")),
):
    """Newest first, a page at a time. Pass ``next_before`` back as ``before`` for the next page."""
    limit = max(1, min(limit, 500))
    q = _audit_query(user, action, since, until)
    if before is not None:
        q = q.where(AuditLog.id < before)
    rows = db.execute(q.order_by(AuditLog.id.desc()).limit(limit + 1)).all()
    entries = [_audit_row(a, name) for a, name in rows[:limit]]
    return {"entries": entries, "next_before": entries[-1]["id"] if len(rows) > limit else None}


@router.get("/audit/facets")
def audit_facets(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    """Choices for the filters: every user and action that appears in the log."""
    users = db.scalars(select(User.username).join(AuditLog, AuditLog.user_id == User.id).distinct().order_by(User.username)).all()
    actions = db.scalars(select(AuditLog.action).distinct().order_by(AuditLog.action)).all()
    return {"users": list(users), "actions": list(actions)}


@router.get("/audit.csv")
def audit_csv(
    user: str | None = None,
    action: str | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    db: Session = Depends(get_db),
    _: User = Depends(require_role("admin")),
):
    """The filtered log as CSV (up to 100,000 rows, newest first)."""
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["id", "time", "user", "action", "target", "ip", "detail"])
    q = _audit_query(user, action, since, until).order_by(AuditLog.id.desc()).limit(100_000)
    for a, name in db.execute(q):
        w.writerow([a.id, a.created_at.isoformat(), name or "", a.action, a.target or "", a.ip or "",
                    json.dumps(a.detail or {}, default=str, separators=(",", ":"))])
    name = f"homelab-hub-audit-{datetime.now(UTC):%Y%m%d-%H%M}.csv"
    return Response(buf.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# --- hub-wide maintenance -------------------------------------------------------------


class HubMaintenanceIn(BaseModel):
    enabled: bool
    until: datetime | None = None
    reason: str | None = Field(default=None, max_length=500)


@router.get("/maintenance")
def get_hub_maintenance(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Everyone sees the banner, so any signed-in user may read it. ``windows`` are the
    recurring windows open right now."""
    return {"maintenance": hub_window(db),
            "windows": [{"id": w["id"], "name": w.get("name"), "closes_at": w["closes_at"], "service_ids": w.get("service_ids") or []}
                        for w in open_windows(db)]}


@router.post("/maintenance")
def set_hub_maintenance(body: HubMaintenanceIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    """Silence every monitor and Grafana alert, optionally until a time (admin)."""
    current = hub_window(db)
    if body.enabled:
        until = body.until
        if until is not None:
            if until.tzinfo is None:
                until = until.replace(tzinfo=UTC)
            if until <= datetime.now(UTC):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "the end time is in the past")
        since = datetime.fromisoformat(current["since"]) if current else datetime.now(UTC)
        reason = (body.reason or "").strip() or None
        set_window(db, since, until, reason, user.username)
        db.commit()
        audit(db, user, "hub.maintenance_update" if current else "hub.maintenance_start", "hub",
              {"until": until.isoformat() if until else None, "reason": reason}, request)
    elif current:
        clear_window(db)
        db.commit()
        audit(db, user, "hub.maintenance_end", "hub", {"reason": current.get("reason"), "automatic": False}, request)
    return {"maintenance": hub_window(db)}


# --- recurring maintenance windows ------------------------------------------------------------


class WindowIn(BaseModel):
    id: str | None = Field(default=None, max_length=16)
    name: str = Field(min_length=1, max_length=80)
    days: list[int] = Field(min_length=1, max_length=7)
    start: str = Field(pattern=r"^([01]?\d|2[0-3]):[0-5]\d$")
    minutes: int = Field(ge=5, le=24 * 60)
    timezone: str = Field(default="UTC", max_length=64)
    service_ids: list[int] = []
    enabled: bool = True


class WindowsIn(BaseModel):
    windows: list[WindowIn] = Field(max_length=50)


def _windows_out(db: Session) -> dict:
    open_ids = {w["id"] for w in open_windows(db)}
    return {"windows": [{**w, "open": w.get("id") in open_ids, "next_open": next_open(w)} for w in windows(db)]}


@router.get("/maintenance/windows")
def get_windows(db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    return _windows_out(db)


@router.put("/maintenance/windows")
def put_windows(body: WindowsIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    """Replace the list of recurring windows (admin)."""
    import secrets as _secrets
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    items = []
    for w in body.windows:
        try:
            ZoneInfo(w.timezone)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown time zone {w.timezone!r}") from exc
        if any(d < 0 or d > 6 for d in w.days):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "days are 0 (Monday) to 6 (Sunday)")
        items.append({**w.model_dump(), "id": w.id or _secrets.token_hex(4), "days": sorted(set(w.days)),
                      "service_ids": sorted(set(w.service_ids))})
    save_windows(db, items)
    db.commit()
    audit(db, user, "hub.maintenance_windows", "hub", {"count": len(items)}, request)
    return _windows_out(db)
