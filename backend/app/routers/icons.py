"""Service logos: the logo files, the icon picker's search and automatic detection."""

import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .. import logos
from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import IconCache, User

router = APIRouter(tags=["icons"])

# Logos are images, never pages: if one is opened directly, nothing in it may run.
IMAGE_HEADERS = {
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
}


def _image(row: IconCache) -> Response:
    return Response(
        content=row.data,
        media_type=row.content_type,
        headers={**IMAGE_HEADERS, "Cache-Control": "private, max-age=604800"},
    )


@router.get("/icons/logo/{name}")
def logo(name: str, theme: str | None = None, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """A dashboard-icons logo by name ("plex", "proxmox.svg"), in the variant that reads on
    ``theme`` (light or dark). Fetched once, then served from the hub's cache."""
    path = logos.file_for(name, theme if theme in ("light", "dark") else None)
    if not path:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "no logo with that name")
    row = logos.fetch_logo(db, path)
    if not row and theme:
        # Variants are sometimes missing from the CDN; fall back to the main logo.
        base = logos.file_for(name)
        row = logos.fetch_logo(db, base) if base and base != path else None
    if not row:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "logo unavailable (is the hub offline?)")
    return _image(row)


@router.get("/icons/site/{key}")
def site_icon(key: str, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """A service's own favicon, saved when its logo was detected."""
    if not re.fullmatch(r"[0-9a-f]{8,64}", key):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    row = db.get(IconCache, f"site:{key}")
    if not row:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return _image(row)


@router.get("/icons/search")
def search_icons(q: str = "", _: User = Depends(get_current_user)):
    return {"results": logos.search(q)}


class DetectIn(BaseModel):
    name: str = Field(default="", max_length=128)
    urls: list[str] = Field(default=[], max_length=20)
    host: str | None = Field(default=None, max_length=255)
    ports: list[int] = Field(default=[], max_length=50)
    widget_types: list[str] = Field(default=[], max_length=20)
    description: str | None = Field(default=None, max_length=2000)
    # Also ask the service itself (its page title, then its favicon) when nothing else matched.
    probe: bool = False


@router.post("/icons/detect")
async def detect(body: DetectIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    """What logo the hub would pick for a service with these details (the edit form's preview)."""
    hints = body.model_dump(exclude={"probe"})
    result = logos.detect_local(**hints)
    if not result.icon and body.probe and body.urls:
        found = await run_in_threadpool(logos.probe, db, body.urls[0])
        if found.icon:
            db.commit()
            found.candidates = found.candidates or result.candidates
            result = found
    return result.out()


class DetectAllIn(BaseModel):
    probe: bool = True
    # Also re-check services that already have an automatic logo (hand-picked ones never change).
    redetect: bool = False


@router.post("/icons/detect-all")
async def detect_all(body: DetectAllIn, request: Request, db: Session = Depends(get_db),
                     user: User = Depends(require_role("editor"))):
    out = await run_in_threadpool(logos.fill_missing, db, body.probe, body.redetect)
    if out["updated"]:
        audit(db, user, "service.logos", None, {"updated": len(out["updated"])}, request=request)
    return out
