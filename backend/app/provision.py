"""Jobs that make something new on Proxmox in one go, and report progress while they run:

new_container   create an LXC from a template (Proxmox API), set it up with the starter steps and
                any saved recipes (one recipe run, so its output is in Run history), and make its
                service page.
deploy_stack    write a compose file (and .env) into /opt/stacks/<name> on a running guest, install
                Docker if it's missing, `docker compose up -d`, and make or update the service page
                with the compose file attached as a doc.

Jobs live in memory (``JOBS``): a restart forgets them, but the guest, its recipe run and its
service stay. Each job ends with ``state`` ok or failed and a ``message``.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import re
import secrets
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime

from sqlalchemy import func, select

from . import recipe_library as lib
from . import recipes as engine
from .audit import audit
from .db import SessionLocal
from .models import Doc, Recipe, Service, User
from .proxmox import ProxmoxClient, ProxmoxError, load_conn

JOBS: dict[str, dict] = {}
_tasks: set[asyncio.Task] = set()
STACK_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")


def _job(kind: str, **info) -> dict:
    job_id = secrets.token_hex(6)
    job = {"id": job_id, "kind": kind, "state": "running", "message": "Starting…", "steps": [], "started_at": datetime.now(UTC).isoformat(),
           **info}
    JOBS[job_id] = job
    if len(JOBS) > 50:  # keep the newest 50
        for old in sorted(JOBS.values(), key=lambda j: j["started_at"])[: len(JOBS) - 50]:
            JOBS.pop(old["id"], None)
    return job


def _say(job: dict, message: str) -> None:
    job["message"] = message
    job["steps"].append({"at": datetime.now(UTC).isoformat(), "text": message})


def _spawn(coro) -> None:
    task = asyncio.create_task(coro)
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


def _make_service(user_id: int | None, name: str, conn_id: int, node: str, kind: str, vmid: int, ip: str | None, port: int | None,
                  group_id: int | None, tags: list[str]) -> str:
    from .routers.services import _slugify, probe_logo_later

    with SessionLocal() as db:
        existing = db.scalar(select(Service).where(Service.proxmox_connection_id == conn_id, Service.proxmox_vmid == vmid).limit(1))
        if existing:
            if ip and not existing.ip:
                existing.ip = ip
            db.commit()
            return existing.slug
        pos = (db.scalar(select(func.max(Service.position)).where(Service.group_id == group_id)) or 0) + 1
        url = f"http://{ip}:{port}" if ip and port else None
        s = Service(name=name, slug=_slugify(db, name), group_id=group_id, position=pos, created_by=user_id, ip=ip, url=url,
                    links=[{"label": "Open", "url": url, "icon": None}] if url else [],
                    ports=[{"port": port, "protocol": "tcp", "label": None}] if port else [], tags=tags,
                    proxmox_connection_id=conn_id, proxmox_node=node, proxmox_kind=kind, proxmox_vmid=vmid)
        db.add(s)
        db.commit()
        user = db.get(User, user_id) if user_id else None
        audit(db, user, "service.create", s.slug, {"from": "provision"}, service_id=s.id)
        slug, sid = s.slug, s.id
    with contextlib.suppress(Exception):
        probe_logo_later(sid)
    return slug


async def _guest_ip(conn_id: int, node: str, kind: str, vmid: int, wait: float = 60) -> str | None:
    from .routers.proxmox import guest_addresses

    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        with contextlib.suppress(Exception):
            res = await guest_addresses(conn_id, node, kind, vmid, None)  # type: ignore[arg-type]
            for iface in res.get("interfaces") or []:
                for ip in iface.get("ips") or []:
                    if ":" not in ip:
                        return ip
        await asyncio.sleep(4)
    return None


# --- new container ----------------------------------------------------------------------------------


@dataclass
class NewContainer:
    connection_id: int
    node: str
    hostname: str
    template: str
    storage: str
    disk_gb: int
    cores: int
    memory: int
    swap: int
    bridge: str
    ip: str  # "dhcp" or CIDR
    gateway: str | None
    vmid: int | None = None
    unprivileged: bool = True
    nesting: bool = True
    onboot: bool = True
    password: str | None = None
    ssh_keys: str | None = None
    tags: list[str] = field(default_factory=list)
    description: str | None = None
    update: bool = True
    tools: bool = True
    docker: bool = False
    timezone: str | None = None
    recipe_ids: list[int] = field(default_factory=list)
    create_service: bool = True
    service_port: int | None = None
    group_id: int | None = None


def _setup_plan(spec: NewContainer, ssh_ready: bool, user_id: int) -> engine.Plan:
    steps: list[dict] = []
    env: dict[str, str] = {}
    if spec.docker and ssh_ready:
        steps.append(lib._host("Turn on Docker features (AppArmor)", "docker-ready", apparmor=True))
    if spec.update:
        steps.append(lib._run("Update packages", lib.UPDATE))
    if spec.tools:
        steps.append(lib._run("Install common tools", lib.TOOLS))
    if spec.timezone:
        steps.append(lib._run("Set the time zone", lib.TIMEZONE))
        env["TIMEZONE"] = spec.timezone
    if spec.docker:
        steps += [lib._run("Install Docker and Compose", lib.DOCKER), lib._run("Check Docker works", lib.DOCKER_CHECK)]
    names = []
    with SessionLocal() as db:
        for rid in spec.recipe_ids:
            r = db.get(Recipe, rid)
            if not r:
                raise engine.RecipeError(f"recipe {rid} no longer exists")
            if r.applies_to == "qemu":
                raise engine.RecipeError(f"{r.name} is for VMs only")
            renv, _, _ = engine.resolve_variables(db, r, {})
            env.update(renv)
            steps += list(r.steps or [])
            names.append(r.name)
    title = "New container setup" + (f" + {', '.join(names)}" if names else "")
    return engine.Plan(None, title[:128], steps, env, [], engine.Options(start_stopped=True), user_id=user_id, trigger="new guest")


def validate_new(spec: NewContainer, user_id: int) -> None:
    """Fail early on recipes that need values the wizard can't ask for."""
    with SessionLocal() as db:
        for rid in spec.recipe_ids:
            r = db.get(Recipe, rid)
            if not r:
                raise engine.RecipeError(f"recipe {rid} not found")
            engine.resolve_variables(db, r, {})


