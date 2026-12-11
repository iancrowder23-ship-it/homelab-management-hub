"""Make things on Proxmox (admin): a new container from a template with its setup and service page,
and a compose stack deployed to a running guest. The work is in app/provision.py."""

from __future__ import annotations

import asyncio
import ipaddress
import re

import yaml
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select

from ... import provision
from ... import recipes as engine
from ...db import SessionLocal
from ...deps import require_role
from ...models import ProxmoxConnection, Recipe, User
from .common import NODE_RE, STORAGE_RE, _client, _node, _pve

router = APIRouter()
admin = require_role("admin")
HOST_RE = re.compile(r"^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$")
TAG_RE = re.compile(r"^[a-z0-9_][a-z0-9_.+-]{0,63}$")


@router.get("/{conn_id}/{node}/create-options")
async def create_options(conn_id: int, node: str, _: User = Depends(admin)):
    """What the new-container form offers: templates, storages, bridges, the next free id and
    saved recipes that work without extra values."""
    node = _node(node)
    client = await _client(conn_id)
    storages, nextid, network = await asyncio.gather(
        _pve(client, "GET", f"/nodes/{node}/storage", params={"enabled": 1}),
        _pve(client, "GET", "/cluster/nextid"),
        _pve(client, "GET", f"/nodes/{node}/network", params={"type": "any_bridge"}),
    )
    storages = storages or []

    async def templates(s: dict) -> list[dict]:
        try:
            rows = await client.request("GET", f"/nodes/{node}/storage/{s['storage']}/content", params={"content": "vztmpl"}) or []
        except Exception:  # noqa: BLE001 - an unreachable storage just has no templates
            return []
        return [{"volid": r["volid"], "size": r.get("size"), "name": r["volid"].split("/", 1)[-1]} for r in rows if r.get("volid")]

    tmpl_lists = await asyncio.gather(*(templates(s) for s in storages if "vztmpl" in (s.get("content") or "")))

    def recipes():
        with SessionLocal() as db:
            out = []
            for r in db.scalars(select(Recipe).order_by(Recipe.name)):
                needs = [v.get("label") or v["name"] for v in r.variables or [] if v.get("required", True) and not v.get("default")]
                out.append({"id": r.id, "name": r.name, "applies_to": r.applies_to, "needs": needs})
            c = db.get(ProxmoxConnection, conn_id)
            return out, bool(c and c.ssh_enabled)

    recipe_rows, ssh_ready = await run_in_threadpool(recipes)
    return {
        "nextid": int(nextid),
        "templates": sorted((t for lst in tmpl_lists for t in lst), key=lambda t: t["name"]),
        "storages": [{"storage": s["storage"], "type": s.get("type"), "avail": s.get("avail"), "total": s.get("total")}
                     for s in storages if "rootdir" in (s.get("content") or "")],
        "bridges": sorted(n["iface"] for n in network or [] if n.get("iface")),
        "recipes": recipe_rows,
        "command_access": ssh_ready,
    }


class NewContainerIn(BaseModel):
    hostname: str = Field(min_length=1, max_length=63)
    vmid: int | None = Field(default=None, ge=100, le=999_999_999)
    template: str = Field(min_length=3, max_length=255, pattern=r"^[A-Za-z0-9._-]+:vztmpl/[^\s/]+$")
    storage: str = Field(pattern=STORAGE_RE.pattern)
    disk_gb: int = Field(default=8, ge=1, le=4096)
    cores: int = Field(default=1, ge=1, le=128)
    memory: int = Field(default=1024, ge=64, le=1_048_576)
    swap: int = Field(default=512, ge=0, le=1_048_576)
    bridge: str = Field(default="vmbr0", pattern=r"^[A-Za-z0-9._-]{1,32}$")
    ip: str = "dhcp"
    gateway: str | None = None
    unprivileged: bool = True
    nesting: bool = True
    onboot: bool = True
    password: str | None = Field(default=None, min_length=5, max_length=128)
    ssh_keys: str | None = Field(default=None, max_length=8000)
    tags: list[str] = Field(default=[], max_length=20)
    description: str | None = Field(default=None, max_length=8000)
    update: bool = True
    tools: bool = True
    docker: bool = False
    timezone: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_+/-]+$")
    recipe_ids: list[int] = Field(default=[], max_length=10)
    create_service: bool = True
    service_port: int | None = Field(default=None, ge=1, le=65535)
    group_id: int | None = None


