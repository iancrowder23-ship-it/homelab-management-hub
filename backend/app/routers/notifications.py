"""Notification channels: hub channels (admin) and personal ones (any signed-in user, under
/notifications/mine), test sends, delivery logs, and the hub URL used in links.

Secret fields (tokens, webhook URLs, SMTP password, a browser's push subscription) are
encrypted with purpose "notification" and never returned; responses only list which are set.
A personal channel only gets the event kinds its owner's role may see (notify.ROLE_KINDS).
"""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import AppSetting, NotificationChannel, NotificationDelivery, NotificationQueue, User
from ..notify import (
    DEFAULT_EVENTS,
    EVENT_KINDS,
    LOG_KEEP,
    PURPOSE,
    ROLE_KINDS,
    TYPES,
    Event,
    deliver,
    in_quiet_hours,
    secret_field_names,
)

HM = r"^([01]?\d|2[0-3]):[0-5]\d$"

router = APIRouter(prefix="/notifications", tags=["notifications"])


def channel_out(ch: NotificationChannel) -> dict:
    secrets = decrypt_json(ch.secret_config_enc, PURPOSE, {}) or {}
    return {
        "id": ch.id,
        "name": ch.name,
        "type": ch.type,
        "config": ch.config or {},
        "secrets_set": sorted(k for k, v in secrets.items() if v not in (None, "")),
        "events": ch.events or [],
        "enabled": ch.enabled,
        "service_ids": ch.service_ids or [],
        "quiet": {k: v for k, v in (ch.quiet or {}).items()},
        "digest": {k: v for k, v in (ch.digest or {}).items() if k != "last_sent"},
        "in_quiet_hours": in_quiet_hours(ch.quiet),
        "personal": ch.owner_id is not None,
        "last_sent_at": ch.last_sent_at,
        "last_error": ch.last_error,
    }


class QuietIn(BaseModel):
    enabled: bool = False
    start: str = Field(default="22:00", pattern=HM)
    end: str = Field(default="07:00", pattern=HM)
    timezone: str = Field(default="UTC", max_length=64)
    urgent: bool = True  # "down" alerts still go out during quiet hours


class DigestIn(BaseModel):
    enabled: bool = False
    hour: int = Field(default=8, ge=0, le=23)
    timezone: str = Field(default="UTC", max_length=64)


class ChannelIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    type: str
    # All field values, secret ones included; empty secret fields keep the stored value.
    config: dict = {}
    events: list[str] = DEFAULT_EVENTS
    enabled: bool = True
    service_ids: list[int] = []
    quiet: QuietIn = QuietIn()
    digest: DigestIn = DigestIn()

    @field_validator("service_ids")
    @classmethod
    def _dedupe(cls, v: list[int]) -> list[int]:
        return sorted(set(v))


def _apply(ch: NotificationChannel, body: ChannelIn, owner: User | None = None) -> None:
    if body.type not in TYPES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown channel type {body.type!r}")
    if TYPES[body.type].personal_only and owner is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "app notifications are set up per person, in Settings → Account")
    unknown = set(body.events) - set(EVENT_KINDS)
    if unknown:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown events: {', '.join(sorted(unknown))}")
    if owner is not None:
        not_allowed = set(body.events) - ROLE_KINDS.get(owner.role, set())
        if not_allowed:
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"your role can't receive: {', '.join(sorted(not_allowed))}")
    names = secret_field_names(body.type)
    existing = decrypt_json(ch.secret_config_enc, PURPOSE, {}) if ch.type == body.type else {}
    secrets = dict(existing or {})
    for name in names:
        if body.config.get(name) not in (None, ""):
            secrets[name] = body.config[name]
    plain = {k: v for k, v in body.config.items() if k not in names and k in {f.name for f in TYPES[body.type].fields}}
    missing = [f.label for f in TYPES[body.type].fields if f.required and plain.get(f.name) in (None, "") and not secrets.get(f.name)]
    if missing:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"required: {', '.join(missing)}")
    ch.name, ch.type, ch.config, ch.events, ch.enabled = body.name, body.type, plain, body.events, body.enabled
    ch.service_ids = body.service_ids
    ch.quiet = body.quiet.model_dump()
    # Keep when the last digest went out, so editing the channel doesn't send another one.
    ch.digest = {**body.digest.model_dump(), **({"last_sent": ch.digest["last_sent"]} if (ch.digest or {}).get("last_sent") else {})}
    ch.secret_config_enc = encrypt_json(secrets, PURPOSE) if secrets else None
    if owner is not None:
        ch.owner_id = owner.id


@router.get("/types")
def channel_types(user: User = Depends(get_current_user)):
    """Channel types and event kinds. ``allowed_events`` is what this user's personal channels
    may receive."""
    return {"types": [t.meta() for t in TYPES.values()], "events": EVENT_KINDS, "default_events": DEFAULT_EVENTS,
            "allowed_events": sorted(ROLE_KINDS.get(user.role, set()))}


