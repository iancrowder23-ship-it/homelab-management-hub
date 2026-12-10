"""Global (admin-editable) appearance/layout settings, global search and the audit log."""

from fastapi import APIRouter, Depends
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import ROLE_RANK, get_current_user, require_role
from ..models import AppSetting, AuditLog, Doc, Service, User, VaultItem

router = APIRouter(tags=["settings"])

DEFAULT_APPEARANCE = {
    "title": "Homelab Hub",
    "theme": "auto",  # auto | light | dark
    "accent": "#0a84ff",
    "wallpaper": "aurora",  # preset name or an image URL
    "glass_blur": 24,
    "glass_opacity": 0.55,
    "card_style": "comfortable",  # compact | comfortable
    "show_descriptions": True,
}


@router.get("/settings")
def get_settings(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    row = db.get(AppSetting, "appearance")
    return {"appearance": {**DEFAULT_APPEARANCE, **(row.value if row else {})}}


@router.put("/settings/appearance")
def put_appearance(body: dict, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    clean = {k: v for k, v in body.items() if k in DEFAULT_APPEARANCE}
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
        select(Doc, Service).join(Service).where(or_(Doc.title.ilike(like), Doc.content.ilike(like))).limit(15)
    ):
        out.append({"kind": "doc", "title": d.title, "subtitle": s.name, "slug": s.slug, "doc_id": d.id})
    if ROLE_RANK[user.role] >= ROLE_RANK["editor"]:
        for v, s in db.execute(select(VaultItem, Service).join(Service).where(VaultItem.name.ilike(like)).limit(10)):
            out.append({"kind": "vault", "title": v.name, "subtitle": f"{s.name} · {v.type}", "slug": s.slug, "vault_id": v.id})
    return out


@router.get("/audit")
def audit_log(limit: int = 200, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    rows = db.execute(
        select(AuditLog, User.username).outerjoin(User, User.id == AuditLog.user_id).order_by(AuditLog.id.desc()).limit(min(limit, 1000))
    )
    return [
        {"id": a.id, "user": name, "action": a.action, "target": a.target, "detail": a.detail, "ip": a.ip, "created_at": a.created_at}
        for a, name in rows
    ]
