"""Custom background images: a shared library (admins) plus each user's own uploads.

The browser does the heavy lifting before upload: it downscales the image, makes a thumbnail
and measures brightness, main colour and a suggested focal point (the "smart" fit uses those).
The API only checks that what arrives really is a raster image of a sane size, stores it and
serves it back. SVG is refused, so nothing uploaded here can ever run script in the hub.
"""

import base64
import binascii
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import ROLE_RANK, get_current_user
from ..models import AppSetting, Background, User
from .icons import IMAGE_HEADERS

router = APIRouter(tags=["backgrounds"])

MAX_IMAGE = 15 * 1024 * 1024  # after the browser's downscale this is plenty, even for 8K
MAX_THUMB = 512 * 1024
MAX_PERSONAL = 30  # per user
MAX_HUB = 100
MAX_SIDE = 16384


# --- style: how an image is fitted (shared by the hub appearance and personal preferences) ---


class BackgroundStyle(BaseModel):
    """How a background is shown. Every field is optional so old settings stay valid."""

    model_config = ConfigDict(extra="ignore")

    # smart: fill the screen, unless that would crop away too much (or blow up a small image),
    # then fit it with a soft backdrop. fill = cover, fit = contain, stretch, center, tile.
    fit: Literal["smart", "fill", "fit", "stretch", "center", "tile"] = "smart"
    # Focal point (percent from the left / top) that stays on screen when the image is cropped.
    x: float = Field(default=50, ge=0, le=100)
    y: float = Field(default=50, ge=0, le=100)
    zoom: float = Field(default=1, ge=1, le=3)
    blur: int = Field(default=0, ge=0, le=40)
    # Dim (dark theme) or wash out (light theme) the image so glass panels stay readable.
    auto_dim: bool = True
    dim: int = Field(default=20, ge=0, le=85)
    saturation: int = Field(default=100, ge=0, le=200)
    # What fills the bars when the image is fitted rather than cropped.
    backdrop: Literal["blur", "color", "none"] = "blur"
    # Slow drift as you scroll; off for people who prefer reduced motion.
    parallax: bool = False


class BackgroundPref(BackgroundStyle):
    """A user's own background. `source` None means "use the hub's"."""

    source: str | None = Field(default=None, max_length=2048)
    # Optional different image while the dark theme is on ("" or None = same as source).
    source_dark: str | None = Field(default=None, max_length=2048)


def check_source(src: str | None) -> None:
    """A preset name, a bg:<id> upload, or an http(s)/relative image URL. Never javascript: or data:."""
    if not src:
        return
    s = src.strip()
    if s.startswith("bg:"):
        if not s[3:].isdigit():
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "unknown background")
        return
    if s.isalnum():  # preset name
        return
    if s.startswith(("https://", "http://", "/")) and not s.startswith("//") and '"' not in s and "\n" not in s:
        return
    raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "the background must be an uploaded image, a preset or an http(s) image URL")


# --- library ---------------------------------------------------------------------------


def _sniff(data: bytes) -> str | None:
    """The image type from its first bytes, or None if it isn't one we accept."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[4:12] in (b"ftypavif", b"ftypavis"):
        return "image/avif"
    return None


def _visible(b: Background, user: User) -> bool:
    return b.scope == "hub" or b.owner_id == user.id


def _out(b: Background) -> dict:
    return {
        "id": b.id,
        "scope": b.scope,
        "mine": None,  # filled in by the caller
        "name": b.name,
        "content_type": b.content_type,
        "width": b.width,
        "height": b.height,
        "size": b.size,
        "meta": b.meta or {},
        "url": f"/api/backgrounds/{b.id}/image",
        "thumb_url": f"/api/backgrounds/{b.id}/thumb",
        "created_at": b.created_at,
    }


@router.get("/backgrounds")
def list_backgrounds(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """The hub library and the caller's own uploads (newest first), without the image bytes."""
    cols = [Background.id, Background.scope, Background.owner_id, Background.name, Background.content_type, Background.width,
            Background.height, Background.size, Background.meta, Background.created_at]
    rows = db.execute(
        select(*cols).where(or_(Background.scope == "hub", Background.owner_id == user.id)).order_by(Background.id.desc())
    ).all()
    out = []
    for r in rows:
        b = Background(**{k: v for k, v in r._mapping.items()})
        item = _out(b)
        item["mine"] = r.owner_id == user.id
        out.append(item)
    return out


class BackgroundIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    scope: Literal["hub", "personal"] = "personal"
    width: int = Field(ge=1, le=MAX_SIDE)
    height: int = Field(ge=1, le=MAX_SIDE)
    data: str = Field(description="the image, base64", max_length=(MAX_IMAGE * 4) // 3 + 8)
    thumb: str | None = Field(default=None, description="a small preview, base64", max_length=(MAX_THUMB * 4) // 3 + 8)
    # Measured in the browser: {"luma": 0..1, "color": "#rrggbb", "focus": [x, y], "busy": 0..1}
    meta: dict = Field(default_factory=dict)


def _b64(value: str, what: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"{what} must be base64") from exc


def _clean_meta(meta: dict) -> dict:
    out: dict = {}
    luma = meta.get("luma")
    if isinstance(luma, int | float) and 0 <= luma <= 1:
        out["luma"] = round(float(luma), 3)
    busy = meta.get("busy")
    if isinstance(busy, int | float) and 0 <= busy <= 1:
        out["busy"] = round(float(busy), 3)
    color = meta.get("color")
    if isinstance(color, str) and len(color) == 7 and color[0] == "#" and all(c in "0123456789abcdefABCDEF" for c in color[1:]):
        out["color"] = color.lower()
    focus = meta.get("focus")
    if (isinstance(focus, list) and len(focus) == 2 and all(isinstance(v, int | float) and 0 <= v <= 100 for v in focus)):
        out["focus"] = [round(float(focus[0]), 1), round(float(focus[1]), 1)]
    orig = meta.get("original")
    if isinstance(orig, list) and len(orig) == 2 and all(isinstance(v, int) and 0 < v <= 100_000 for v in orig):
        out["original"] = orig
    return out


@router.post("/backgrounds", status_code=201)
def upload_background(body: BackgroundIn, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Anyone may add their own backgrounds; adding to the shared library is for admins."""
    if body.scope == "hub" and ROLE_RANK[user.role] < ROLE_RANK["admin"]:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "only admins can add backgrounds for everyone")
    data = _b64(body.data, "data")
    if len(data) > MAX_IMAGE:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "backgrounds can be up to 15 MB")
    ctype = _sniff(data)
    if not ctype:
        raise HTTPException(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "use a JPEG, PNG, WebP, GIF or AVIF image")
    thumb = thumb_type = None
    if body.thumb:
        thumb = _b64(body.thumb, "thumb")
        thumb_type = _sniff(thumb)
        if len(thumb) > MAX_THUMB or not thumb_type:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "the preview must be a small JPEG, PNG or WebP image")
    if body.scope == "personal":
        n = db.scalar(select(func.count()).select_from(Background).where(Background.owner_id == user.id, Background.scope == "personal"))
        if n >= MAX_PERSONAL:
            raise HTTPException(status.HTTP_409_CONFLICT, f"you can keep up to {MAX_PERSONAL} backgrounds; delete one first")
    else:
        n = db.scalar(select(func.count()).select_from(Background).where(Background.scope == "hub"))
        if n >= MAX_HUB:
            raise HTTPException(status.HTTP_409_CONFLICT, f"the shared library holds up to {MAX_HUB} backgrounds; delete one first")
    b = Background(scope=body.scope, owner_id=user.id, name=body.name.strip()[:120] or "Background", content_type=ctype,
                   width=body.width, height=body.height, size=len(data), data=data, thumb=thumb, thumb_type=thumb_type,
                   meta=_clean_meta(body.meta))
    db.add(b)
    db.commit()
    if b.scope == "hub":
        audit(db, user, "background.add", b.name, {"id": b.id, "bytes": b.size}, request)
    out = _out(b)
    out["mine"] = True
    return out


def _image(data: bytes, ctype: str) -> Response:
    # Ids are never reused and images never change, so browsers may keep them for a long time.
    return Response(content=data, media_type=ctype, headers={**IMAGE_HEADERS, "Cache-Control": "private, max-age=31536000, immutable"})


def _get(db: Session, bg_id: int, user: User) -> Background:
    b = db.get(Background, bg_id)
    if not b or not _visible(b, user):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "no such background")
    return b


@router.get("/backgrounds/{bg_id}/image")
def background_image(bg_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    b = _get(db, bg_id, user)
    return _image(b.data, b.content_type)


@router.get("/backgrounds/{bg_id}/thumb")
def background_thumb(bg_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    b = _get(db, bg_id, user)
    return _image(b.thumb, b.thumb_type) if b.thumb and b.thumb_type else _image(b.data, b.content_type)


class BackgroundPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    focus: list[float] | None = Field(default=None, min_length=2, max_length=2)


@router.patch("/backgrounds/{bg_id}")
def update_background(bg_id: int, body: BackgroundPatch, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    b = _get(db, bg_id, user)
    if not _may_change(b, user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "only admins can change shared backgrounds")
    if body.name is not None:
        b.name = body.name.strip() or b.name
    if body.focus is not None:
        b.meta = {**(b.meta or {}), **_clean_meta({"focus": body.focus})}
    db.commit()
    out = _out(b)
    out["mine"] = b.owner_id == user.id
    return out


def _may_change(b: Background, user: User) -> bool:
    if b.scope == "hub":
        return ROLE_RANK[user.role] >= ROLE_RANK["admin"]
    return b.owner_id == user.id


@router.delete("/backgrounds/{bg_id}", status_code=204)
def delete_background(bg_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    b = _get(db, bg_id, user)
    if not _may_change(b, user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "only admins can delete shared backgrounds")
    ref = f"bg:{b.id}"
    # Anything still pointing at it falls back to the default.
    row = db.get(AppSetting, "appearance")
    if row and isinstance(row.value, dict):
        value = dict(row.value)
        if value.get("wallpaper") == ref:
            value["wallpaper"] = "aurora"
        if value.get("wallpaper_dark") == ref:
            value["wallpaper_dark"] = ""
        row.value = value
    for u in db.scalars(select(User)):  # a homelab has a handful of users
        pref = dict((u.preferences or {}).get("background") or {})
        changed = False
        for key in ("source", "source_dark"):
            if pref.get(key) == ref:
                pref[key] = None
                changed = True
        if changed:
            u.preferences = {**u.preferences, "background": pref}
    name, scope = b.name, b.scope
    db.delete(b)
    db.commit()
    if scope == "hub":
        audit(db, user, "background.delete", name, {"id": bg_id}, request)
