"""Automations (Phase 5): small, audited "when this, do that" rules. See models.Automation.

guest_backup     runs on a schedule (the same daily/weekly slots as scheduled hub backups,
                 see backup_schedule.last_slot) and starts a vzdump of one Proxmox guest.
                 The monitor runner calls ``run_due`` every tick.
recipe           runs a recipe (app/recipes.py) on chosen guests and/or every guest with a
                 Proxmox tag, on the same daily/weekly slots. Secret variable values are in
                 secret_config_enc {"variables": {...}}.
recipe_on_new    runs a recipe once on each guest that newly carries one of its Proxmox tags (a new
                 container, or an old one that was just tagged). The health watcher looks every
                 two minutes; config["seen"] holds the guests already handled, and the first
                 look only records the guests that are there already.
monitor_webhook  when a monitor alerts (the same down / warn / recovered events that go to
                 notification channels, so maintenance and alert thresholds apply), POSTs JSON
                 to a URL. ``on_monitor_alert`` is called from monitoring.save_result.

Every run is audited (``automation.run`` / ``automation.failed``) and its outcome kept on the
row for the Settings page.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

import httpx
from sqlalchemy import select

from .backup_schedule import ScheduleError, last_slot, next_slot
from .crypto import decrypt_json
from .db import SessionLocal
from .models import Automation, Service
from .notify import Event

log = logging.getLogger("hub.automations")

PURPOSE = "automation"
KINDS = ("guest_backup", "recipe", "monitor_webhook", "recipe_on_new")
SCHEDULED = ("guest_backup", "recipe")
MONITOR_EVENTS = ("monitor.down", "monitor.warn", "monitor.up")
SCHEDULE_DEFAULTS = {"frequency": "daily", "hour": 3, "weekday": 0, "timezone": "UTC"}
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="automation")
_running: set[int] = set()


def schedule_of(a: Automation) -> dict:
    return {**SCHEDULE_DEFAULTS, **(a.schedule or {})}


def next_run(a: Automation) -> datetime | None:
    if a.kind not in SCHEDULED or not a.enabled:
        return None
    try:
        return next_slot(schedule_of(a), datetime.now(UTC))
    except ScheduleError:
        return None


def _record(automation_id: int, ok: bool, message: str, user=None, detail: dict | None = None) -> None:
    from .audit import audit  # audit -> notify; keep this module's import light

    with SessionLocal() as db:
        a = db.get(Automation, automation_id)
        if not a:
            return
        a.last_run_at, a.last_ok, a.last_message = datetime.now(UTC), ok, message[:500]
        service_id = None
        if a.kind == "monitor_webhook":
            service_id = (detail or {}).get("service_id") or a.config.get("service_id")
        elif a.kind == "guest_backup":
            from .routers.proxmox import linked_service_id

            service_id = linked_service_id(db, int(a.config.get("connection_id", 0)), int(a.config.get("vmid", 0)))
        db.commit()
        audit(db, user, "automation.run" if ok else "automation.failed", a.name,
              {"automation_id": a.id, "kind": a.kind, "message": message[:500], **(detail or {})}, service_id=service_id)


# --- guest backups ------------------------------------------------------------------------


async def run_guest_backup(automation_id: int, trigger: str = "schedule", user=None) -> tuple[bool, str]:
    from .proxmox import ProxmoxError
    from .routers.proxmox import _client, _pve

    if automation_id in _running:
        return False, "already running"
    _running.add(automation_id)
    try:
        def load():
            with SessionLocal() as db:
                a = db.get(Automation, automation_id)
                return dict(a.config) if a else None

        cfg = await asyncio.to_thread(load)
        if cfg is None:
            return False, "automation not found"
        try:
            client = await _client(int(cfg["connection_id"]))
            data = {"vmid": int(cfg["vmid"]), "storage": cfg["storage"], "mode": cfg.get("mode") or "snapshot", "compress": "zstd",
                    "notes-template": f"{{{{guestname}}}} (hub automation, {trigger})"}
            upid = await _pve(client, "POST", f"/nodes/{cfg['node']}/vzdump", data=data)
            ok, message = True, f"backup started ({upid})"
        except (ProxmoxError, OSError, KeyError, ValueError) as exc:
            ok, message = False, str(getattr(exc, "detail", None) or exc) or exc.__class__.__name__
        except Exception as exc:  # noqa: BLE001 - HTTPException from _client/_pve and the like
            ok, message = False, str(getattr(exc, "detail", None) or exc) or exc.__class__.__name__
        await asyncio.to_thread(_record, automation_id, ok, message, user, {"trigger": trigger})
        return ok, message
    finally:
        _running.discard(automation_id)


def _due_ids() -> list[tuple[int, str]]:
    now = datetime.now(UTC)
    out = []
    with SessionLocal() as db:
        for a in db.scalars(select(Automation).where(Automation.enabled, Automation.kind.in_(SCHEDULED))):
            try:
                slot = last_slot(schedule_of(a), now)
            except ScheduleError:
                continue
            if (a.since and slot < a.since) or (a.last_run_at and a.last_run_at >= slot):
                continue
            out.append((a.id, a.kind))
    return out


async def run_due() -> None:
    due = await asyncio.to_thread(_due_ids)
    await asyncio.gather(*(run_guest_backup(i) if kind == "guest_backup" else run_recipe(i) for i, kind in due))


async def run_recipe(automation_id: int, trigger: str = "schedule", user_id: int | None = None) -> tuple[bool, str]:
    """Runs the recipe on every target and waits for all of them (each guest's run is in the
    recipe run history; the automation records the summary)."""
    from .recipes import run_scheduled

    if automation_id in _running:
        return False, "already running"
    _running.add(automation_id)
    try:
        return await run_scheduled(automation_id, trigger, user_id)
    finally:
        _running.discard(automation_id)


# --- monitor webhooks ---------------------------------------------------------------------


def _payload(a: Automation, event: Event, service: Service | None) -> dict:
    return {
        "automation": a.name,
        "event": event.kind,
        "title": event.title,
        "message": event.message,
        "severity": event.severity,
        "monitor": event.data,
        "service": {"id": service.id, "name": service.name, "slug": service.slug} if service else None,
        "time": datetime.now(UTC).isoformat(),
    }


def post_webhook(a: Automation, event: Event, service: Service | None) -> tuple[bool, str]:
    headers = decrypt_json(a.secret_config_enc, PURPOSE, {}) or {}
    try:
        r = httpx.post(a.config["url"], json=_payload(a, event, service), headers={str(k): str(v) for k, v in headers.items()},
                       timeout=10, follow_redirects=False)
        if r.status_code >= 400:
            return False, f"HTTP {r.status_code}: {r.text[:200]}"
        return True, f"HTTP {r.status_code}"
    except (httpx.HTTPError, KeyError, ValueError) as exc:
        return False, str(exc) or exc.__class__.__name__


def _matches(a: Automation, event: Event, monitor_id: int, service_id: int | None) -> bool:
    cfg = a.config or {}
    if event.kind not in (cfg.get("events") or MONITOR_EVENTS):
        return False
    if cfg.get("monitor_id") and int(cfg["monitor_id"]) != monitor_id:
        return False
    return not (cfg.get("service_id") and int(cfg["service_id"]) != service_id)


def _fire(monitor_id: int, service_id: int | None, event: Event) -> None:
    with SessionLocal() as db:
        rules = [a for a in db.scalars(select(Automation).where(Automation.enabled, Automation.kind == "monitor_webhook"))
                 if _matches(a, event, monitor_id, service_id)]
        service = db.get(Service, service_id) if service_id else None
        for a in rules:
            ok, message = post_webhook(a, event, service)
            _record(a.id, ok, message, detail={"event": event.kind, "monitor_id": monitor_id, "service_id": service_id})


def on_monitor_alert(monitor_id: int, service_id: int | None, event: Event) -> None:
    """Called with every monitor alert event; the webhooks run in the background."""
    with contextlib.suppress(RuntimeError):  # pool shut down during exit
        _pool.submit(_fire, monitor_id, service_id, event)


def test_webhook(automation_id: int, user=None) -> tuple[bool, str]:
    """"Run now" for a webhook: sends a sample monitor.down event and records the outcome."""
    with SessionLocal() as db:
        a = db.get(Automation, automation_id)
        if not a:
            return False, "automation not found"
        service = db.get(Service, a.config["service_id"]) if a.config.get("service_id") else None
        event = Event("monitor.down", "Test from Homelab Hub", "This is a test of the automation's webhook.", "bad",
                      "/settings/automations", {"monitor_id": None, "name": "test", "status": "down", "test": True})
        ok, message = post_webhook(a, event, service)
    _record(automation_id, ok, message, user, {"event": "test"})
    return ok, message


# --- recipes on new guests ----------------------------------------------------------------


async def run_new_guest_automations() -> None:
    from .recipes import resolve_targets, run_scheduled

    def load():
        with SessionLocal() as db:
            return [(a.id, dict(a.config)) for a in db.scalars(select(Automation).where(Automation.enabled,
                                                                                         Automation.kind == "recipe_on_new"))]

    rules = await asyncio.to_thread(load)
    for automation_id, cfg in rules:
        if automation_id in _running:
            continue
        guests = await resolve_targets([], cfg.get("tags") or [])
        keys = {f"{g.connection_id}:{g.vmid}": g for g in guests}
        seen = set(cfg.get("seen") or [])
        new = [g for k, g in keys.items() if k not in seen]

        def save(seen_now: set[str], automation_id: int = automation_id) -> None:
            with SessionLocal() as db:
                a = db.get(Automation, automation_id)
                if a:
                    a.config = {**(a.config or {}), "seen": sorted(seen_now), "seeded": True}
                    db.commit()

        if not cfg.get("seeded"):
            await asyncio.to_thread(save, set(keys))
            continue
        # Guests that no longer match are forgotten, so tagging one again later runs it again.
        await asyncio.to_thread(save, (seen | {f"{g.connection_id}:{g.vmid}" for g in new}) & set(keys))
        if new:
            _running.add(automation_id)
            try:
                await run_scheduled(automation_id, "new guest", None, new)
            finally:
                _running.discard(automation_id)
