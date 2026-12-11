"""Automations CRUD (admins). The logic is in app/automations.py."""

import asyncio
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import automations as auto
from ..audit import audit
from ..backup_schedule import ScheduleError, zone
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import require_role
from ..models import Automation, Monitor, ProxmoxConnection, Recipe, Service, User

router = APIRouter(tags=["automations"])
_background: set[asyncio.Task] = set()


class GuestBackupConfig(BaseModel):
    connection_id: int
    node: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._-]+$")
    kind: Literal["lxc", "qemu"]
    vmid: int = Field(ge=100, le=999_999_999)
    storage: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._-]+$")
    mode: Literal["snapshot", "suspend", "stop"] = "snapshot"


class Schedule(BaseModel):
    frequency: Literal["daily", "weekly"] = "daily"
    hour: int = Field(default=3, ge=0, le=23)
    weekday: int = Field(default=0, ge=0, le=6)
    timezone: str = "UTC"


class WebhookConfig(BaseModel):
    url: str = Field(pattern=r"^https?://\S+$", max_length=1024)
    events: list[Literal["monitor.down", "monitor.warn", "monitor.up"]] = Field(default=["monitor.down", "monitor.up"], min_length=1)
    service_id: int | None = None
    monitor_id: int | None = None


class RecipeTarget(BaseModel):
    connection_id: int
    node: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._-]+$")
    kind: Literal["lxc", "qemu"]
    vmid: int = Field(ge=100, le=999_999_999)
    name: str = Field(default="", max_length=255)


class RecipeConfig(BaseModel):
    recipe_id: int
    targets: list[RecipeTarget] = Field(default=[], max_length=200)
    tags: list[str] = Field(default=[], max_length=20)
    snapshot: bool = False
    rollback_on_failure: bool = False
    start_stopped: bool = False
    # Non-secret variable values, or {"vault": item id}. Secret values go in AutomationIn.secrets.
    variables: dict[str, str | dict[str, int]] = {}


class NewGuestConfig(BaseModel):
    recipe_id: int
    tags: list[str] = Field(min_length=1, max_length=20)
    snapshot: bool = False
    rollback_on_failure: bool = False
    start_stopped: bool = True
    variables: dict[str, str | dict[str, int]] = {}


class AutomationIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    kind: Literal["guest_backup", "recipe", "monitor_webhook", "recipe_on_new"]
    enabled: bool = True
    config: dict = {}
    schedule: dict = {}
    # Webhook headers (secret). None keeps the stored ones; {} clears them.
    headers: dict[str, str] | None = None
    # Recipe: values for the recipe's secret variables. None keeps the stored ones.
    secrets: dict[str, str] | None = None


def automation_out(a: Automation) -> dict:
    nxt = auto.next_run(a)
    return {
        "id": a.id, "name": a.name, "kind": a.kind, "enabled": a.enabled, "config": a.config or {},
        "schedule": auto.schedule_of(a) if a.kind in auto.SCHEDULED else {},
        "headers_set": sorted((decrypt_json(a.secret_config_enc, auto.PURPOSE, {}) or {}).keys()) if a.kind == "monitor_webhook" else [],
        "secrets_set": sorted(((decrypt_json(a.secret_config_enc, auto.PURPOSE, {}) or {}).get("variables") or {}).keys())
        if a.kind in ("recipe", "recipe_on_new") else [],
        "last_run_at": a.last_run_at, "last_ok": a.last_ok, "last_message": a.last_message,
        "next_run_at": nxt, "created_at": a.created_at,
    }


def _validate(db: Session, body: AutomationIn) -> tuple[dict, dict]:
    try:
        if body.kind == "guest_backup":
            cfg = GuestBackupConfig(**body.config).model_dump()
            sched = Schedule(**body.schedule).model_dump()
            zone(sched["timezone"])
            if not db.get(ProxmoxConnection, cfg["connection_id"]):
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "Proxmox connection not found")
            return cfg, sched
        if body.kind in ("recipe", "recipe_on_new"):
            if body.kind == "recipe":
                cfg = RecipeConfig(**body.config).model_dump()
                sched = Schedule(**body.schedule).model_dump()
                zone(sched["timezone"])
            else:
                cfg, sched = NewGuestConfig(**body.config).model_dump(), {}
                cfg["tags"] = [t.strip().lower() for t in cfg["tags"] if t.strip()]
            recipe = db.get(Recipe, cfg["recipe_id"])
            if not recipe:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "recipe not found")
            if not cfg.get("targets") and not [t for t in cfg["tags"] if t.strip()]:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "pick at least one guest or tag")
            secret_names = {v["name"] for v in recipe.variables or [] if v.get("secret")}
            cfg["variables"] = {k: v for k, v in cfg["variables"].items()
                                if k in {v["name"] for v in recipe.variables or []} and (k not in secret_names or isinstance(v, dict))}
            cfg["rollback_on_failure"] = cfg["rollback_on_failure"] and cfg["snapshot"]
            return cfg, sched
        cfg = WebhookConfig(**body.config).model_dump()
        if cfg["service_id"] and not db.get(Service, cfg["service_id"]):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "service not found")
        if cfg["monitor_id"] and not db.get(Monitor, cfg["monitor_id"]):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "monitor not found")
        return cfg, {}
    except ValidationError as exc:
        msg = "; ".join(f"{'.'.join(str(p) for p in e['loc'])}: {e['msg']}" for e in exc.errors())
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, msg) from exc
    except ScheduleError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc


