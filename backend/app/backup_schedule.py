"""Scheduled hub backups, written to a folder the owner mounts into the api container (a NAS
share, for example). There is deliberately no default Docker volume: a backup that lives on
the same disk as the database doesn't help when that disk dies.

Settings live in ``app_settings`` under "backup_schedule"::

    {"enabled": false, "frequency": "daily" | "weekly", "hour": 3, "weekday": 0 (Monday),
     "timezone": "America/Boise", "keep": 7, "include_history": false,
     "directory": "/backups", "since": "<when it was last switched on or changed>"}

and the outcome of the last run under "backup_state". The monitor runner calls
``run_scheduled_backup_if_due`` every tick; it does nothing until the most recent scheduled
time is newer than the last attempt (and newer than ``since``, so switching it on in the
afternoon doesn't back up straight away for the 3 AM slot that already passed).

Files are named ``homelab-hub-auto-YYYYMMDD-HHMMSS.json.gz``; only those are pruned to the
newest ``keep``. A failure is recorded and sent as a ``security`` notification.
"""

from __future__ import annotations

import logging
import os
import re
import threading
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .db import SessionLocal
from .models import AppSetting

log = logging.getLogger("hub.backup")

KEY, STATE_KEY = "backup_schedule", "backup_state"
FILE_RE = re.compile(r"^homelab-hub-auto-\d{8}-\d{6}\.json\.gz$")
DEFAULTS = {
    "enabled": False, "frequency": "daily", "hour": 3, "weekday": 0, "timezone": "UTC", "keep": 7,
    "include_history": False, "directory": "/backups", "since": None,
}
_lock = threading.Lock()


class ScheduleError(Exception):
    pass


def get_schedule(db) -> dict:
    row = db.get(AppSetting, KEY)
    return {**DEFAULTS, **(row.value if row else {})}


def get_state(db) -> dict:
    row = db.get(AppSetting, STATE_KEY)
    return dict(row.value) if row else {}


def _put(db, key: str, value: dict) -> None:
    row = db.get(AppSetting, key)
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=key, value=value))


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ScheduleError(f"unknown time zone {name!r}") from exc


def check_directory(path: str) -> None:
    """The folder must exist, be writable, and sit on a mount (not the container's own disk,
    which is thrown away when the container is recreated)."""
    if not path or not os.path.isabs(path):
        raise ScheduleError("the folder must be an absolute path inside the container, such as /backups")
    if not os.path.isdir(path):
        raise ScheduleError(f"{path} doesn't exist in the hub's container; mount a folder there first (see the Backup page)")
    p = os.path.realpath(path)
    mounted = False
    while p != "/":
        if os.path.ismount(p):
            mounted = True
            break
        p = os.path.dirname(p)
    if not mounted:
        raise ScheduleError(f"{path} isn't a mounted folder, so backups there would vanish with the container")
    if not os.access(path, os.W_OK | os.X_OK):
        raise ScheduleError(f"the hub can't write to {path}; give user id 10001 write access to it")


def last_slot(s: dict, now: datetime) -> datetime:
    """The most recent scheduled time at or before ``now``."""
    local = now.astimezone(zone(s["timezone"]))
    slot = local.replace(hour=int(s["hour"]), minute=0, second=0, microsecond=0)
    if s["frequency"] == "weekly":
        slot -= timedelta(days=(slot.weekday() - int(s["weekday"])) % 7)
    while slot > local:
        slot -= timedelta(days=7 if s["frequency"] == "weekly" else 1)
    return slot.astimezone(UTC)


def next_slot(s: dict, now: datetime) -> datetime:
    step = timedelta(days=7 if s["frequency"] == "weekly" else 1)
    nxt = last_slot(s, now) + step
    # Re-anchor in local time so the hour survives a daylight-saving change.
    tz = zone(s["timezone"])
    return nxt.astimezone(tz).replace(hour=int(s["hour"])).astimezone(UTC)


def list_files(directory: str) -> list[dict]:
    try:
        names = [n for n in os.listdir(directory) if FILE_RE.match(n)]
    except OSError:
        return []
    out = []
    for n in names:
        try:
            st = os.stat(os.path.join(directory, n))
        except OSError:
            continue
        out.append({"name": n, "size": st.st_size, "created_at": datetime.fromtimestamp(st.st_mtime, UTC)})
    return sorted(out, key=lambda f: f["name"], reverse=True)


def _prune(directory: str, keep: int) -> list[str]:
    removed = []
    for f in list_files(directory)[max(1, keep):]:
        try:
            os.remove(os.path.join(directory, f["name"]))
            removed.append(f["name"])
        except OSError as exc:
            log.warning("could not remove old backup %s: %s", f["name"], exc)
    return removed


def run_backup(trigger: str = "schedule", user=None) -> dict:
    """Write one backup now and prune old ones. Records the outcome; never raises."""
    from .audit import audit  # audit -> notify; imported here to keep module import light
    from .backup import export_backup

    with _lock, SessionLocal() as db:
        s = get_schedule(db)
        now = datetime.now(UTC)
        state = {**get_state(db), "last_attempt_at": now.isoformat()}
        try:
            check_directory(s["directory"])
            data = export_backup(db, s["include_history"])
            name = f"homelab-hub-auto-{now:%Y%m%d-%H%M%S}.json.gz"
            final = os.path.join(s["directory"], name)
            tmp = final + ".part"
            with open(tmp, "wb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, final)
            removed = _prune(s["directory"], int(s["keep"]))
            state.update(last_ok=True, last_error=None, last_file=name, last_success_at=now.isoformat(), last_size=len(data))
            _put(db, STATE_KEY, state)
            db.commit()
            audit(db, user, "backup.scheduled", name, {"bytes": len(data), "trigger": trigger, "pruned": removed})
            log.info("hub backup written to %s (%d bytes)", final, len(data))
        except Exception as exc:  # noqa: BLE001 - every failure is recorded and notified
            db.rollback()
            error = str(exc) if isinstance(exc, ScheduleError) else f"{exc.__class__.__name__}: {exc}"
            state.update(last_ok=False, last_error=error[:500])
            _put(db, STATE_KEY, state)
            db.commit()
            audit(db, user, "backup.scheduled_failed", s["directory"], {"error": error[:500], "trigger": trigger})
            log.warning("hub backup failed: %s", error)
        return state


def run_scheduled_backup_if_due() -> None:
    with SessionLocal() as db:
        s = get_schedule(db)
        if not s["enabled"]:
            return
        state = get_state(db)
    now = datetime.now(UTC)
    try:
        slot = last_slot(s, now)
    except ScheduleError:
        return
    since = datetime.fromisoformat(s["since"]) if s.get("since") else None
    attempted = datetime.fromisoformat(state["last_attempt_at"]) if state.get("last_attempt_at") else None
    if (since and slot < since) or (attempted and attempted >= slot):
        return
    run_backup()