@router.post("/{conn_id}/{node}/lxc", status_code=202)
async def new_container(conn_id: int, node: str, body: NewContainerIn, user: User = Depends(admin)):
    if not NODE_RE.match(node):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad node name")
    if not HOST_RE.match(body.hostname):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "the hostname may use letters, digits, - and dots")
    if body.ip != "dhcp":
        try:
            ipaddress.ip_interface(body.ip)
        except ValueError as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "IP must be dhcp or an address with its prefix, like 10.0.0.20/24") from exc
        if "/" not in body.ip:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "add the prefix length to the IP, like 10.0.0.20/24")
        if body.gateway:
            try:
                ipaddress.ip_address(body.gateway)
            except ValueError as exc:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "the gateway isn't an IP address") from exc
    tags = sorted({t.strip().lower() for t in body.tags if t.strip()})
    if any(not TAG_RE.match(t) for t in tags):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "tags use lowercase letters, digits and - _ . +")
    if body.ssh_keys and any(not ln.strip().startswith(("ssh-", "ecdsa-", "sk-")) for ln in body.ssh_keys.strip().splitlines() if ln.strip()):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "SSH keys are public key lines (ssh-ed25519 AAAA…)")
    if not body.password and not body.ssh_keys:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "set a root password or an SSH key, or you can't sign in to it")
    spec = provision.NewContainer(connection_id=conn_id, node=node, **{**body.model_dump(), "tags": tags})
    try:
        await run_in_threadpool(provision.validate_new, spec, user.id)
    except engine.RecipeError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    await _client(conn_id)  # 404 for an unknown connection
    return provision.start_new_container(spec, user.id)


class StackIn(BaseModel):
    connection_id: int
    node: str = Field(pattern=NODE_RE.pattern)
    kind: str = Field(pattern=r"^(lxc|qemu)$")
    vmid: int = Field(ge=100, le=999_999_999)
    guest_name: str = Field(default="", max_length=255)
    name: str = Field(pattern=provision.STACK_RE.pattern)
    compose: str = Field(min_length=10, max_length=200_000)
    env: str = Field(default="", max_length=50_000)
    create_service: bool = True
    service_name: str | None = Field(default=None, max_length=128)
    service_port: int | None = Field(default=None, ge=1, le=65535)
    group_id: int | None = None


@router.post("/stacks", status_code=202)
async def deploy_stack(body: StackIn, user: User = Depends(admin)):
    """Deploy a compose stack to a guest (it's started first if it's stopped)."""
    try:
        doc = yaml.safe_load(body.compose)
    except yaml.YAMLError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"the compose file isn't valid YAML: {exc}") from exc
    if not isinstance(doc, dict) or not isinstance(doc.get("services"), dict) or not doc["services"]:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "the compose file needs a services: section")
    port = body.service_port
    if port is None:  # the first published port, as a guess for the service's address
        for svc in doc["services"].values():
            for p in (svc or {}).get("ports") or []:
                m = re.match(r"^(?:[\d.]+:)?(\d+):\d+", str(p))
                if m:
                    port = int(m.group(1))
                    break
            if port:
                break
    await _client(body.connection_id)
    stack = provision.Stack(**{**body.model_dump(), "service_port": port})
    return provision.start_deploy(stack, user.id)


@router.get("/jobs/{job_id}")
def job_status(job_id: str, _: User = Depends(admin)):
    job = provision.JOBS.get(job_id)
    if not job:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "that job isn't known (the hub may have restarted)")
    return job
