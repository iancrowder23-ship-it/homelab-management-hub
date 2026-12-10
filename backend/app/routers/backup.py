"""Download and restore hub backups (admin, with password + 2FA re-confirmation)."""

import base64
import binascii
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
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
from ..db import get_db
from ..deps import require_role
from ..models import User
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
    return {"restored": counts, "signed_in": still_signed_in}
