"""Markdown documentation / runbooks attached to a service."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import Doc, Service, User

router = APIRouter(tags=["docs"])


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
