"""Recipes (admins): the recipe library, running recipes on guests, run history, and command
access (SSH) per Proxmox connection. The logic is in app/recipes.py and app/ssh.py."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import recipes as engine
from .. import ssh
from ..audit import audit
from ..db import SessionLocal, get_db
from ..deps import require_role
from ..models import ProxmoxConnection, Recipe, RecipeRun, User
from ..proxmox import ProxmoxError
from ..recipe_library import LIBRARY
from .proxmox.common import NODE_RE, linked_service_id

router = APIRouter(tags=["recipes"])
admin = require_role("admin")


# --- recipes ---------------------------------------------------------------------------------


class StepIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    type: Literal["run", "host", "restart"] = "run"
    run: str = Field(default="", max_length=100_000)
    action: Literal["docker-ready", "tun-device"] | None = None
    options: dict[str, bool] = {}

    @model_validator(mode="after")
    def check(self):
        if self.type == "run" and not self.run.strip():
            raise ValueError(f"step {self.name!r} has no commands")
        if self.type == "host" and not self.action:
            raise ValueError(f"step {self.name!r} needs a container change")
        if self.type != "run":
            self.run = ""
        if self.type != "host":
            self.action, self.options = None, {}
        self.options = {k: v for k, v in self.options.items() if k == "apparmor"}
        return self


class VariableIn(BaseModel):
    name: str = Field(pattern=engine.NAME_RE.pattern)
    label: str = Field(default="", max_length=128)
    default: str = Field(default="", max_length=4096)
    secret: bool = False
    required: bool = True
    help: str = Field(default="", max_length=500)

    @field_validator("name")
    @classmethod
    def not_reserved(cls, v: str) -> str:
        if v in engine.RESERVED or v.startswith("HUB_"):
            raise ValueError(f"{v} is used by the hub; pick another name")
        return v

    @model_validator(mode="after")
    def no_secret_default(self):
        if self.secret and self.default:
            raise ValueError(f"{self.name}: a secret can't have a saved default (pick it from the vault when you run)")
        return self


class RecipeIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=2000)
    applies_to: Literal["any", "lxc", "qemu"] = "any"
    steps: list[StepIn] = Field(min_length=1, max_length=50)
    variables: list[VariableIn] = Field(default=[], max_length=30)

    @model_validator(mode="after")
    def check(self):
        names = [v.name for v in self.variables]
        if len(names) != len(set(names)):
            raise ValueError("variable names must be different")
        if self.applies_to == "qemu" and any(s.type == "host" for s in self.steps):
            raise ValueError("container changes only work on containers")
        return self


def recipe_out(r: Recipe) -> dict:
    return {"id": r.id, "name": r.name, "description": r.description, "applies_to": r.applies_to, "steps": r.steps or [],
            "variables": r.variables or [], "library_key": r.library_key, "created_at": r.created_at, "updated_at": r.updated_at}


def _get(db: Session, recipe_id: int) -> Recipe:
    r = db.get(Recipe, recipe_id)
    if not r:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "recipe not found")
    return r


@router.get("/recipes")
def list_recipes(db: Session = Depends(get_db), _: User = Depends(admin)):
    return [recipe_out(r) for r in db.scalars(select(Recipe).order_by(Recipe.name))]


@router.get("/recipes/library")
def library(db: Session = Depends(get_db), _: User = Depends(admin)):
    added = set(db.scalars(select(Recipe.library_key).where(Recipe.library_key.is_not(None))))
    return [{"key": k, **v, "added": k in added} for k, v in LIBRARY.items()]


@router.post("/recipes/library/{key}", status_code=201)
def add_from_library(key: str, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    if key not in LIBRARY:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "no such starter recipe")
    item = RecipeIn(**LIBRARY[key])
    r = Recipe(**item.model_dump(), library_key=key, created_by=user.id)
    db.add(r)
    db.commit()
    audit(db, user, "recipe.create", r.name, {"from_library": key}, request)
    return recipe_out(r)


@router.post("/recipes", status_code=201)
def create_recipe(body: RecipeIn, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    r = Recipe(**body.model_dump(), created_by=user.id)
    r.name = r.name.strip()
    db.add(r)
    db.commit()
    audit(db, user, "recipe.create", r.name, request=request)
    return recipe_out(r)


@router.put("/recipes/{recipe_id}")
def update_recipe(recipe_id: int, body: RecipeIn, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    r = _get(db, recipe_id)
    for k, v in body.model_dump().items():
        setattr(r, k, v)
    r.name = r.name.strip()
    db.commit()
    audit(db, user, "recipe.update", r.name, request=request)
    return recipe_out(r)


@router.delete("/recipes/{recipe_id}", status_code=204)
def delete_recipe(recipe_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    r = _get(db, recipe_id)
    name = r.name
    db.delete(r)
    db.commit()
    audit(db, user, "recipe.delete", name, request=request)


# --- running ---------------------------------------------------------------------------------


class TargetIn(BaseModel):
    connection_id: int
    node: str = Field(pattern=NODE_RE.pattern)
    kind: Literal["lxc", "qemu"]
    vmid: int = Field(ge=100, le=999_999_999)
    name: str = Field(default="", max_length=255)


class VaultRef(BaseModel):
    vault: int


class RunIn(BaseModel):
    targets: list[TargetIn] = Field(default=[], max_length=200)
    tags: list[str] = Field(default=[], max_length=20)
    variables: dict[str, str | VaultRef] = {}
    snapshot: bool = False
    rollback_on_failure: bool = False
    start_stopped: bool = False

    def given(self) -> dict:
        return {k: (v.model_dump() if isinstance(v, VaultRef) else v) for k, v in self.variables.items()}


RUN_FIELDS = ("id", "batch", "recipe_id", "recipe_name", "automation_id", "connection_id", "node", "kind", "vmid", "guest_name",
              "trigger", "status", "step", "step_count", "message", "snapshot", "rolled_back", "created_at", "started_at", "finished_at")


def run_out(r: RecipeRun, user_names: dict[int, str] | None = None) -> dict:
    out = {k: getattr(r, k) for k in RUN_FIELDS}
    out["user"] = (user_names or {}).get(r.user_id) if r.user_id else None
    return out


@router.post("/recipes/{recipe_id}/run")
async def run_recipe(recipe_id: int, body: RunIn, request: Request, user: User = Depends(admin)):
    def prepare():
        with SessionLocal() as db:
            r = _get(db, recipe_id)
            try:
                env, masked, vault_ids = engine.resolve_variables(db, r, body.given())
            except engine.RecipeError as exc:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
            plan = engine.Plan(r.id, r.name, list(r.steps or []), env, masked,
                               engine.Options(body.snapshot, body.rollback_on_failure and body.snapshot, body.start_stopped),
                               user_id=user.id, vault_items=vault_ids)
            return plan, r.applies_to

    plan, applies_to = await run_in_threadpool(prepare)
    if not body.targets and not body.tags:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "pick at least one guest or tag")
    guests = await engine.resolve_targets([t.model_dump() for t in body.targets], body.tags, applies_to)
    if not guests:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            "no guests matched" + (" (this recipe is for " + ("containers" if applies_to == "lxc" else "VMs") + " only)"
                                                   if applies_to != "any" else ""))
    batch = engine.new_batch()

    def make():
        with SessionLocal() as db:
            rows = engine.create_runs(db, plan, guests, batch)
            audit(db, user, "recipe.start", plan.recipe_name,
                  {"batch": batch, "guests": [f"{g.connection_id}/{g.node}/{g.kind}/{g.vmid}" for g in guests],
                   "snapshot": plan.options.snapshot, "vault_items": plan.vault_items}, request,
                  service_id=linked_service_id(db, guests[0].connection_id, guests[0].vmid) if len(guests) == 1 else None)
            return [run_out(r) for r in rows]

    runs = await run_in_threadpool(make)
    engine.start(plan, [(r["id"], g) for r, g in zip(runs, guests, strict=True)], batch)
    await run_in_threadpool(engine.prune)
    return {"batch": batch, "runs": runs}


def _user_names(db: Session, rows) -> dict[int, str]:
    ids = {r.user_id for r in rows if r.user_id}
    return dict(db.execute(select(User.id, User.username).where(User.id.in_(ids))).all()) if ids else {}


@router.get("/recipe-runs")
def list_runs(connection_id: int | None = None, vmid: int | None = None, batch: str | None = None, recipe_id: int | None = None,
              limit: int = 50, db: Session = Depends(get_db), _: User = Depends(admin)):
    q = select(RecipeRun).order_by(RecipeRun.id.desc()).limit(max(1, min(limit, 200)))
    if connection_id is not None:
        q = q.where(RecipeRun.connection_id == connection_id)
    if vmid is not None:
        q = q.where(RecipeRun.vmid == vmid)
    if batch:
        q = q.where(RecipeRun.batch == batch)
    if recipe_id is not None:
        q = q.where(RecipeRun.recipe_id == recipe_id)
    rows = list(db.scalars(q))
    names = _user_names(db, rows)
    return [run_out(r, names) for r in rows]


@router.get("/recipe-runs/{run_id}")
def get_run(run_id: int, offset: int = 0, db: Session = Depends(get_db), _: User = Depends(admin)):
    """The run, and its log from character ``offset`` on (poll with the returned ``log_size``)."""
    r = db.get(RecipeRun, run_id)
    if not r:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    full = r.log or ""
    offset = max(0, min(offset, len(full)))
    return {**run_out(r, _user_names(db, [r])), "log": full[offset:], "log_offset": offset, "log_size": len(full)}


@router.post("/recipe-runs/{run_id}/cancel")
def cancel_run(run_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    r = db.get(RecipeRun, run_id)
    if not r:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if r.status not in ("queued", "running"):
        raise HTTPException(status.HTTP_409_CONFLICT, "this run already finished")
    if not engine.cancel(run_id):
        raise HTTPException(status.HTTP_409_CONFLICT, "this run isn't running in this hub process")
    audit(db, user, "recipe.cancel", r.recipe_name, {"run_id": run_id}, request,
          service_id=linked_service_id(db, r.connection_id, r.vmid))
    return {"ok": True}


async def _snapshot_call(run_id: int, method: str, sub: str, action: str, user: User, request: Request, data: dict | None = None):
    def load():
        with SessionLocal() as db:
            r = db.get(RecipeRun, run_id)
            if not r:
                raise HTTPException(status.HTTP_404_NOT_FOUND)
            if not r.snapshot:
                raise HTTPException(status.HTTP_409_CONFLICT, "this run didn't take a snapshot")
            if r.status in ("queued", "running"):
                raise HTTPException(status.HTTP_409_CONFLICT, "wait for the run to finish")
            return engine.Guest(r.connection_id, r.node, r.kind, r.vmid), r.snapshot

    g, snap = await run_in_threadpool(load)
    try:
        client = await engine._client(g.connection_id)
        upid = await client.request(method, f"{engine._path(g)}/snapshot/{snap}{sub}", data=data)
    except (engine.RecipeError, ProxmoxError) as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc

    def done():
        with SessionLocal() as db:
            r = db.get(RecipeRun, run_id)
            if action == "snapshot_rollback":
                r.rolled_back = True
            else:
                r.snapshot = None
            db.commit()
            audit(db, user, f"proxmox.{action}", f"{g.connection_id}/{g.node}/{g.kind}/{g.vmid}",
                  {"upid": upid, "snapshot": snap, "recipe_run": run_id}, request, service_id=linked_service_id(db, g.connection_id, g.vmid))

    await run_in_threadpool(done)
    return {"upid": upid}


@router.post("/recipe-runs/{run_id}/rollback")
async def rollback_run(run_id: int, request: Request, user: User = Depends(admin)):
    return await _snapshot_call(run_id, "POST", "/rollback", "snapshot_rollback", user, request, {"start": 1})


@router.delete("/recipe-runs/{run_id}/snapshot")
async def delete_run_snapshot(run_id: int, request: Request, user: User = Depends(admin)):
    return await _snapshot_call(run_id, "DELETE", "", "snapshot_delete", user, request)


# --- command access (SSH) per connection -----------------------------------------------------


class AccessIn(BaseModel):
    enabled: bool = True
    host: str | None = Field(default=None, max_length=255, pattern=r"^[A-Za-z0-9.:\[\]_-]*$")
    port: int = Field(default=22, ge=1, le=65535)
    user: str = Field(default="root", pattern=r"^[a-z_][a-z0-9_-]{0,31}$")


def _conn(db: Session, conn_id: int) -> ProxmoxConnection:
    c = db.get(ProxmoxConnection, conn_id)
    if not c:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "connection not found")
    return c


def access_out(db: Session, c: ProxmoxConnection) -> dict:
    from urllib.parse import urlparse

    public, _ = ssh.hub_key(db)
    return {
        "connection_id": c.id, "enabled": c.ssh_enabled, "host": c.ssh_host, "default_host": urlparse(c.base_url).hostname,
        "port": c.ssh_port, "user": c.ssh_user, "host_key_fingerprint": ssh.fingerprint(c.ssh_host_key),
        "public_key": public, "install_script": ssh.install_script(public), "uninstall_script": ssh.uninstall_script(),
        "helper_version": ssh.HELPER_VERSION,
    }


@router.get("/command-access/{conn_id}")
def get_access(conn_id: int, db: Session = Depends(get_db), _: User = Depends(admin)):
    return access_out(db, _conn(db, conn_id))


@router.put("/command-access/{conn_id}")
def set_access(conn_id: int, body: AccessIn, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    c = _conn(db, conn_id)
    host = (body.host or "").strip() or None
    if (host, body.port, body.user) != (c.ssh_host, c.ssh_port, c.ssh_user):
        c.ssh_host_key = None  # a different machine or account: pin again
    c.ssh_enabled, c.ssh_host, c.ssh_port, c.ssh_user = body.enabled, host, body.port, body.user
    db.commit()
    audit(db, user, "proxmox.command_access", c.name, {"enabled": body.enabled, "host": host, "port": body.port, "user": body.user},
          request)
    return access_out(db, c)


@router.post("/command-access/{conn_id}/test")
async def test_access(conn_id: int, _: User = Depends(admin)):
    try:
        info = await ssh.ping(conn_id)
    except ssh.SshError as exc:
        return {"ok": False, "error": str(exc)}

    def fp():
        with SessionLocal() as db:
            return ssh.fingerprint(db.get(ProxmoxConnection, conn_id).ssh_host_key)

    return {"ok": True, **info, "host_key_fingerprint": await run_in_threadpool(fp)}


@router.post("/command-access/{conn_id}/forget-host-key")
def forget_host_key(conn_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(admin)):
    c = _conn(db, conn_id)
    c.ssh_host_key = None
    db.commit()
    audit(db, user, "proxmox.command_access", c.name, {"forgot_host_key": True}, request)
    return access_out(db, c)
