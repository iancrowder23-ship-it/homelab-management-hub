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
    return hub_window(db) is not None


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
