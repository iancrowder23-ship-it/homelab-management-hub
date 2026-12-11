"""Markdown documentation / runbooks attached to a service."""

import base64
import binascii
import re
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import Doc, DocAttachment, DocVersion, Service, User

router = APIRouter(tags=["docs"])

KEEP_VERSIONS = 50
MAX_ATTACHMENT = 5 * 1024 * 1024  # per file
MAX_ATTACHMENTS_PER_DOC = 25 * 1024 * 1024  # all of one doc's files together


class DocIn(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    content: str = ""


def doc_out(d: Doc) -> dict:
    return {
        "id": d.id,
        "service_id": d.service_id,
        "title": d.title,
        "content": d.content,
        "position": d.position,
        "updated_at": d.updated_at,
        "updated_by": d.updated_by,
    }


@router.get("/services/{service_id}/docs")
def list_docs(service_id: int, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    docs = db.scalars(select(Doc).where(Doc.service_id == service_id).order_by(Doc.position, Doc.id))
    return [doc_out(d) for d in docs]


@router.post("/services/{service_id}/docs", status_code=201)
def create_doc(
    service_id: int, body: DocIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    if not db.get(Service, service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    pos = (db.scalar(select(func.max(Doc.position)).where(Doc.service_id == service_id)) or 0) + 1
    d = Doc(service_id=service_id, title=body.title, content=body.content, position=pos, updated_by=user.id)
    db.add(d)
    db.commit()
    audit(db, user, "doc.create", d.title, {"doc_id": d.id}, request, service_id=service_id)
    return doc_out(d)


@router.put("/docs/{doc_id}")
def update_doc(doc_id: int, body: DocIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    d = db.get(Doc, doc_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if (d.title, d.content) != (body.title, body.content):
        _save_version(db, d)
    d.title, d.content, d.updated_by = body.title, body.content, user.id
    db.commit()
    db.refresh(d)
    audit(db, user, "doc.update", d.title, {"doc_id": d.id}, request, service_id=d.service_id)
    return doc_out(d)


@router.delete("/docs/{doc_id}", status_code=204)
def delete_doc(doc_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    d = db.get(Doc, doc_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    title, sid = d.title, d.service_id
    db.delete(d)
    db.commit()
    audit(db, user, "doc.delete", title, request=request, service_id=sid)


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
    """Where a ``[[Service]]`` or ``[[Service/Doc]]`` link points. Names match ignoring case;
    a service can also be given by its slug."""
    service_part, _sep, doc_part = to.partition("/")
    service_part, doc_part = service_part.strip(), doc_part.strip()
    s = db.scalar(select(Service).where(func.lower(Service.name) == service_part.lower())) or db.scalar(
        select(Service).where(Service.slug == service_part.lower()))
    if not s:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"no service called “{service_part}”")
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