@router.get("/channels")
def list_channels(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return [channel_out(c) for c in db.scalars(select(NotificationChannel).where(NotificationChannel.owner_id.is_(None))
                                               .order_by(NotificationChannel.name))]


def _hub_channel(db: Session, channel_id: int) -> NotificationChannel:
    ch = db.get(NotificationChannel, channel_id)
    if not ch or ch.owner_id is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return ch


@router.post("/channels", status_code=201)
def create_channel(body: ChannelIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    ch = NotificationChannel()
    _apply(ch, body)
    db.add(ch)
    db.commit()
    audit(db, admin, "notification.channel_create", ch.name, {"type": ch.type}, request)
    return channel_out(ch)


@router.put("/channels/{channel_id}")
def update_channel(
    channel_id: int, body: ChannelIn, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))
):
    ch = _hub_channel(db, channel_id)
    _apply(ch, body)
    db.commit()
    audit(db, admin, "notification.channel_update", ch.name, request=request)
    return channel_out(ch)


@router.delete("/channels/{channel_id}", status_code=204)
def delete_channel(channel_id: int, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    ch = _hub_channel(db, channel_id)
    name = ch.name
    db.delete(ch)
    db.commit()
    audit(db, admin, "notification.channel_delete", name, request=request)


def _test(channel_id: int, user: User, path: str) -> dict:
    event = Event("test", "Test notification", f"Sent from Homelab Hub by {user.username}. If you can read this, the channel works.",
                  "good", path)
    error = deliver(channel_id, event, False)  # no retries: the answer is shown now
    if error == "channel not found":
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return {"ok": error is None, "error": error}


@router.post("/channels/{channel_id}/test")
async def test_channel(channel_id: int, admin: User = Depends(require_role("admin"))):
    return await run_in_threadpool(_test, channel_id, admin, "/settings/notifications")


def _deliveries(db: Session, channel_id: int) -> list[dict]:
    rows = db.scalars(select(NotificationDelivery).where(NotificationDelivery.channel_id == channel_id)
                      .order_by(NotificationDelivery.id.desc()).limit(LOG_KEEP))
    return [
        {"id": d.id, "event": d.event, "title": d.title, "ok": d.ok, "attempts": d.attempts, "error": d.error,
         "pending": d.finished_at is None, "created_at": d.created_at, "finished_at": d.finished_at}
        for d in rows
    ]


@router.get("/channels/{channel_id}/deliveries")
def channel_deliveries(channel_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    """The channel's last 50 deliveries, newest first. ``pending`` means retries are still due."""
    _hub_channel(db, channel_id)
    return {"deliveries": _deliveries(db, channel_id), "held": _held_count(db, channel_id)}


def _held_count(db: Session, channel_id: int) -> int:
    from sqlalchemy import func

    return db.scalar(select(func.count(NotificationQueue.id)).where(NotificationQueue.channel_id == channel_id)) or 0


# --- personal channels ------------------------------------------------------------------------


def _mine(db: Session, user: User, channel_id: int) -> NotificationChannel:
    ch = db.get(NotificationChannel, channel_id)
    if not ch or ch.owner_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return ch


@router.get("/mine")
def list_my_channels(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return [channel_out(c) for c in db.scalars(select(NotificationChannel).where(NotificationChannel.owner_id == user.id)
                                               .order_by(NotificationChannel.name))]


@router.post("/mine", status_code=201)
def create_my_channel(body: ChannelIn, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ch = NotificationChannel()
    _apply(ch, body, user)
    db.add(ch)
    db.commit()
    audit(db, user, "notification.personal_create", ch.name, {"type": ch.type}, request)
    return channel_out(ch)


@router.put("/mine/{channel_id}")
def update_my_channel(channel_id: int, body: ChannelIn, request: Request, db: Session = Depends(get_db),
                      user: User = Depends(get_current_user)):
    ch = _mine(db, user, channel_id)
    _apply(ch, body, user)
    db.commit()
    audit(db, user, "notification.personal_update", ch.name, request=request)
    return channel_out(ch)


@router.delete("/mine/{channel_id}", status_code=204)
def delete_my_channel(channel_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ch = _mine(db, user, channel_id)
    name = ch.name
    db.delete(ch)
    db.commit()
    audit(db, user, "notification.personal_delete", name, request=request)


@router.post("/mine/{channel_id}/test")
async def test_my_channel(channel_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _mine(db, user, channel_id)
    return await run_in_threadpool(_test, channel_id, user, "/settings/account")


@router.get("/mine/{channel_id}/deliveries")
def my_channel_deliveries(channel_id: int, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _mine(db, user, channel_id)
    return {"deliveries": _deliveries(db, channel_id), "held": _held_count(db, channel_id)}


@router.get("/push-key")
def push_key(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """The hub's VAPID public key, for a browser to subscribe to app notifications."""
    from ..webpush import vapid_keys

    return {"public_key": vapid_keys(db)[1]}


class NotifySettingsIn(BaseModel):
    base_url: str = Field(default="", max_length=255, pattern=r"^(https?://.*)?$")


@router.get("/settings")
def get_notify_settings(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    row = db.get(AppSetting, "notifications")
    return {"base_url": "", **(row.value if row else {})}


@router.put("/settings")
def put_notify_settings(body: NotifySettingsIn, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    row = db.get(AppSetting, "notifications")
    value = {"base_url": body.base_url.rstrip("/")}
    if row:
        row.value = value
    else:
        db.add(AppSetting(key="notifications", value=value))
    db.commit()
    return value
