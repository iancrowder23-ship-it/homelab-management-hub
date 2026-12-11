"""Signed-in devices. Every full sign-in gets a ``sessions`` row; its id travels in the session
cookie (a signed JWT), and a cookie whose row is gone no longer works. That is what lets someone
sign out one device from Settings → Account, besides "sign out everywhere" (which still bumps
``users.session_version`` and removes every row).

``last_seen_at`` is updated at most every few minutes, so most requests don't write.
"""

from __future__ import annotations

import random
import secrets
from datetime import UTC, datetime, timedelta

from fastapi import Request
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .config import settings
from .models import UserSession

TOUCH_EVERY = timedelta(minutes=5)


def _agent(request: Request | None) -> str | None:
    ua = request.headers.get("user-agent") if request else None
    return ua[:255] if ua else None


def start(db: Session, user_id: int, request: Request | None) -> str:
    """Create a session row and return its id (commits)."""
    sid = secrets.token_hex(16)
    now = datetime.now(UTC)
    ip = request.client.host if request and request.client else None
    db.add(UserSession(id=sid, user_id=user_id, ip=ip, user_agent=_agent(request), created_at=now, last_seen_at=now,
                       expires_at=now + timedelta(hours=settings.session_hours)))
    if random.random() < 0.05:
        prune(db)
    db.commit()
    return sid


def valid(db: Session, sid: str | None, user_id: int, request: Request | None = None) -> bool:
    """True if the session exists, belongs to the user and hasn't expired. Touches last_seen_at."""
    if not sid:
        return False
    row = db.get(UserSession, sid)
    now = datetime.now(UTC)
    if not row or row.user_id != user_id or row.expires_at <= now:
        return False
    if now - row.last_seen_at >= TOUCH_EVERY:
        row.last_seen_at = now
        if request and request.client:
            row.ip = request.client.host
        db.commit()
    return True


def end(db: Session, sid: str | None) -> None:
    if sid:
        db.execute(delete(UserSession).where(UserSession.id == sid))
        db.commit()


def end_all(db: Session, user_id: int, keep: str | None = None) -> int:
    """Remove every session of a user (except ``keep``); returns how many. Doesn't commit."""
    q = delete(UserSession).where(UserSession.user_id == user_id)
    if keep:
        q = q.where(UserSession.id != keep)
    return db.execute(q).rowcount or 0


def prune(db: Session) -> None:
    db.execute(delete(UserSession).where(UserSession.expires_at <= datetime.now(UTC)))


def list_for(db: Session, user_id: int) -> list[UserSession]:
    now = datetime.now(UTC)
    return list(db.scalars(select(UserSession).where(UserSession.user_id == user_id, UserSession.expires_at > now)
                           .order_by(UserSession.last_seen_at.desc())))


def describe(user_agent: str | None) -> str:
    """"Firefox on Linux" from a user agent, for the sessions list."""
    ua = user_agent or ""
    browser = next((name for key, name in (("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"),
                                           ("Safari/", "Safari")) if key in ua), None)
    system = next((name for key, name in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Windows", "Windows"),
                                          ("Mac OS X", "macOS"), ("CrOS", "ChromeOS"), ("Linux", "Linux")) if key in ua), None)
    if browser and system:
        return f"{browser} on {system}"
    return browser or system or (ua[:40] if ua else "Unknown device")
