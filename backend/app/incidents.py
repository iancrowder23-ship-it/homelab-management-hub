"""Incidents: outages with a note on what happened.

A monitor alerting "down" opens an incident on its service (unless one is already open for that
monitor), and the recovery resolves it, so the list fills itself. People add the cause and notes
afterwards, or log one by hand (a power cut, an ISP outage). Automatic incidents don't notify on
their own: the monitor alert already did. Ones logged or resolved by hand go to "incident"
channels.
"""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Incident, Monitor


def on_alert_change(db: Session, m: Monitor, before: str | None, message: str | None) -> None:
    """Called from monitoring.save_result when a monitor's alert state changes (not committed)."""
    open_one = db.scalar(select(Incident).where(Incident.monitor_id == m.id, Incident.status == "open").limit(1))
    if m.alert_state == "down" and not open_one:
        db.add(Incident(service_id=m.service_id, monitor_id=m.id, title=f"{m.name} went down", severity="down",
                        started_at=datetime.now(UTC), notes=f"First error: {message}" if message else None))
    elif m.alert_state == "up" and open_one:
        open_one.status, open_one.resolved_at = "resolved", datetime.now(UTC)


def out(i: Incident, services: dict[int, dict] | None = None) -> dict:
    end = i.resolved_at or datetime.now(UTC)
    return {
        "id": i.id, "title": i.title, "status": i.status, "severity": i.severity, "service_id": i.service_id,
        "service": (services or {}).get(i.service_id) if i.service_id else None, "monitor_id": i.monitor_id,
        "started_at": i.started_at, "resolved_at": i.resolved_at, "minutes": max(0, int((end - i.started_at).total_seconds() // 60)),
        "cause": i.cause, "notes": i.notes, "automatic": i.monitor_id is not None, "updated_at": i.updated_at,
    }
