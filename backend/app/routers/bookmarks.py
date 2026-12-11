"""Bookmarks: quick links that aren't services, grouped by category like Homepage's bookmarks."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import Bookmark, User
from .services import LINK_URL, bookmark_out

router = APIRouter(tags=["bookmarks"])


def ordered_bookmarks(db: Session) -> list[Bookmark]:
    return list(db.scalars(select(Bookmark).order_by(Bookmark.position, Bookmark.id)))


class BookmarkIn(BaseModel):
    category: str = Field(default="Bookmarks", min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=128)
    url: str = Field(pattern=LINK_URL, max_length=1024)
    icon: str | None = Field(default=None, max_length=512)
    abbr: str | None = Field(default=None, max_length=4)
    description: str | None = Field(default=None, max_length=2000)


def next_position(db: Session) -> int:
    return (db.scalar(select(func.max(Bookmark.position))) or 0) + 1


@router.get("/bookmarks")
def list_bookmarks(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    return [bookmark_out(b) for b in ordered_bookmarks(db)]


@router.post("/bookmarks", status_code=201)
def create_bookmark(body: BookmarkIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    data = body.model_dump()
    data["category"] = data["category"].strip()
    # A bookmark added to an existing category goes to the end of that category, so it doesn't
    # move the category itself.
    last = db.scalar(select(func.max(Bookmark.position)).where(Bookmark.category == data["category"]))
    if last is not None:
        for later in db.scalars(select(Bookmark).where(Bookmark.position > last)):
            later.position += 1
        pos = last + 1
    else:
        pos = next_position(db)
    b = Bookmark(**data, position=pos)
    db.add(b)
    db.commit()
    audit(db, user, "bookmark.create", b.name, request=request)
    return bookmark_out(b)


class OrderIn(BaseModel):
    ids: list[int]


# Declared before /bookmarks/{bookmark_id} so "order" is not parsed as an id.
@router.put("/bookmarks/order")
def reorder_bookmarks(body: OrderIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    rows = {b.id: b for b in db.scalars(select(Bookmark).where(Bookmark.id.in_(body.ids)))}
    for pos, bid in enumerate(body.ids):
        if bid in rows:
            rows[bid].position = pos
    db.commit()
    return {"ok": True}


@router.put("/bookmarks/{bookmark_id}")
def update_bookmark(
    bookmark_id: int, body: BookmarkIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    b = db.get(Bookmark, bookmark_id)
    if not b:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    for k, v in body.model_dump().items():
        setattr(b, k, v.strip() if k == "category" else v)
    db.commit()
    audit(db, user, "bookmark.update", b.name, request=request)
    return bookmark_out(b)


@router.delete("/bookmarks/{bookmark_id}", status_code=204)
def delete_bookmark(bookmark_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    b = db.get(Bookmark, bookmark_id)
    if not b:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = b.name
    db.delete(b)
    db.commit()
    audit(db, user, "bookmark.delete", name, request=request)