async def _new_container(job: dict, spec: NewContainer, user_id: int) -> None:
    conn = await asyncio.to_thread(load_conn, spec.connection_id)
    client = ProxmoxClient(conn)
    try:
        vmid = spec.vmid or int(await client.request("GET", "/cluster/nextid"))
        job["vmid"] = vmid
        data: dict = {
            "vmid": vmid, "hostname": spec.hostname, "ostemplate": spec.template, "rootfs": f"{spec.storage}:{spec.disk_gb}",
            "cores": spec.cores, "memory": spec.memory, "swap": spec.swap, "unprivileged": int(spec.unprivileged),
            "onboot": int(spec.onboot), "start": 0,
            "net0": f"name=eth0,bridge={spec.bridge},firewall=1,ip={spec.ip}" + (f",gw={spec.gateway}" if spec.gateway and spec.ip != "dhcp" else ""),
        }
        features = []
        if spec.nesting or spec.docker:
            features.append("nesting=1")
        if spec.docker and spec.unprivileged:
            features.append("keyctl=1")
        if features:
            data["features"] = ",".join(features)
        if spec.password:
            data["password"] = spec.password
        if spec.ssh_keys:
            data["ssh-public-keys"] = spec.ssh_keys
        if spec.tags:
            data["tags"] = ";".join(spec.tags)
        if spec.description:
            data["description"] = spec.description
        _say(job, f"Creating container {vmid} ({spec.hostname})…")
        upid = await client.request("POST", f"/nodes/{spec.node}/lxc", data=data)
        job["upid"] = upid
        await engine._wait_task(client, spec.node, upid, timeout=900)
        _say(job, "Container created.")

        def _audit():
            with SessionLocal() as db:
                audit(db, db.get(User, user_id), "proxmox.create", f"{spec.connection_id}/{spec.node}/lxc/{vmid}",
                      {"hostname": spec.hostname, "template": spec.template, "upid": upid})

        await asyncio.to_thread(_audit)
        static_ip = spec.ip.split("/")[0] if spec.ip != "dhcp" else None
        if spec.create_service:
            job["service_slug"] = await asyncio.to_thread(_make_service, user_id, spec.hostname, spec.connection_id, spec.node, "lxc",
                                                          vmid, static_ip, spec.service_port, spec.group_id, spec.tags)
            _say(job, "Service page made.")
        ssh_ready = await asyncio.to_thread(_ssh_enabled, spec.connection_id)
        plan = await asyncio.to_thread(_setup_plan, spec, ssh_ready, user_id)
        guest = engine.Guest(spec.connection_id, spec.node, "lxc", vmid, spec.hostname)
        if plan.steps:
            if spec.docker and not ssh_ready:
                _say(job, "Command access isn't set up, so AppArmor stays as Proxmox sets it; Docker may need it later.")
            batch = engine.new_batch()

            def make():
                with SessionLocal() as db:
                    return engine.create_runs(db, plan, [guest], batch)[0].id

            run_id = await asyncio.to_thread(make)
            job["run_id"] = run_id
            _say(job, "Starting it and running the setup steps…")
            await engine.start(plan, [(run_id, guest)], batch)
            status = await asyncio.to_thread(_run_status, run_id)
            if status != "ok":
                raise engine.RecipeError(f"the setup run {status}; see its log in Run history")
            _say(job, "Setup finished.")
        else:
            _say(job, "Starting it…")
            await engine._power(client, guest, "start")
        if spec.create_service and not static_ip:
            ip = await _guest_ip(spec.connection_id, spec.node, "lxc", vmid)
            if ip:
                await asyncio.to_thread(_make_service, user_id, spec.hostname, spec.connection_id, spec.node, "lxc", vmid, ip,
                                        spec.service_port, spec.group_id, spec.tags)
                _say(job, f"Its address is {ip}.")
        job["state"] = "ok"
        _say(job, f"Container {vmid} is ready.")
    except (ProxmoxError, engine.RecipeError, OSError, ValueError) as exc:
        job["state"] = "failed"
        _say(job, str(exc) or exc.__class__.__name__)
    except Exception as exc:  # noqa: BLE001 - the job reports whatever went wrong
        job["state"] = "failed"
        _say(job, f"{exc.__class__.__name__}: {exc}")