def _secret(body: AutomationIn, current: str | None) -> str | None:
    """The encrypted secret for the kind: webhook headers, or a recipe's secret variable values.
    ``None`` in the body keeps the current one."""
    if body.kind == "monitor_webhook":
        if body.headers is None:
            return current
        return encrypt_json(body.headers, auto.PURPOSE) if body.headers else None
    if body.kind in ("recipe", "recipe_on_new"):
        if body.secrets is None:
            return current
        kept = {k: v for k, v in body.secrets.items() if v}
        return encrypt_json({"variables": kept}, auto.PURPOSE) if kept else None
    return None


@router.get("/automations")
def list_automations(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return [automation_out(a) for a in db.scalars(select(Automation).order_by(Automation.id))]


@router.post("/automations", status_code=201)
def create_automation(body: AutomationIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    cfg, sched = _validate(db, body)
    a = Automation(name=body.name.strip(), kind=body.kind, enabled=body.enabled, config=cfg, schedule=sched,
                   since=datetime.now(UTC), created_by=user.id,
                   secret_config_enc=_secret(body, None))
    db.add(a)
    db.commit()
    audit(db, user, "automation.create", a.name, {"kind": a.kind}, request)
    return automation_out(a)


@router.put("/automations/{automation_id}")
def update_automation(automation_id: int, body: AutomationIn, request: Request, db: Session = Depends(get_db),
                      user: User = Depends(require_role("admin"))):
    a = db.get(Automation, automation_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if body.kind != a.kind:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "an automation's kind can't change; make a new one")
    cfg, sched = _validate(db, body)
    if sched != (a.schedule or {}) or (body.enabled and not a.enabled):
        a.since = datetime.now(UTC)  # don't run straight away for a slot that already passed
    if a.kind == "recipe_on_new":  # keep which guests were handled already
        cfg = {**cfg, **{k: a.config[k] for k in ("seen", "seeded") if k in (a.config or {})}}
    a.name, a.enabled, a.config, a.schedule = body.name.strip(), body.enabled, cfg, sched
    a.secret_config_enc = _secret(body, a.secret_config_enc)
    db.commit()
    audit(db, user, "automation.update", a.name, {"kind": a.kind, "enabled": a.enabled}, request)
    return automation_out(a)


@router.delete("/automations/{automation_id}", status_code=204)
def delete_automation(automation_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    a = db.get(Automation, automation_id)
    if not a:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = a.name
    db.delete(a)
    db.commit()
    audit(db, user, "automation.delete", name, request=request)


@router.post("/automations/{automation_id}/run")
async def run_automation(automation_id: int, user: User = Depends(require_role("admin"))):
    """Run now: a guest backup starts its vzdump; a recipe starts on its guests; a webhook gets
    a test event."""
    from fastapi.concurrency import run_in_threadpool

    from ..db import SessionLocal

    def kind():
        with SessionLocal() as db:
            a = db.get(Automation, automation_id)
            return a.kind if a else None

    k = await run_in_threadpool(kind)
    if not k:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if k == "guest_backup":
        ok, message = await auto.run_guest_backup(automation_id, "manual", user)
    elif k == "recipe_on_new":
        return {"ok": False, "message": "This one runs by itself when a new guest gets its tag."}
    elif k == "recipe":
        if automation_id in auto._running:
            return {"ok": False, "message": "already running"}
        task = asyncio.create_task(auto.run_recipe(automation_id, "manual", user.id))
        _background.add(task)
        task.add_done_callback(_background.discard)
        ok, message = True, "Started. Follow it in Run history."
    else:
        ok, message = await run_in_threadpool(auto.test_webhook, automation_id, user)
    return {"ok": ok, "message": message}
