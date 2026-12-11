"""Notification channels (admin): CRUD, test sends, and the hub URL used in links.

Secret fields (tokens, webhook URLs, SMTP password) are encrypted with purpose
"notification" and never returned; responses only list which ones are set.
"""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import require_role
from ..models import AppSetting, NotificationChannel, NotificationDelivery, User
from ..notify import DEFAULT_EVENTS, EVENT_KINDS, LOG_KEEP, PURPOSE, TYPES, Event, deliver, secret_field_names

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
        "last_sent_at": ch.last_sent_at,
        "last_error": ch.last_error,
    }


class ChannelIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    type: str
    # All field values, secret ones included; empty secret fields keep the stored value.
    config: dict = {}
    events: list[str] = DEFAULT_EVENTS
    enabled: bool = True


def _apply(ch: NotificationChannel, body: ChannelIn) -> None:
    if body.type not in TYPES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown channel type {body.type!r}")
    unknown = set(body.events) - set(EVENT_KINDS)
    if unknown:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown events: {', '.join(sorted(unknown))}")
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
    ch.secret_config_enc = encrypt_json(secrets, PURPOSE) if secrets else None


@router.get("/types")
def channel_types(_: User = Depends(require_role("admin"))):
    return {"types": [t.meta() for t in TYPES.values()], "events": EVENT_KINDS, "default_events": DEFAULT_EVENTS}


@router.get("/channels")
def list_channels(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return [channel_out(c) for c in db.scalars(select(NotificationChannel).order_by(NotificationChannel.name))]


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
    ch = db.get(NotificationChannel, channel_id)
    if not ch:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    _apply(ch, body)
    db.commit()
    audit(db, admin, "notification.channel_update", ch.name, request=request)
    return channel_out(ch)


@router.delete("/channels/{channel_id}", status_code=204)
def delete_channel(channel_id: int, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    ch = db.get(NotificationChannel, channel_id)
    if not ch:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = ch.name
    db.delete(ch)
    db.commit()
    audit(db, admin, "notification.channel_delete", name, request=request)


@router.post("/channels/{channel_id}/test")
async def test_channel(channel_id: int, admin: User = Depends(require_role("admin"))):
    event = Event("test", "Test notification", f"Sent from Homelab Hub by {admin.username}. If you can read this, the channel works.",
                  "good", "/settings/notifications")
    error = await run_in_threadpool(deliver, channel_id, event, False)  # no retries: the answer is shown now
    if error == "channel not found":
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return {"ok": error is None, "error": error}


@router.get("/channels/{channel_id}/deliveries")
def channel_deliveries(channel_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    """The channel's last 50 deliveries, newest first. ``pending`` means retries are still due."""
    if not db.get(NotificationChannel, channel_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    rows = db.scalars(select(NotificationDelivery).where(NotificationDelivery.channel_id == channel_id)
                      .order_by(NotificationDelivery.id.desc()).limit(LOG_KEEP))
    return [
        {"id": d.id, "event": d.event, "title": d.title, "ok": d.ok, "attempts": d.attempts, "error": d.error,
         "pending": d.finished_at is None, "created_at": d.created_at, "finished_at": d.finished_at}
        for d in rows
    ]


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