def _ssh_enabled(conn_id: int) -> bool:
    from .models import ProxmoxConnection

    with SessionLocal() as db:
        c = db.get(ProxmoxConnection, conn_id)
        return bool(c and c.ssh_enabled)


def _run_status(run_id: int) -> str:
    from .models import RecipeRun

    with SessionLocal() as db:
        r = db.get(RecipeRun, run_id)
        return r.status if r else "failed"


def start_new_container(spec: NewContainer, user_id: int) -> dict:
    job = _job("new_container", hostname=spec.hostname, connection_id=spec.connection_id, node=spec.node)
    _spawn(_new_container(job, spec, user_id))
    return job


# --- compose stacks -------------------------------------------------------------------------------

STACK_SCRIPT = r"""set -e
dir="/opt/stacks/$STACK_NAME"
mkdir -p "$dir"
cd "$dir"
printf '%s' "$COMPOSE_B64" | base64 -d > compose.yaml
if [ -n "$ENV_B64" ]; then printf '%s' "$ENV_B64" | base64 -d > .env; chmod 600 .env; fi
echo "Wrote $dir/compose.yaml"
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker isn't installed: installing it…"
  hub_install curl ca-certificates
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null 2>&1 || { echo "docker compose isn't available here" >&2; exit 1; }
docker compose pull
docker compose up -d --remove-orphans
docker compose ps
"""


