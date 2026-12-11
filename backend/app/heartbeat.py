"""Heartbeat ("push") monitors: instead of the hub checking something, a cron job, backup script
or recipe calls the monitor's URL when it runs, and the monitor goes down when the calls stop.

    curl -fsS http://hub:8080/api/hooks/push/<monitor id>/<token>            # all good
    curl -fsS "http://hub:8080/api/hooks/push/<id>/<token>?status=down&msg=disk%20full"

``interval_seconds`` is how often a check-in is expected and ``config.grace_seconds`` (default
60) how late one may be. The token is an HMAC of the monitor id and ``config.nonce`` with the
hub's session key, so nothing secret is stored; "New URL" changes the nonce. The scheduler only
looks at a push monitor once its check-in is overdue (monitoring._due).
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import UTC, datetime, timedelta

from .config import settings

DEFAULT_GRACE = 60


def new_nonce() -> str:
    return secrets.token_hex(8)


def token(monitor_id: int, nonce: str) -> str:
    mac = hmac.new(settings.secret_key.encode(), f"push:{monitor_id}:{nonce}".encode(), hashlib.sha256)
    return mac.hexdigest()[:32]


def check_token(monitor_id: int, nonce: str | None, given: str) -> bool:
    return bool(nonce) and hmac.compare_digest(token(monitor_id, nonce or ""), given)


def path(monitor_id: int, nonce: str) -> str:
    return f"/api/hooks/push/{monitor_id}/{token(monitor_id, nonce)}"


def deadline(last_push: dict | None, created_at: datetime, interval: int, grace: int | None) -> datetime:
    since = datetime.fromisoformat(last_push["at"]) if last_push and last_push.get("at") else created_at
    return since + timedelta(seconds=interval + (DEFAULT_GRACE if grace is None else grace))


def overdue_message(last_push: dict | None, now: datetime | None = None) -> str:
    if not last_push or not last_push.get("at"):
        return "no check-in yet"
    ago = int(((now or datetime.now(UTC)) - datetime.fromisoformat(last_push["at"])).total_seconds())
    if ago < 120:
        return f"no check-in for {ago} s"
    if ago < 7200:
        return f"no check-in for {ago // 60} min"
    return f"no check-in for {ago // 3600} h"
