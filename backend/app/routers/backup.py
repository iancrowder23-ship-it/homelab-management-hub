"""Download and restore hub backups (admin, with password + 2FA re-confirmation), and the
schedule that writes them to a mounted folder."""

import base64
import binascii
import contextlib
import os
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..backup import (
    BackupError,
    backup_summary,
    check_restorable,
    export_backup,
    needs_recovery_key,
    parse_backup,
    restore_backup,
)
from ..backup_schedule import (
    FILE_RE,
    ScheduleError,
    check_directory,
    get_schedule,
    get_state,
    list_files,
    next_slot,
    run_backup,
    zone,
)
from ..db import get_db
from ..deps import require_role
from ..models import AppSetting, User, UserSession
from ..proxmox import forget_all_tickets
from .auth import ReauthIn, reauthenticate
from .widgets import clear_widget_cache

router = APIRouter(prefix="/backup", tags=["backup"])


class DownloadIn(ReauthIn):
    include_history: bool = False


@router.post("")
def download_backup(body: DownloadIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    reauthenticate(db, user, body, "backup")
    data = export_backup(db, body.include_history)
    audit(db, user, "backup.download", detail={"bytes": len(data), "history": body.include_history}, request=request)
    name = f"homelab-hub-{datetime.now(UTC):%Y%m%d-%H%M}.json.gz"
    return Response(data, media_type="application/gzip", headers={"Content-Disposition": f'attachment; filename="{name}"'})


def _decode(b64: str) -> dict:
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "upload is not base64") from exc
    try:
        return parse_backup(raw)
    except BackupError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc


class InspectIn(BaseModel):
    backup: str = Field(description="the backup file, base64")


@router.post("/inspect")
def inspect_backup(body: InspectIn, _: User = Depends(require_role("admin"))):
    """What a file contains and whether restoring it needs its recovery key."""
    doc = _decode(body.backup)
    return {**backup_summary(doc), "needs_recovery_key": needs_recovery_key(doc)}


class RestoreIn(ReauthIn):
    backup: str
    recovery_key: str | None = None


@router.post("/restore")
def restore(body: RestoreIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    doc = _decode(body.backup)
    try:
        check_restorable(db, doc, body.recovery_key)  # before re-auth, so a bad file doesn't use up a code
    except BackupError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    reauthenticate(db, user, body, "backup")
    me = (user.id, user.username, user.session_version)
    used_counter = user.totp_last_counter
    # Backups don't hold sign-ins, and replacing the users table drops every session row. Keep
    # the sessions of accounts that come back unchanged (same id, username and session_version),
    # so a restore doesn't sign everyone out.
    accounts = {u.id: (u.username, u.session_version) for u in db.scalars(select(User))}
    kept_sessions = [{c.name: getattr(r, c.name) for c in UserSession.__table__.columns} for r in db.scalars(select(UserSession))]
    try:
        counts = restore_backup(db, doc, body.recovery_key)
        db.commit()
    except BackupError as exc:
        db.rollback()
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    clear_widget_cache()
    forget_all_tickets()
    db.expire_all()
    # The restored data decides who exists: record the restore against the same account if it is
    # in the backup, and tell the browser whether its session is still valid.
    restored_me = db.scalar(select(User).where(User.username == me[1]))
    if restored_me and used_counter and (restored_me.totp_last_counter or 0) < used_counter:
        restored_me.totp_last_counter = used_counter  # the code just used must not become replayable
    audit(db, restored_me, "backup.restore", detail={"tables": counts, "created_at": doc.get("created_at")}, request=request)
    still_signed_in = bool(restored_me and restored_me.id == me[0] and restored_me.session_version == me[2] and restored_me.is_active)
    now_accounts = {u.id: (u.username, u.session_version, u.is_active) for u in db.scalars(select(User))}
    for row in kept_sessions:
        before, after = accounts.get(row["user_id"]), now_accounts.get(row["user_id"])
        if before and after and after[2] and before == after[:2]:
            db.add(UserSession(**row))
    db.commit()
    return {"restored": counts, "signed_in": still_signed_in}


# --- scheduled backups ----------------------------------------------------------------
# Written to a folder mounted into the container (app/backup_schedule.py). Downloading a stored
# file needs the same password + 2FA step as downloading a fresh one.


class ScheduleIn(BaseModel):
    enabled: bool = False
    frequency: Literal["daily", "weekly"] = "daily"
    hour: int = Field(default=3, ge=0, le=23)
    weekday: int = Field(default=0, ge=0, le=6)
    timezone: str = Field(default="UTC", max_length=64)
    keep: int = Field(default=7, ge=1, le=365)
    include_history: bool = False
    directory: str = Field(default="/backups", max_length=255)


def _schedule_out(db: Session) -> dict:
    s = get_schedule(db)
    folder_error = None
    try:
        check_directory(s["directory"])
    except ScheduleError as exc:
        folder_error = str(exc)
    next_run = None
    if s["enabled"]:
        with contextlib.suppress(ScheduleError):
            next_run = next_slot(s, datetime.now(UTC))
    return {"schedule": s, "state": get_state(db), "folder_error": folder_error, "next_run": next_run,
            "files": list_files(s["directory"])}


@router.get("/schedule")
def get_backup_schedule(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return _schedule_out(db)


@router.put("/schedule")
def put_backup_schedule(body: ScheduleIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    try:
        zone(body.timezone)
        if body.enabled:
            check_directory(body.directory)
    except ScheduleError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    value = body.model_dump()
    old = get_schedule(db)
    timing = ("enabled", "frequency", "hour", "weekday", "timezone")
    value["since"] = datetime.now(UTC).isoformat() if any(old[k] != value[k] for k in timing) else old.get("since")
    row = db.get(AppSetting, "backup_schedule")
    if row:
        row.value = value
    else:
        db.add(AppSetting(key="backup_schedule", value=value))
    db.commit()
    audit(db, user, "backup.schedule_update", None, {k: v for k, v in value.items() if k != "since"}, request)
    return _schedule_out(db)


@router.post("/run")
async def run_backup_now(user: User = Depends(require_role("admin"))):
    """Write a backup to the schedule's folder now (whether or not the schedule is on)."""
    state = await run_in_threadpool(run_backup, "manual", user)
    if not state.get("last_ok"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, state.get("last_error") or "backup failed")
    return state


def _stored(db: Session, name: str) -> str:
    if not FILE_RE.match(name):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    path = os.path.join(get_schedule(db)["directory"], name)
    if not os.path.isfile(path):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return path


@router.post("/files/{name}")
def download_stored(name: str, body: ReauthIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    path = _stored(db, name)
    reauthenticate(db, user, body, "backup")
    with open(path, "rb") as fh:
        data = fh.read()
    audit(db, user, "backup.file_download", name, {"bytes": len(data)}, request)
    return Response(data, media_type="application/gzip", headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.delete("/files/{name}", status_code=204)
def delete_stored(name: str, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("admin"))):
    os.remove(_stored(db, name))
    audit(db, user, "backup.file_delete", name, request=request)
