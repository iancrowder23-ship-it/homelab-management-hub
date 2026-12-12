"""Markdown documentation and runbooks.

A doc is written for one service, or lives in the library with no service. Either way its tags
put it on every service with a matching tag, and it can link the vault items it needs.
"""

import base64
import binascii
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import ROLE_RANK, get_current_user, require_role
from ..models import Doc, DocAttachment, DocVaultLink, DocVersion, Service, User, VaultItem
from ..tags import clean, shared
from ..tags import key as tag_key
from .vault import item_out as vault_item_out

router = APIRouter(tags=["docs"])

KEEP_VERSIONS = 50
MAX_ATTACHMENT = 5 * 1024 * 1024  # per file
MAX_ATTACHMENTS_PER_DOC = 25 * 1024 * 1024  # all of one doc's files together


class DocIn(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    content: str = ""
    # Left out on update: unchanged. service_id null makes it a library doc (tags only).
    tags: list[str] | None = None
    service_id: int | None = None


def _svc(s: Service | None) -> dict | None:
    return {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} if s else None


def doc_out(d: Doc, services: list[Service] | None = None, via: list[str] | None = None) -> dict:
    """``services`` (every service) adds ``service`` and ``reaches``: the other services the doc
    shows on through its tags. ``via``: the tags that put it on the service being listed."""
    out = {
        "id": d.id,
        "service_id": d.service_id,
        "title": d.title,
        "content": d.content,
        "tags": d.tags or [],
        "position": d.position,
        "updated_at": d.updated_at,
        "updated_by": d.updated_by,
        "via": via or [],
    }
    if services is not None:
        out["service"] = _svc(next((s for s in services if s.id == d.service_id), None))
        out["reaches"] = [_svc(s) | {"via": shared(d.tags, s.tags)} for s in services
                          if s.id != d.service_id and shared(d.tags, s.tags)]
    return out


def _services(db: Session) -> list[Service]:
    return list(db.scalars(select(Service).order_by(Service.name)))


def _get_doc(db: Session, doc_id: int) -> Doc:
    d = db.get(Doc, doc_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return d


@router.get("/documents")
def list_all(tag: str | None = None, service: str | None = Query(default=None, description='a service id, or "none"'),
             q: str | None = None, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Every doc, for the Documents page: library docs and the ones written for a service."""
    services = _services(db)
    stmt = select(Doc).order_by(func.lower(Doc.title), Doc.id)
    if service == "none":
        stmt = stmt.where(Doc.service_id.is_(None))
    elif service and service.isdigit():
        stmt = stmt.where(Doc.service_id == int(service))
    if q and q.strip():
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(Doc.title.ilike(like), Doc.content.ilike(like)))
    out = []
    for d in db.scalars(stmt):
        if tag and not shared([tag], d.tags):
            continue
        out.append(doc_out(d, services))
    return out


@router.get("/tags")
def all_tags(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Every tag in use, with how many services, docs and (for editors) vault items carry it."""
    counts: dict[str, dict] = {}

    def add(tags: list[str] | None, kind: str) -> None:
        for t in tags or []:
            row = counts.setdefault(tag_key(t), {"tag": t, "services": 0, "docs": 0, "vault": 0})
            row[kind] += 1

    for (tags,) in db.execute(select(Service.tags)):
        add(tags, "services")
    for (tags,) in db.execute(select(Doc.tags)):
        add(tags, "docs")
    if ROLE_RANK[user.role] >= ROLE_RANK["editor"]:
        for (tags,) in db.execute(select(VaultItem.tags)):
            add(tags, "vault")
    else:
        for row in counts.values():
            row.pop("vault")
    return sorted(counts.values(), key=lambda r: r["tag"].lower())


@router.get("/docs/{doc_id:int}")
def get_doc(doc_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return doc_out(_get_doc(db, doc_id), _services(db))


@router.get("/services/{service_id}/docs")
def list_docs(service_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """The service's own docs, then every other doc that shares one of its tags (with ``via``)."""
    s = db.get(Service, service_id)
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    services = _services(db)
    own = db.scalars(select(Doc).where(Doc.service_id == service_id).order_by(Doc.position, Doc.id))
    out = [doc_out(d, services) for d in own]
    if s.tags:
        others = db.scalars(select(Doc).where(or_(Doc.service_id.is_(None), Doc.service_id != service_id))
                            .where(func.jsonb_array_length(Doc.tags) > 0).order_by(func.lower(Doc.title), Doc.id))
        out += [doc_out(d, services, via) for d in others if (via := shared(d.tags, s.tags))]
    return out


def _check_service(db: Session, service_id: int | None) -> None:
    if service_id is not None and not db.get(Service, service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")


def _new_doc(db: Session, body: DocIn, service_id: int | None, user: User, request: Request) -> Doc:
    _check_service(db, service_id)
    pos = 0
    if service_id is not None:
        pos = (db.scalar(select(func.max(Doc.position)).where(Doc.service_id == service_id)) or 0) + 1
    d = Doc(service_id=service_id, title=body.title, content=body.content, tags=clean(body.tags), position=pos,
            updated_by=user.id)
    db.add(d)
    db.commit()
    audit(db, user, "doc.create", d.title, {"doc_id": d.id, "tags": d.tags}, request, service_id=service_id)
    return d


@router.post("/documents", status_code=201)
def create_library_doc(body: DocIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """A doc from the Documents page: for a service (``service_id``) or for the library only."""
    return doc_out(_new_doc(db, body, body.service_id, user, request), _services(db))


@router.post("/services/{service_id}/docs", status_code=201)
def create_doc(
    service_id: int, body: DocIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    return doc_out(_new_doc(db, body, service_id, user, request), _services(db))


@router.put("/docs/{doc_id}")
def update_doc(doc_id: int, body: DocIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    d = _get_doc(db, doc_id)
    if (d.title, d.content) != (body.title, body.content):
        _save_version(db, d)
    d.title, d.content, d.updated_by = body.title, body.content, user.id
    detail: dict = {"doc_id": d.id}
    if body.tags is not None:
        d.tags = clean(body.tags)
        detail["tags"] = d.tags
    if "service_id" in body.model_fields_set and body.service_id != d.service_id:
        _check_service(db, body.service_id)
        detail["from_service"] = d.service_id
        d.service_id = body.service_id
        if body.service_id is not None:
            d.position = (db.scalar(select(func.max(Doc.position)).where(Doc.service_id == body.service_id)) or 0) + 1
    db.commit()
    db.refresh(d)
    audit(db, user, "doc.update", d.title, detail, request, service_id=d.service_id)
    return doc_out(d, _services(db))


@router.delete("/docs/{doc_id}", status_code=204)
def delete_doc(doc_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    d = _get_doc(db, doc_id)
    title, sid = d.title, d.service_id
    db.delete(d)
    db.commit()
    audit(db, user, "doc.delete", title, request=request, service_id=sid)


# --- linked vault items ----------------------------------------------------------------


@router.get("/docs/{doc_id}/vault")
def linked_vault(doc_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    """The vault items linked to a doc: metadata only, like every vault list. Viewers can read docs
    but not the vault, so this is editors only."""
    _get_doc(db, doc_id)
    rows = db.execute(select(VaultItem, Service).join(DocVaultLink, DocVaultLink.vault_item_id == VaultItem.id)
                      .outerjoin(Service, Service.id == VaultItem.service_id)
                      .where(DocVaultLink.doc_id == doc_id).order_by(func.lower(VaultItem.name)))
    return [vault_item_out(v) | {"service": _svc(s)} for v, s in rows]


class VaultLinksIn(BaseModel):
    vault_ids: list[int] = Field(max_length=200)


@router.put("/docs/{doc_id}/vault")
def set_linked_vault(doc_id: int, body: VaultLinksIn, request: Request, db: Session = Depends(get_db),
                     user: User = Depends(require_role("editor"))):
    d = _get_doc(db, doc_id)
    wanted = set(body.vault_ids)
    found = set(db.scalars(select(VaultItem.id).where(VaultItem.id.in_(wanted)))) if wanted else set()
    if found != wanted:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "vault item not found")
    db.execute(delete(DocVaultLink).where(DocVaultLink.doc_id == doc_id))
    for vid in sorted(wanted):
        db.add(DocVaultLink(doc_id=doc_id, vault_item_id=vid))
    db.commit()
    audit(db, user, "doc.vault_links", d.title, {"doc_id": doc_id, "vault_ids": sorted(wanted)}, request, service_id=d.service_id)
    return linked_vault(doc_id, db, user)


# --- version history ---------------------------------------------------------------


def _save_version(db: Session, d: Doc) -> None:
    """Keep the doc as it is now, before a change; the newest KEEP_VERSIONS are kept."""
    db.add(DocVersion(doc_id=d.id, title=d.title, content=d.content, created_by=d.updated_by))
    db.flush()
    old_ids = db.scalars(select(DocVersion.id).where(DocVersion.doc_id == d.id).order_by(DocVersion.id.desc()).offset(KEEP_VERSIONS)).all()
    if old_ids:
        db.execute(delete(DocVersion).where(DocVersion.id.in_(old_ids)))


def _names(db: Session, ids: set[int | None]) -> dict[int, str]:
    ids = {i for i in ids if i}
    if not ids:
        return {}
    return {u.id: u.display_name or u.username for u in db.scalars(select(User).where(User.id.in_(ids)))}


@router.get("/docs/{doc_id}/versions")
def list_versions(doc_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Earlier versions, newest first. Each is the doc as it was before the next save; the
    entry's author is who wrote that version."""
    if not db.get(Doc, doc_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    rows = db.scalars(select(DocVersion).where(DocVersion.doc_id == doc_id).order_by(DocVersion.id.desc())).all()
    names = _names(db, {v.created_by for v in rows})
    return [{"id": v.id, "title": v.title, "created_at": v.created_at, "author": names.get(v.created_by), "length": len(v.content)}
            for v in rows]


def _version(db: Session, doc_id: int, version_id: int) -> DocVersion:
    v = db.get(DocVersion, version_id)
    if not v or v.doc_id != doc_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return v


@router.get("/docs/{doc_id}/versions/{version_id}")
def get_version(doc_id: int, version_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    v = _version(db, doc_id, version_id)
    return {"id": v.id, "title": v.title, "content": v.content, "created_at": v.created_at,
            "author": _names(db, {v.created_by}).get(v.created_by)}


@router.post("/docs/{doc_id}/versions/{version_id}/restore")
def restore_version(doc_id: int, version_id: int, request: Request, db: Session = Depends(get_db),
                    user: User = Depends(require_role("editor"))):
    """Make an old version current again. The current text becomes a version too, so a
    restore can itself be undone."""
    d = db.get(Doc, doc_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    v = _version(db, doc_id, version_id)
    _save_version(db, d)
    d.title, d.content, d.updated_by = v.title, v.content, user.id
    db.commit()
    db.refresh(d)
    audit(db, user, "doc.restore", d.title, {"doc_id": d.id, "version_id": version_id}, request, service_id=d.service_id)
    return doc_out(d)


# --- [[Service/Doc]] links -----------------------------------------------------------


@router.get("/docs/resolve")
def resolve_link(to: str, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Where a ``[[Service]]``, ``[[Service/Doc]]`` or ``[[Doc]]`` link points. Names match
    ignoring case; a service can also be given by its slug. ``[[Doc]]`` (no service of that name)
    finds a doc by title, library docs first; its ``slug`` is null."""
    service_part, _sep, doc_part = to.partition("/")
    service_part, doc_part = service_part.strip(), doc_part.strip()
    s = db.scalar(select(Service).where(func.lower(Service.name) == service_part.lower())) or db.scalar(
        select(Service).where(Service.slug == service_part.lower()))
    if not s and not doc_part:
        d = db.scalar(select(Doc).where(func.lower(Doc.title) == to.strip().lower())
                      .order_by(Doc.service_id.is_not(None), Doc.id).limit(1))
        if d:
            return {"slug": None, "doc_id": d.id}
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"no service or doc called “{service_part}”")
    if not doc_part:
        return {"slug": s.slug, "doc_id": None}
    d = db.scalar(select(Doc).where(Doc.service_id == s.id, func.lower(Doc.title) == doc_part.lower()))
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"{s.name} has no doc called “{doc_part}”")
    return {"slug": s.slug, "doc_id": d.id}


# --- attachments ---------------------------------------------------------------------


def attachment_out(a: DocAttachment) -> dict:
    return {"id": a.id, "doc_id": a.doc_id, "filename": a.filename, "content_type": a.content_type, "size": a.size,
            "created_at": a.created_at}


@router.get("/docs/{doc_id}/attachments")
def list_attachments(doc_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    rows = db.execute(
        select(DocAttachment.id, DocAttachment.doc_id, DocAttachment.filename, DocAttachment.content_type, DocAttachment.size,
               DocAttachment.created_at).where(DocAttachment.doc_id == doc_id).order_by(DocAttachment.id)
    ).all()
    return [dict(r._mapping) for r in rows]


class AttachmentIn(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str | None = Field(default=None, max_length=128)
    data: str = Field(description="base64", max_length=(MAX_ATTACHMENT * 4) // 3 + 8)


def _safe_name(name: str) -> str:
    name = re.sub(r"[\\/\x00-\x1f]", "_", name).strip().strip(".") or "file"
    return name[:255]


@router.post("/docs/{doc_id}/attachments", status_code=201)
def add_attachment(doc_id: int, body: AttachmentIn, request: Request, db: Session = Depends(get_db),
                   user: User = Depends(require_role("editor"))):
    d = db.get(Doc, doc_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    try:
        data = base64.b64decode(body.data, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "data must be base64") from exc
    if len(data) > MAX_ATTACHMENT:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "files can be up to 5 MB")
    used = db.scalar(select(func.coalesce(func.sum(DocAttachment.size), 0)).where(DocAttachment.doc_id == doc_id))
    if used + len(data) > MAX_ATTACHMENTS_PER_DOC:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "a doc's attachments can be up to 25 MB together")
    a = DocAttachment(doc_id=doc_id, filename=_safe_name(body.filename), size=len(data), data=data, created_by=user.id,
                      content_type=(body.content_type or "application/octet-stream")[:128])
    db.add(a)
    db.commit()
    audit(db, user, "doc.attachment_add", a.filename, {"doc_id": doc_id, "bytes": a.size}, request, service_id=d.service_id)
    return attachment_out(a)


@router.get("/attachments/{attachment_id}")
def download_attachment(attachment_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Always a download (never shown inline), so an uploaded HTML or SVG file can't run in the
    hub's origin."""
    a = db.get(DocAttachment, attachment_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    ascii_name = a.filename.encode("ascii", "replace").decode().replace('"', "_")
    return Response(a.data, media_type="application/octet-stream", headers={
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(a.filename)}",
        "X-Content-Type-Options": "nosniff",
    })


@router.delete("/attachments/{attachment_id}", status_code=204)
def delete_attachment(attachment_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    a = db.get(DocAttachment, attachment_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    d = db.get(Doc, a.doc_id)
    name = a.filename
    db.delete(a)
    db.commit()
    audit(db, user, "doc.attachment_delete", name, {"doc_id": a.doc_id}, request, service_id=d.service_id if d else None)
