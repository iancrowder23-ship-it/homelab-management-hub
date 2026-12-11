"""Incidents (app/incidents.py): read by everyone, written by editors."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..incidents import out
from ..models import Incident, Service, User
from ..notify import Event, dispatch

router = APIRouter(prefix="/incidents", tags=["incidents"])


def _services(db: Session) -> dict[int, dict]:
    return {s.id: {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} for s in db.scalars(select(Service))}


@router.get("")
def list_incidents(service_id: int | None = None, state: Literal["open", "resolved", "all"] = "all", limit: int = 100,
                   db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    q = select(Incident).order_by(Incident.started_at.desc()).limit(max(1, min(limit, 500)))
    if service_id is not None:
        q = q.where(Incident.service_id == service_id)
    if state != "all":
        q = q.where(Incident.status == state)
    services = _services(db)
    return [out(i, services) for i in db.scalars(q)]


class IncidentIn(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    service_id: int | None = None
    severity: Literal["down", "warn", "info"] = "down"
    status: Literal["open", "resolved"] = "open"
    started_at: datetime | None = None
    resolved_at: datetime | None = None
    cause: str | None = Field(default=None, max_length=5000)
    notes: str | None = Field(default=None, max_length=50000)


def _aware(d: datetime | None) -> datetime | None:
    return d.replace(tzinfo=UTC) if d and d.tzinfo is None else d


def _event(i: Incident, verb: str, user: User) -> Event:
    sev = "good" if i.status == "resolved" else {"down": "bad", "warn": "warn"}.get(i.severity, "info")
    return Event("incident", f"Incident {verb}: {i.title}", (i.cause or "No cause written yet.") + f" · by {user.username}", sev,
                 "/status/incidents", {"incident_id": i.id, "service_id": i.service_id, "status": i.status})


@router.post("", status_code=201)
def create_incident(body: IncidentIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    if body.service_id is not None and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "unknown service")
    now = datetime.now(UTC)
    i = Incident(title=body.title.strip(), service_id=body.service_id, severity=body.severity, status=body.status,
                 started_at=_aware(body.started_at) or now, cause=body.cause, notes=body.notes, created_by=user.id)
    if body.status == "resolved":
        i.resolved_at = _aware(body.resolved_at) or now
    db.add(i)
    db.commit()
    audit(db, user, "incident.create", i.title, {"incident_id": i.id}, request, service_id=i.service_id)
    dispatch(_event(i, "logged", user))
    return out(i, _services(db))


@router.put("/{incident_id}")
def update_incident(incident_id: int, body: IncidentIn, request: Request, db: Session = Depends(get_db),
                    user: User = Depends(require_role("editor"))):
    i = db.get(Incident, incident_id)
    if not i:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if body.service_id is not None and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "unknown service")
    was_open = i.status == "open"
    i.title, i.service_id, i.severity, i.cause, i.notes = body.title.strip(), body.service_id, body.severity, body.cause, body.notes
    if body.started_at:
        i.started_at = _aware(body.started_at)
    i.status = body.status
    if body.status == "resolved":
        i.resolved_at = _aware(body.resolved_at) or i.resolved_at or datetime.now(UTC)
    else:
        i.resolved_at = None
    if i.resolved_at and i.resolved_at < i.started_at:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "it can't end before it started")
    db.commit()
    audit(db, user, "incident.update", i.title, {"incident_id": i.id, "status": i.status}, request, service_id=i.service_id)
    if was_open and i.status == "resolved":
        dispatch(_event(i, "resolved", user))
    return out(i, _services(db))


@router.delete("/{incident_id}", status_code=204)
def delete_incident(incident_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    i = db.get(Incident, incident_id)
    if not i:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    title, service_id = i.title, i.service_id
    db.delete(i)
    db.commit()
    audit(db, user, "incident.delete", title, {"incident_id": incident_id}, request, service_id=service_id)
