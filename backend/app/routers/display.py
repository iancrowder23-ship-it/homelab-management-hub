"""Wall displays: a tablet that shows the status board and nothing else, without anyone's account.

Pairing keeps the 2FA rule: the display shows a short code (``/display``), and an admin enters it
in Settings → Users together with their password and a fresh 2FA code. The display then gets its
own long-lived cookie (``hh_display``) that only ``GET /api/display/board`` accepts: service
names, logos and up/down states, no addresses, docs or secrets. Only a hash of the token is
stored, and removing the display in Settings ends it at once.

Pending pairings live in memory for ten minutes (a restart means showing a new code).
"""

from __future__ import annotations

import hashlib
import secrets
import time
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db
from ..deps import client_ip, require_role
from ..models import AppSetting, DisplayDevice, User
from .auth import ReauthIn, _throttle, reauthenticate
from .services import all_services, service_out

router = APIRouter(prefix="/display", tags=["display"])

COOKIE = "hh_display"
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O, 1/I
PAIR_TTL = 600
_pending: dict[str, dict] = {}  # code -> {secret, expires, token?, name?}


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _clean() -> None:
    now = time.time()
    for code in [c for c, p in _pending.items() if p["expires"] < now]:
        _pending.pop(code, None)


def _code() -> str:
    raw = "".join(secrets.choice(ALPHABET) for _ in range(8))
    return f"{raw[:4]}-{raw[4:]}"


@router.post("/pair/start")
def pair_start(request: Request):
    """A display asks for a code to show. ``poll`` is its proof when it asks whether it was approved."""
    _throttle(f"display:{client_ip(request)}")
    _clean()
    if len(_pending) > 100:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many displays waiting; try again in a few minutes")
    code = _code()
    poll = secrets.token_urlsafe(24)
    _pending[code] = {"secret": poll, "expires": time.time() + PAIR_TTL}
    return {"code": code, "poll": poll, "expires_in": PAIR_TTL}


class PollIn(BaseModel):
    code: str = Field(max_length=16)
    poll: str = Field(max_length=64)


@router.post("/pair/poll")
def pair_poll(body: PollIn, request: Request, response: Response):
    _clean()
    p = _pending.get(body.code.upper())
    if not p or not secrets.compare_digest(p["secret"], body.poll):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "this code expired; show a new one")
    if "token" not in p:
        return {"paired": False}
    _pending.pop(body.code.upper(), None)
    secure = settings.cookie_secure or request.url.scheme == "https"
    response.set_cookie(COOKIE, p["token"], max_age=400 * 86400, httponly=True, secure=secure, samesite="lax", path="/api/display")
    return {"paired": True, "name": p["name"]}


class ApproveIn(ReauthIn):
    pair_code: str = Field(min_length=8, max_length=16)
    name: str = Field(min_length=1, max_length=64)


@router.post("/pair/approve")
def pair_approve(body: ApproveIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    _clean()
    code = body.pair_code.strip().upper().replace(" ", "")
    if len(code) == 8:
        code = f"{code[:4]}-{code[4:]}"
    p = _pending.get(code)
    if not p or "token" in p:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "no display is showing that code (codes last ten minutes)")
    reauthenticate(db, user, body, "display")
    token = secrets.token_urlsafe(32)
    d = DisplayDevice(name=body.name.strip(), token_hash=_hash(token), created_by=user.id)
    db.add(d)
    db.commit()
    p["token"], p["name"] = token, d.name
    audit(db, user, "display.paired", d.name, {"display_id": d.id}, request)
    return {"id": d.id, "name": d.name}


@router.get("/devices")
def list_devices(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    names = dict(db.execute(select(User.id, User.username)).all())
    return [{"id": d.id, "name": d.name, "created_at": d.created_at, "created_by": names.get(d.created_by), "last_seen_at": d.last_seen_at,
             "last_ip": d.last_ip} for d in db.scalars(select(DisplayDevice).order_by(DisplayDevice.name))]


@router.delete("/devices/{device_id}", status_code=204)
def remove_device(device_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    d = db.get(DisplayDevice, device_id)
    if not d:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = d.name
    db.delete(d)
    db.commit()
    audit(db, user, "display.unpaired", name, {"display_id": device_id}, request)


def _device(request: Request, db: Session) -> DisplayDevice:
    token = request.cookies.get(COOKIE)
    d = db.scalar(select(DisplayDevice).where(DisplayDevice.token_hash == _hash(token))) if token else None
    if not d:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "this display isn't paired")
    now = datetime.now(UTC)
    if not d.last_seen_at or (now - d.last_seen_at).total_seconds() > 300:
        d.last_seen_at, d.last_ip = now, client_ip(request)
        db.commit()
    return d


BOARD_APPEARANCE = ("title", "theme", "accent", "background", "glass_blur", "glass_opacity", "look")


@router.get("/board")
def board(request: Request, db: Session = Depends(get_db)):
    """What the board needs, and nothing more: names, logos, states."""
    d = _device(request, db)
    by_id = all_services(db)
    services = []
    for s in by_id.values():
        full = service_out(s, by_id=by_id)
        services.append({
            "id": full["id"], "name": full["name"], "slug": full["slug"], "icon": full.get("icon"),
            "show_on_dashboard": full.get("show_on_dashboard", True), "maintenance": full.get("maintenance"),
            "status": full.get("status"), "degraded_by": full.get("degraded_by") or [],
            "monitors": [{"id": m["id"], "status": m["status"], "enabled": m.get("enabled", True)} for m in full.get("monitors") or []],
        })
    row = db.get(AppSetting, "appearance")
    appearance = {k: v for k, v in ((row.value or {}) if row else {}).items() if k in BOARD_APPEARANCE}
    return {"display": {"id": d.id, "name": d.name}, "services": services, "appearance": appearance}


@router.post("/forget")
def forget(response: Response):
    """The display unpairs itself (clears its cookie)."""
    response.delete_cookie(COOKIE, path="/api/display")
    return {"ok": True}