@dataclass
class Stack:
    connection_id: int
    node: str
    kind: str
    vmid: int
    guest_name: str
    name: str
    compose: str
    env: str = ""
    create_service: bool = True
    service_name: str | None = None
    service_port: int | None = None
    group_id: int | None = None


def _attach_compose_doc(slug: str, stack: Stack, user_id: int) -> None:
    with SessionLocal() as db:
        s = db.scalar(select(Service).where(Service.slug == slug))
        if not s:
            return
        title = f"Compose: {stack.name}"
        body = (f"Deployed by the hub to `/opt/stacks/{stack.name}` on {stack.guest_name or stack.vmid}.\n\n"
                f"```yaml\n{stack.compose.rstrip()}\n```\n\nUpdate it: `cd /opt/stacks/{stack.name} && docker compose pull && docker compose up -d`\n")
        doc = db.scalar(select(Doc).where(Doc.service_id == s.id, Doc.title == title))
        if doc:
            doc.content, doc.updated_by = body, user_id
        else:
            pos = (db.scalar(select(func.max(Doc.position)).where(Doc.service_id == s.id)) or 0) + 1
            db.add(Doc(service_id=s.id, title=title, content=body, position=pos, updated_by=user_id))
        db.commit()


async def _deploy(job: dict, stack: Stack, user_id: int, masked: list[str]) -> None:
    try:
        env = {"STACK_NAME": stack.name, "COMPOSE_B64": base64.b64encode(stack.compose.encode()).decode(),
               "ENV_B64": base64.b64encode(stack.env.encode()).decode() if stack.env.strip() else ""}
        plan = engine.Plan(None, f"Deploy stack {stack.name}", [lib._run("Write the files and start the stack", STACK_SCRIPT)], env,
                           [env["ENV_B64"]] + masked if env["ENV_B64"] else masked, engine.Options(start_stopped=True),
                           user_id=user_id, trigger="manual")
        guest = engine.Guest(stack.connection_id, stack.node, stack.kind, stack.vmid, stack.guest_name)
        batch = engine.new_batch()

        def make():
            with SessionLocal() as db:
                run = engine.create_runs(db, plan, [guest], batch)[0]
                audit(db, db.get(User, user_id), "stack.deploy", stack.name,
                      {"guest": f"{stack.connection_id}/{stack.node}/{stack.kind}/{stack.vmid}", "batch": batch})
                return run.id

        run_id = await asyncio.to_thread(make)
        job["run_id"] = run_id
        _say(job, "Deploying…")
        await engine.start(plan, [(run_id, guest)], batch)
        status = await asyncio.to_thread(_run_status, run_id)
        if status != "ok":
            raise engine.RecipeError(f"the deploy {status}; see its log in Run history")
        _say(job, "The stack is up.")
        if stack.create_service:
            ip = await _guest_ip(stack.connection_id, stack.node, stack.kind, stack.vmid, wait=20)
            slug = await asyncio.to_thread(_make_service, user_id, stack.service_name or stack.name, stack.connection_id, stack.node,
                                           stack.kind, stack.vmid, ip, stack.service_port, stack.group_id, [])
            job["service_slug"] = slug
            await asyncio.to_thread(_attach_compose_doc, slug, stack, user_id)
            _say(job, "Service page ready, with the compose file in its docs.")
        job["state"] = "ok"
    except (ProxmoxError, engine.RecipeError, OSError, ValueError) as exc:
        job["state"] = "failed"
        _say(job, str(exc) or exc.__class__.__name__)
    except Exception as exc:  # noqa: BLE001
        job["state"] = "failed"
        _say(job, f"{exc.__class__.__name__}: {exc}")


def start_deploy(stack: Stack, user_id: int) -> dict:
    # .env values are secrets: mask each value in the run's log.
    masked = [line.split("=", 1)[1].strip().strip("\"'") for line in stack.env.splitlines()
              if "=" in line and not line.lstrip().startswith("#")]
    job = _job("deploy_stack", stack=stack.name, connection_id=stack.connection_id, vmid=stack.vmid)
    _spawn(_deploy(job, stack, user_id, [m for m in masked if len(m) >= 3]))
    return job
