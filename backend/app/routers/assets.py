"""Hardware records (the Hardware page): machines, drives, network gear, UPSes… with serials,
purchase and warranty dates. Everyone can read them; editors change them. A drive or card can sit
inside its machine (``parent_id``). Warranties that end within 30 days are announced by the
health watcher (app/health.py)."""

from __future__ import annotations

from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import Asset, Service, User

router = APIRouter(prefix="/assets", tags=["assets"])

KINDS = ("server", "drive", "nas", "network", "ups", "computer", "card", "peripheral", "other")


def asset_out(a: Asset, services: dict[int, dict]) -> dict:
    return {
        "id": a.id, "name": a.name, "kind": a.kind, "status": a.status, "make": a.make, "model": a.model, "serial": a.serial,
        "location": a.location, "parent_id": a.parent_id, "service_id": a.service_id, "service": services.get(a.service_id),
        "vendor": a.vendor, "price": a.price, "purchased_on": a.purchased_on, "warranty_until": a.warranty_until,
        "warranty_days_left": (a.warranty_until - date.today()).days if a.warranty_until else None,
        "specs": a.specs, "notes": a.notes, "updated_at": a.updated_at,
    }


def _services(db: Session) -> dict[int, dict]:
    return {s.id: {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} for s in db.scalars(select(Service))}


class AssetIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    kind: Literal[KINDS] = "other"  # type: ignore[valid-type]
    status: Literal["in_use", "spare", "planned", "retired"] = "in_use"
    make: str | None = Field(default=None, max_length=128)
    model: str | None = Field(default=None, max_length=128)
    serial: str | None = Field(default=None, max_length=128)
    location: str | None = Field(default=None, max_length=128)
    parent_id: int | None = None
    service_id: int | None = None
    vendor: str | None = Field(default=None, max_length=128)
    price: str | None = Field(default=None, max_length=32)
    purchased_on: date | None = None
    warranty_until: date | None = None
    specs: str | None = Field(default=None, max_length=5000)
    notes: str | None = Field(default=None, max_length=20000)


def _apply(db: Session, a: Asset, body: AssetIn) -> None:
    if body.parent_id is not None:
        if body.parent_id == a.id:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "it can't be inside itself")
        parent = db.get(Asset, body.parent_id)
        seen = {a.id}
        while parent:  # no loops: a machine can't end up inside its own drive
            if parent.id in seen:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "that would put it inside itself")
            seen.add(parent.id)
            parent = db.get(Asset, parent.parent_id) if parent.parent_id else None
        if not db.get(Asset, body.parent_id):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "unknown parent")
    if body.service_id is not None and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "unknown service")
    for k, v in body.model_dump().items():
        setattr(a, k, v.strip() if isinstance(v, str) else v)
    for k in ("make", "model", "serial", "location", "vendor", "price", "specs", "notes"):
        if getattr(a, k) == "":
            setattr(a, k, None)


@router.get("")
def list_assets(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    services = _services(db)
    return [asset_out(a, services) for a in db.scalars(select(Asset).order_by(Asset.name))]


@router.post("", status_code=201)
def create_asset(body: AssetIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    a = Asset()
    _apply(db, a, body)
    db.add(a)
    db.commit()
    audit(db, user, "asset.create", a.name, {"asset_id": a.id}, request, service_id=a.service_id)
    return asset_out(a, _services(db))


@router.put("/{asset_id}")
def update_asset(asset_id: int, body: AssetIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    a = db.get(Asset, asset_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    _apply(db, a, body)
    db.commit()
    audit(db, user, "asset.update", a.name, {"asset_id": a.id}, request, service_id=a.service_id)
    return asset_out(a, _services(db))


@router.delete("/{asset_id}", status_code=204)
def delete_asset(asset_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    a = db.get(Asset, asset_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = a.name
    db.delete(a)
    db.commit()
    audit(db, user, "asset.delete", name, {"asset_id": asset_id}, request)
