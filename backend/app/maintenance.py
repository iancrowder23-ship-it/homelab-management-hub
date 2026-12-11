"""Hub-wide maintenance window: silence every monitor and Grafana alert, for example during a
Proxmox host upgrade. Per-service maintenance lives on the service (see routers/sites.py).

Stored in ``app_settings`` under "maintenance": {since, until, reason, by}. While it's on,
monitors keep running and statuses keep updating, but alert states don't move (as with a
service's own maintenance), so anything still broken when the window ends alerts then.
Grafana alerts are still recorded on their services; only the notifications are held back.
Security and Proxmox events are always sent.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy.orm import Session

from .db import SessionLocal
from .models import AppSetting, AuditLog

KEY = "maintenance"


def _parse(v: str | None) -> datetime | None:
    return datetime.fromisoformat(v) if v else None


def hub_window(db: Session) -> dict | None:
    """The current window, or None. An expired window counts as off even before the scheduler
    has cleared it."""
    row = db.get(AppSetting, KEY)
    v = row.value if row else {}
    if not v or not v.get("since"):
        return None
    until = _parse(v.get("until"))
    if until and until <= datetime.now(UTC):
        return None
    return {"since": v["since"], "until": v.get("until"), "reason": v.get("reason"), "by": v.get("by")}


def hub_quiet(db: Session) -> bool:
    """A one-off window or an open hub-wide recurring window (see below)."""
    return quiet_scope(db)[0]


def set_window(db: Session, since: datetime, until: datetime | None, reason: str | None, by: str | None) -> dict:
    value = {"since": since.isoformat(), "until": until.isoformat() if until else None, "reason": reason, "by": by}
    row = db.get(AppSetting, KEY)
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=KEY, value=value))
    return value


def clear_window(db: Session) -> None:
    row = db.get(AppSetting, KEY)
    if row:
        row.value = {}


def end_expired_hub_maintenance() -> None:
    """Called by the monitor runner: clear a window whose end time has passed."""
    with SessionLocal() as db:
        row = db.get(AppSetting, KEY)
        v = row.value if row else {}
        until = _parse((v or {}).get("until"))
        if v and v.get("since") and until and until <= datetime.now(UTC):
            db.add(AuditLog(action="hub.maintenance_end", target="hub", detail={"reason": v.get("reason"), "automatic": True}))
            row.value = {}
            db.commit()


# --- recurring windows ------------------------------------------------------------------------
# app_settings["maintenance_windows"] = {"windows": [{id, name, days: [0-6, Monday = 0], start "HH:MM",
# minutes, timezone, service_ids: [] (empty = the whole hub), enabled}]}. While one is open, it
# silences alerts like a one-off window: hub-wide when it has no services, else only for those.

WINDOWS_KEY = "maintenance_windows"


def windows(db: Session) -> list[dict]:
    row = db.get(AppSetting, WINDOWS_KEY)
    return list(((row.value or {}) if row else {}).get("windows") or [])


def save_windows(db: Session, items: list[dict]) -> None:
    row = db.get(AppSetting, WINDOWS_KEY)
    if row:
        row.value = {"windows": items}
    else:
        db.add(AppSetting(key=WINDOWS_KEY, value={"windows": items}))


def window_open(w: dict, now: datetime | None = None) -> tuple[datetime, datetime] | None:
    """(start, end) of the occurrence of ``w`` that is open at ``now``, if any."""
    from datetime import timedelta
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    if not w.get("enabled", True):
        return None
    try:
        zone = ZoneInfo(w.get("timezone") or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("UTC")
    now = (now or datetime.now(UTC)).astimezone(zone)
    try:
        h, m = (int(x) for x in str(w.get("start", "02:00")).split(":"))
    except ValueError:
        return None
    minutes = max(1, int(w.get("minutes", 60)))
    days = {int(d) for d in w.get("days") or []}
    # An occurrence that started on an earlier day can still be open (a window past midnight).
    for back in range(0, minutes // 1440 + 2):
        day = now - timedelta(days=back)
        if day.weekday() not in days:
            continue
        start = day.replace(hour=h % 24, minute=m % 60, second=0, microsecond=0)
        end = start + timedelta(minutes=minutes)
        if start <= now < end:
            return start.astimezone(UTC), end.astimezone(UTC)
    return None


def next_open(w: dict, now: datetime | None = None) -> datetime | None:
    """When the window next opens (for the settings list)."""
    from datetime import timedelta
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

    if not w.get("enabled", True) or not w.get("days"):
        return None
    try:
        zone = ZoneInfo(w.get("timezone") or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("UTC")
    now = (now or datetime.now(UTC)).astimezone(zone)
    try:
        h, m = (int(x) for x in str(w.get("start", "02:00")).split(":"))
    except ValueError:
        return None
    for ahead in range(0, 8):
        day = now + timedelta(days=ahead)
        start = day.replace(hour=h % 24, minute=m % 60, second=0, microsecond=0)
        if day.weekday() in {int(d) for d in w["days"]} and start > now:
            return start.astimezone(UTC)
    return None


def open_windows(db: Session, now: datetime | None = None) -> list[dict]:
    out = []
    for w in windows(db):
        span = window_open(w, now)
        if span:
            out.append({**w, "opened_at": span[0].isoformat(), "closes_at": span[1].isoformat()})
    return out


def quiet_scope(db: Session) -> tuple[bool, set[int]]:
    """(the whole hub is quiet, ids of services that are quiet), from the one-off window and
    every open recurring window."""
    hub = hub_window(db) is not None
    services: set[int] = set()
    for w in open_windows(db):
        if not w.get("service_ids"):
            hub = True
        services.update(int(s) for s in w.get("service_ids") or [])
    return hub, services
