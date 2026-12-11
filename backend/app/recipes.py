"""Recipes: run a list of steps on Proxmox guests, with live output.

A step is one of
  run      a shell script inside the guest. Containers: over the hub's locked-down SSH key, the
           node's helper copies it in and runs it (app/ssh.py). VMs: the QEMU guest agent's exec,
           through the Proxmox API (output arrives when the step ends).
  host     a fixed change to a container's config on the node (``docker-ready``, ``tun-device``);
           skipped on VMs.
  restart  shut the guest down, start it, and wait until commands work again.

Each guest gets its own ``RecipeRun`` row. Runs started together share a batch id; at most
``MAX_PARALLEL`` run at once and one guest only ever runs one recipe at a time. Optional: start a
stopped guest first, take a snapshot first, and roll back to it if a step fails.

Output is masked (secret variable values become ••••), stripped of terminal colour codes,
flushed to the row about once a second for the UI to poll, and capped at ``LOG_CAP``.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import secrets as _secrets
import shlex
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from urllib.parse import quote

from sqlalchemy import select, update

from . import ssh
from .crypto import decrypt_json
from .db import SessionLocal
from .models import Automation, Recipe, RecipeRun, VaultItem
from .proxmox import ProxmoxClient, ProxmoxError, cluster_resources, load_all_conns, load_conn

log = logging.getLogger("hub.recipes")

MAX_PARALLEL = 4
LOG_CAP = 2_000_000
STEP_TIMEOUT = 3600
NAME_RE = re.compile(r"^[A-Z_][A-Z0-9_]{0,63}$")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]")
RESERVED = {"HUB_GUEST_NAME", "HUB_VMID", "HUB_GUEST_KIND", "HUB_NODE", "PATH", "HOME", "SHELL", "USER", "IFS"}

PRELUDE = """# Homelab Hub recipe step
export DEBIAN_FRONTEND=noninteractive
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
hub_os() { ( . /etc/os-release 2>/dev/null; echo "${ID:-unknown}" ); }
hub_install() {
  if command -v apt-get >/dev/null 2>&1; then
    [ -f "/tmp/.hub-apt-$HUB_BATCH" ] || { apt-get update -q && touch "/tmp/.hub-apt-$HUB_BATCH"; }
    apt-get install -y -q "$@"
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache "$@"
  elif command -v dnf >/dev/null 2>&1; then dnf -y install "$@"
  else echo "hub_install: no apt-get, apk or dnf here" >&2; return 1; fi
}
"""

_semaphore: asyncio.Semaphore | None = None
_guest_locks: dict[tuple[int, int], asyncio.Lock] = {}
_cancel: dict[int, asyncio.Event] = {}
_tasks: set[asyncio.Task] = set()


class RecipeError(Exception):
    pass


@dataclass
class Guest:
    connection_id: int
    node: str
    kind: str
    vmid: int
    name: str = ""


@dataclass
class Options:
    snapshot: bool = False
    rollback_on_failure: bool = False
    start_stopped: bool = False


@dataclass
class Plan:
    """Everything one batch needs, fixed when it starts (later edits to the recipe don't apply)."""

    recipe_id: int | None
    recipe_name: str
    steps: list[dict]
    env: dict[str, str]
    secrets: list[str]
    options: Options
    user_id: int | None = None
    automation_id: int | None = None
    trigger: str = "manual"
    vault_items: list[int] = field(default_factory=list)


# --- variables -------------------------------------------------------------------------------


def resolve_variables(db, recipe: Recipe, given: dict) -> tuple[dict[str, str], list[str], list[int]]:
    """``given`` maps a variable name to a string, or {"vault": item id} to use a vault item's
    secret. Returns (env, values to mask, vault item ids used). Raises RecipeError."""
    env: dict[str, str] = {}
    masked: list[str] = []
    vault_ids: list[int] = []
    for var in recipe.variables or []:
        name = var["name"]
        value = given.get(name, var.get("default", ""))
        if isinstance(value, dict) and value.get("vault"):
            item = db.get(VaultItem, int(value["vault"]))
            if not item:
                raise RecipeError(f"{var.get('label') or name}: that vault item no longer exists")
            payload = decrypt_json(item.encrypted_value, "vault", {}) or {}
            value = payload.get("secret") or payload.get("notes") or ""
            masked.append(value)
            vault_ids.append(item.id)
        value = "" if value is None else str(value)
        if var.get("required", True) and not value:
            raise RecipeError(f"{var.get('label') or name} is needed")
        if var.get("secret") and value:
            masked.append(value)
        env[name] = value
    return env, [m for m in masked if len(m) >= 3], vault_ids


def _script(step: dict, env: dict[str, str], guest: Guest, batch: str) -> str:
    lines = [PRELUDE]
    base = {"HUB_GUEST_NAME": guest.name or str(guest.vmid), "HUB_VMID": str(guest.vmid), "HUB_GUEST_KIND": guest.kind,
            "HUB_NODE": guest.node, "HUB_BATCH": batch}
    for k, v in {**base, **env}.items():
        lines.append(f"export {k}={shlex.quote(v)}")
    lines.append("")
    lines.append(step.get("run") or "true")
    return "\n".join(lines) + "\n"


# --- the log ---------------------------------------------------------------------------------


class RunLog:
    def __init__(self, run_id: int, secrets: list[str]):
        self.run_id = run_id
        self.secrets = sorted(set(secrets), key=len, reverse=True)
        self.pending: list[str] = []
        self.size = 0
        self.capped = False
        self.last_flush = time.monotonic()

    def write(self, chunk: str) -> None:
        if self.capped or not chunk:
            return
        chunk = ANSI_RE.sub("", chunk).replace("\r\n", "\n")
        for s in self.secrets:
            chunk = chunk.replace(s, "••••")
        if self.size + len(chunk) > LOG_CAP:
            chunk = chunk[: max(0, LOG_CAP - self.size)] + "\n[output cut here: the log is full]\n"
            self.capped = True
        self.size += len(chunk)
        self.pending.append(chunk)

    async def awrite(self, chunk: str) -> None:
        self.write(chunk)
        if time.monotonic() - self.last_flush > 1:
            await self.flush()

    async def flush(self, **fields) -> None:
        chunk, self.pending = "".join(self.pending), []
        self.last_flush = time.monotonic()
        if not chunk and not fields:
            return

        def save():
            with SessionLocal() as db:
                values = dict(fields)
                if chunk:
                    values["log"] = RecipeRun.log + chunk
                db.execute(update(RecipeRun).where(RecipeRun.id == self.run_id).values(**values))
                db.commit()

        await asyncio.to_thread(save)


# --- Proxmox helpers -------------------------------------------------------------------------


async def _client(conn_id: int) -> ProxmoxClient:
    info = await asyncio.to_thread(load_conn, conn_id)
    if not info:
        raise RecipeError("Proxmox connection not found")
    return ProxmoxClient(info)


def _path(g: Guest) -> str:
    return f"/nodes/{g.node}/{g.kind}/{g.vmid}"


async def _status(client: ProxmoxClient, g: Guest) -> str:
    st = await client.request("GET", f"{_path(g)}/status/current") or {}
    return st.get("status", "unknown")


async def _wait_task(client: ProxmoxClient, node: str, upid: str, timeout: float = 600) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = await client.request("GET", f"/nodes/{node}/tasks/{quote(upid, safe='')}/status") or {}
        if st.get("status") == "stopped":
            if st.get("exitstatus") != "OK":
                raise RecipeError(f"Proxmox task failed: {st.get('exitstatus')}")
            return
        await asyncio.sleep(1.5)
    raise RecipeError("Proxmox task took too long")


async def _wait_status(client: ProxmoxClient, g: Guest, want: str, timeout: float = 180) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await _status(client, g) == want:
            return
        await asyncio.sleep(2)
    raise RecipeError(f"the guest didn't become {want} in time")


async def _power(client: ProxmoxClient, g: Guest, action: str, data: dict | None = None) -> None:
    upid = await client.request("POST", f"{_path(g)}/status/{action}", data=data)
    if upid:
        await _wait_task(client, g.node, upid, timeout=300)


async def _wait_ready(client: ProxmoxClient, g: Guest, cancel: asyncio.Event, timeout: float = 180) -> None:
    """Until the guest can run a command: a no-op over SSH, or a guest agent ping."""
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline and not cancel.is_set():
        try:
            if g.kind == "lxc":
                status, out = await ssh.run(g.connection_id, f"exec {g.vmid}", "true\n", timeout=30)
                if status == 0:
                    return
                last = out.strip()[-200:]
            else:
                await client.request("POST", f"{_path(g)}/agent/ping")
                return
        except (ssh.SshError, ProxmoxError, OSError) as exc:
            last = str(exc)
        await asyncio.sleep(3)
    raise RecipeError(f"the guest isn't answering commands yet{': ' + last if last else ''}")


# --- steps -----------------------------------------------------------------------------------


async def _run_in_guest(client: ProxmoxClient, g: Guest, script: str, out: RunLog, cancel: asyncio.Event) -> int:
    if g.kind == "lxc":
        status, _ = await ssh.run(g.connection_id, f"exec {g.vmid}", script, on_output=out.awrite, cancel=cancel, timeout=STEP_TIMEOUT)
        return status
    # VMs: the guest agent. The script goes in on stdin, so secrets aren't in the process list.
    wrapper = "if command -v bash >/dev/null 2>&1; then exec bash -s; else exec sh -s; fi"
    try:
        res = await client.request("POST", f"{_path(g)}/agent/exec",
                                   data={"command": ["/bin/sh", "-c", wrapper], "input-data": script})
    except ProxmoxError as exc:
        raise RecipeError(f"The QEMU guest agent didn't take the command ({exc}). Is qemu-guest-agent installed and running, "
                          "and the agent turned on in the VM's options?") from exc
    pid = (res or {}).get("pid")
    out.write("(VMs report their output when the step ends.)\n")
    deadline = time.monotonic() + STEP_TIMEOUT
    while time.monotonic() < deadline:
        if cancel.is_set():
            return 130
        st = await client.request("GET", f"{_path(g)}/agent/exec-status", params={"pid": pid}) or {}
        if st.get("exited"):
            await out.awrite(st.get("out-data") or "")
            await out.awrite(st.get("err-data") or "")
            if st.get("out-truncated") or st.get("err-truncated"):
                out.write("\n[the guest agent cut the output short]\n")
            return int(st.get("exitcode", -1) if st.get("exitcode") is not None else (1 if st.get("signal") else 0))
        await asyncio.sleep(2)
    return 124


async def _step(client: ProxmoxClient, g: Guest, step: dict, plan: Plan, batch: str, out: RunLog, cancel: asyncio.Event) -> int:
    kind = step.get("type", "run")
    if kind == "run":
        return await _run_in_guest(client, g, _script(step, plan.env, g, batch), out, cancel)
    if kind == "host":
        if g.kind != "lxc":
            out.write("Skipped: this step changes a container's config, and this guest is a VM.\n")
            return 0
        action = step.get("action")
        if action not in ssh.HOST_ACTIONS:
            raise RecipeError(f"unknown host action {action!r}")
        command = f"{action} {g.vmid}" + (" apparmor" if action == "docker-ready" and (step.get("options") or {}).get("apparmor") else "")
        status, _ = await ssh.run(g.connection_id, command, on_output=out.awrite, cancel=cancel, timeout=120)
        return status
    if kind == "restart":
        out.write("Shutting down…\n")
        try:
            await _power(client, g, "shutdown", {"timeout": 60} if g.kind == "lxc" else {"timeout": 120})
        except (RecipeError, ProxmoxError) as exc:
            out.write(f"Shutdown didn't finish ({exc}); stopping instead.\n")
            await _power(client, g, "stop")
        await _wait_status(client, g, "stopped", 60)
        out.write("Starting…\n")
        await _power(client, g, "start")
        await _wait_status(client, g, "running", 120)
        out.write("Waiting for it to answer…\n")
        await _wait_ready(client, g, cancel)
        await out.awrite("Back up.\n")
        return 0
    raise RecipeError(f"unknown step type {kind!r}")


# --- one run ---------------------------------------------------------------------------------


def _snapshot_name(run_id: int) -> str:
    return f"hub-{datetime.now(UTC):%y%m%d-%H%M}-r{run_id}"


async def _run_one(run_id: int, g: Guest, plan: Plan, batch: str) -> None:
    cancel = _cancel.setdefault(run_id, asyncio.Event())
    out = RunLog(run_id, plan.secrets)
    status, message, snapshot, rolled_back = "failed", "", None, False
    lock = _guest_locks.setdefault((g.connection_id, g.vmid), asyncio.Lock())
    global _semaphore
    if _semaphore is None:
        _semaphore = asyncio.Semaphore(MAX_PARALLEL)
    try:
        async with _semaphore, lock:
            if cancel.is_set():
                status, message = "cancelled", "Cancelled before it started"
                return
            await out.flush(status="running", started_at=datetime.now(UTC))
            client = await _client(g.connection_id)
            steps = plan.steps
            needs_ssh = g.kind == "lxc" and any(s.get("type", "run") in ("run", "host", "restart") for s in steps)
            if needs_ssh:
                await asyncio.to_thread(ssh.target_for, g.connection_id)  # clear error when it isn't set up

            current = await _status(client, g)
            if current != "running":
                if not plan.options.start_stopped:
                    raise RecipeError(f"The guest is {current}. Start it, or tick \"Start it if it's stopped\".")
                out.write(f"The guest is {current}; starting it…\n")
                await _power(client, g, "start")
                await _wait_status(client, g, "running", 120)
                await _wait_ready(client, g, cancel)

            if plan.options.snapshot:
                snapshot = _snapshot_name(run_id)
                await out.awrite(f"Taking snapshot {snapshot}…\n")
                upid = await client.request("POST", f"{_path(g)}/snapshot",
                                            data={"snapname": snapshot, "description": f"Before recipe: {plan.recipe_name}"})
                await _wait_task(client, g.node, upid)
                await out.flush(snapshot=snapshot)

            for i, step in enumerate(steps, 1):
                if cancel.is_set():
                    status, message = "cancelled", f"Cancelled before step {i}"
                    break
                await out.awrite(f"\n▶ Step {i}/{len(steps)}: {step.get('name') or step.get('type')}\n")
                code = await _step(client, g, step, plan, batch, out, cancel)
                if cancel.is_set():
                    status, message = "cancelled", f"Cancelled during step {i} ({step.get('name')})"
                    break
                if code != 0:
                    message = f"Step {i} ({step.get('name')}) failed with exit code {code}"
                    break
                await out.flush(step=i)
            else:
                status, message = "ok", f"All {len(steps)} step{'s' if len(steps) != 1 else ''} done"
    except (RecipeError, ssh.SshError, ProxmoxError, OSError, KeyError, ValueError) as exc:
        message = str(exc) or exc.__class__.__name__
    except asyncio.CancelledError:
        message = "The hub stopped during the run"
        raise
    except Exception as exc:  # noqa: BLE001 - always record the outcome
        log.exception("recipe run %s", run_id)
        message = f"{exc.__class__.__name__}: {exc}"
    finally:
        if status == "failed" and snapshot and plan.options.rollback_on_failure:
            try:
                out.write(f"\nRolling back to {snapshot}…\n")
                client = await _client(g.connection_id)
                upid = await client.request("POST", f"{_path(g)}/snapshot/{snapshot}/rollback", data={"start": 1})
                await _wait_task(client, g.node, upid)
                rolled_back = True
                out.write("Rolled back.\n")
                message += ". Rolled back to the snapshot."
            except Exception as exc:  # noqa: BLE001
                out.write(f"Rollback failed: {exc}\n")
                message += f". Rollback failed: {exc}"
        out.write(f"\n{'✓' if status == 'ok' else '✗'} {message}\n")
        with contextlib.suppress(Exception):
            await out.flush(status=status, message=message[:2000], finished_at=datetime.now(UTC), rolled_back=rolled_back)
        _cancel.pop(run_id, None)
        with contextlib.suppress(Exception):
            await asyncio.to_thread(_audit_run, run_id, plan)


def _audit_run(run_id: int, plan: Plan) -> None:
    from .audit import audit
    from .models import User
    from .routers.proxmox import linked_service_id

    with SessionLocal() as db:
        r = db.get(RecipeRun, run_id)
        if not r:
            return
        user = db.get(User, plan.user_id) if plan.user_id else None
        ok = r.status == "ok"
        audit(db, user, "recipe.run" if ok else "recipe.failed", f"{r.connection_id}/{r.node}/{r.kind}/{r.vmid}",
              {"recipe": r.recipe_name, "run_id": r.id, "status": r.status, "message": r.message, "trigger": r.trigger,
               "snapshot": r.snapshot, "vault_items": plan.vault_items},
              service_id=linked_service_id(db, r.connection_id, r.vmid))


# --- starting runs ---------------------------------------------------------------------------


def new_batch() -> str:
    return _secrets.token_hex(8)


def create_runs(db, plan: Plan, guests: list[Guest], batch: str) -> list[RecipeRun]:
    rows = []
    for g in guests:
        r = RecipeRun(batch=batch, recipe_id=plan.recipe_id, recipe_name=plan.recipe_name, automation_id=plan.automation_id,
                      connection_id=g.connection_id, node=g.node, kind=g.kind, vmid=g.vmid, guest_name=g.name[:255],
                      trigger=plan.trigger, status="queued", step_count=len(plan.steps), user_id=plan.user_id)
        db.add(r)
        rows.append(r)
    db.commit()
    return rows


def start(plan: Plan, runs: list[tuple[int, Guest]], batch: str) -> asyncio.Task:
    """Start a batch in the background; returns its task (awaited by schedules)."""

    async def all_runs():
        await asyncio.gather(*(_run_one(run_id, g, plan, batch) for run_id, g in runs), return_exceptions=True)

    task = asyncio.create_task(all_runs())
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return task


def cancel(run_id: int) -> bool:
    ev = _cancel.get(run_id)
    if ev:
        ev.set()
        return True
    return False


def recover_on_start() -> int:
    """Runs that were queued or running when the hub stopped can't finish: mark them failed."""
    with SessionLocal() as db:
        res = db.execute(
            update(RecipeRun).where(RecipeRun.status.in_(("queued", "running")))
            .values(status="failed", message="The hub restarted during this run", finished_at=datetime.now(UTC),
                    log=RecipeRun.log + "\n✗ The hub restarted during this run\n")
        )
        db.commit()
        return res.rowcount or 0


def prune(keep: int = 500) -> None:
    """Keep the newest ``keep`` runs."""
    with SessionLocal() as db:
        cutoff = db.scalar(select(RecipeRun.id).order_by(RecipeRun.id.desc()).offset(keep).limit(1))
        if cutoff:
            db.execute(RecipeRun.__table__.delete().where(RecipeRun.id <= cutoff))
            db.commit()


# --- targets ---------------------------------------------------------------------------------


async def resolve_targets(targets: list[dict], tags: list[str], applies_to: str = "any") -> list[Guest]:
    """Explicit guests plus every guest carrying one of ``tags`` (Proxmox tags, any connection).
    Names come from the cluster; templates are left out. Duplicates are dropped."""
    conns = await asyncio.to_thread(load_all_conns)
    resources = await asyncio.gather(*(cluster_resources(c) for c in conns))
    by_key: dict[tuple[int, int], dict] = {}
    for res in resources:
        for r in res["guests"]:
            by_key[(res["id"], int(r.get("vmid", 0)))] = r
    wanted = {t.strip().lower() for t in tags if t.strip()}
    out: dict[tuple[int, int], Guest] = {}
    for t in targets:
        key = (int(t["connection_id"]), int(t["vmid"]))
        r = by_key.get(key, {})
        out[key] = Guest(key[0], r.get("node") or t["node"], r.get("type") or t["kind"], key[1], r.get("name") or t.get("name") or "")
    if wanted:
        for key, r in by_key.items():
            guest_tags = {x.strip().lower() for x in (r.get("tags") or "").replace(",", ";").split(";") if x.strip()}
            if guest_tags & wanted and not r.get("template") and key not in out:
                out[key] = Guest(key[0], r["node"], r["type"], key[1], r.get("name") or "")
    guests = list(out.values())
    if applies_to in ("lxc", "qemu"):
        guests = [g for g in guests if g.kind == applies_to]
    return guests


# --- schedules (automations of kind "recipe") ------------------------------------------------


async def run_scheduled(automation_id: int, trigger: str = "schedule", user_id: int | None = None,
                        guests: list[Guest] | None = None) -> tuple[bool, str]:
    """Run an automation's recipe on its targets, or on ``guests`` when given (new-guest rules)."""
    def load():
        with SessionLocal() as db:
            a = db.get(Automation, automation_id)
            if not a:
                return None
            r = db.get(Recipe, int(a.config.get("recipe_id", 0)))
            if not r:
                return a.name, None, {}, None
            given = {**(a.config.get("variables") or {}),
                     **((decrypt_json(a.secret_config_enc, "automation", {}) or {}).get("variables") or {})}
            try:
                env, masked, vault_ids = resolve_variables(db, r, given)
            except RecipeError as exc:
                return a.name, r, dict(a.config), str(exc)
            plan = Plan(r.id, r.name, list(r.steps or []), env, masked,
                        Options(bool(a.config.get("snapshot")), bool(a.config.get("rollback_on_failure")),
                                bool(a.config.get("start_stopped"))),
                        user_id=user_id, automation_id=a.id, trigger=trigger, vault_items=vault_ids)
            return a.name, r, dict(a.config), plan

    loaded = await asyncio.to_thread(load)
    if loaded is None:
        return False, "automation not found"
    _, recipe, cfg, plan = loaded
    if recipe is None:
        return await _record(automation_id, False, "its recipe was deleted", user_id)
    if isinstance(plan, str):
        return await _record(automation_id, False, plan, user_id)
    if guests is None:
        guests = await resolve_targets(cfg.get("targets") or [], cfg.get("tags") or [], recipe.applies_to)
    elif recipe.applies_to in ("lxc", "qemu"):
        guests = [g for g in guests if g.kind == recipe.applies_to]
    if not guests:
        return await _record(automation_id, False, "no guests matched", user_id)
    batch = new_batch()

    def make():
        with SessionLocal() as db:
            return [r.id for r in create_runs(db, plan, guests, batch)]

    ids = await asyncio.to_thread(make)
    await start(plan, list(zip(ids, guests, strict=True)), batch)

    def outcome():
        with SessionLocal() as db:
            return list(db.scalars(select(RecipeRun.status).where(RecipeRun.batch == batch)))

    statuses = await asyncio.to_thread(outcome)
    ok = all(s == "ok" for s in statuses)
    n_ok = sum(s == "ok" for s in statuses)
    return await _record(automation_id, ok, f"{n_ok} of {len(statuses)} guest{'s' if len(statuses) != 1 else ''} OK", user_id,
                         {"batch": batch})


async def _record(automation_id: int, ok: bool, message: str, user_id: int | None, detail: dict | None = None) -> tuple[bool, str]:
    from .automations import _record as record
    from .models import User

    def go():
        with SessionLocal() as db:
            user = db.get(User, user_id) if user_id else None
            record(automation_id, ok, message, user, detail)

    await asyncio.to_thread(go)
    return ok, message
