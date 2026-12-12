"""Sign-in flow: password -> TOTP (or TOTP enrolment on first sign-in) -> full session.

Every account must have 2FA, unless an admin turned the requirement off for that viewer or
editor (users.totp_required). A user who needs it but hasn't set it up gets an "enroll"
session that can only reach the enrolment endpoints below.
"""

import random
import time
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .. import sessions
from ..audit import audit
from ..config import settings
from ..crypto import decrypt_str, encrypt_str, recovery_key
from ..db import SessionLocal, get_db
from ..deps import client_ip, get_current_user, get_session
from ..keys import rotate_vault_key
from ..models import AuditLog, LoginAttempt, Passkey, ServiceGroup, User, Widget
from ..notify import Event, dispatch
from ..security import (
    DUMMY_HASH,
    SESSION_COOKIE,
    create_session_token,
    hash_password,
    new_totp_secret,
    totp_uri,
    verify_password,
    verify_totp,
)

router = APIRouter(prefix="/auth", tags=["auth"])

TOTP_PURPOSE = "user-totp"

# --- throttle -------------------------------------------------------------------------
# Attempts are rows in login_attempts, so restarting the API doesn't reset a lockout.
_WINDOW, _MAX = 300, 10
_LOCKOUT_NOTIFIED: dict[str, float] = {}  # only rate-limits the alert, so memory is fine


def _throttle(*keys: str) -> None:
    keys = tuple(k[:160] for k in keys)
    with SessionLocal() as db:
        since = datetime.now(UTC) - timedelta(seconds=_WINDOW)
        for key in keys:
            n = db.scalar(select(func.count(LoginAttempt.id)).where(LoginAttempt.key == key, LoginAttempt.at > since)) or 0
            if n >= _MAX:
                now = time.monotonic()
                if now - _LOCKOUT_NOTIFIED.get(key, -_WINDOW) >= _WINDOW:  # at most one alert per window and key
                    _LOCKOUT_NOTIFIED[key] = now
                    dispatch(Event("security", "Sign-in attempts throttled", f"{_MAX} attempts in 5 minutes for {key}", "bad",
                                   "/settings/audit", {"action": "auth.lockout", "key": key}))
                raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "too many attempts, wait a few minutes")
        db.add_all(LoginAttempt(key=key) for key in keys)
        if random.random() < 0.05:
            db.execute(delete(LoginAttempt).where(LoginAttempt.at < since))
        db.commit()


def _set_session(request: Request, response: Response, user: User, stage: str, db: Session | None = None) -> None:
    """Set the cookie for a sign-in stage. A full session also gets its row in ``sessions``."""
    sid = None
    if stage == "full":
        if db is None:
            with SessionLocal() as own:
                sid = sessions.start(own, user.id, request)
        else:
            sid = sessions.start(db, user.id, request)
    token, max_age = create_session_token(user.id, user.session_version, stage, sid)
    # uvicorn runs with --proxy-headers, so the scheme reflects X-Forwarded-Proto from nginx.
    secure = settings.cookie_secure or request.url.scheme == "https"
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=max_age,
        httponly=True,
        secure=secure,
        samesite="lax",
        path="/",
    )


def user_out(user: User) -> dict:
    return {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "role": user.role,
        "totp_enabled": user.totp_enabled,
        "totp_required": user.totp_required,
        "is_active": user.is_active,
        "preferences": user.preferences or {},
        "created_at": user.created_at,
        "last_login_at": user.last_login_at,
    }


class LoginIn(BaseModel):
    username: str
    password: str


class CodeIn(BaseModel):
    code: str = Field(min_length=6, max_length=10)


class SetupIn(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    password: str = Field(min_length=10, max_length=256)
    display_name: str | None = None
    setup_token: str | None = None


class PasswordChangeIn(BaseModel):
    current_password: str
    new_password: str = Field(min_length=10, max_length=256)


@router.get("/status")
def auth_status(db: Session = Depends(get_db), session=Depends(get_session)):
    has_users = db.scalar(select(func.count(User.id))) > 0
    return {
        "setup_required": not has_users,
        "setup_token_required": bool(settings.setup_token),
        "stage": session[1] if session else None,
        "user": user_out(session[0]) if session else None,
    }


@router.post("/setup")
def first_run_setup(body: SetupIn, request: Request, response: Response, db: Session = Depends(get_db)):
    """Create the first admin. Only works while no users exist."""
    if db.scalar(select(func.count(User.id))) > 0:
        raise HTTPException(status.HTTP_409_CONFLICT, "setup already completed")
    if settings.setup_token and body.setup_token != settings.setup_token:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "invalid setup token")
    user = User(
        username=body.username,
        display_name=body.display_name,
        password_hash=hash_password(body.password),
        role="admin",
    )
    db.add(user)
    if not db.scalar(select(func.count(ServiceGroup.id))):
        db.add(ServiceGroup(name="Infrastructure", position=0))
        db.add(ServiceGroup(name="Media", position=1))
        db.add(Widget(type="clock", area="header", position=0))
    db.commit()
    audit(db, user, "auth.setup", request=request)
    _set_session(request, response, user, "enroll")
    return {"next": "enroll"}


@router.post("/login")
def login(body: LoginIn, request: Request, response: Response, db: Session = Depends(get_db)):
    _throttle(f"ip:{client_ip(request)}", f"user:{body.username.lower()}")
    user = db.scalar(select(User).where(func.lower(User.username) == body.username.lower()))
    if not user:
        verify_password(DUMMY_HASH, body.password)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid username or password")
    if not verify_password(user.password_hash, body.password) or not user.is_active:
        audit(db, user, "auth.login_failed", request=request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid username or password")
    if not user.totp_required and user.role != "admin":
        # An admin exempted this account from 2FA: the password is the whole sign-in.
        # (The role check is belt and braces; users.py never lets an admin be exempt.)
        user.last_login_at = datetime.now(UTC)
        db.commit()
        audit(db, user, "auth.login", detail={"second_step": "exempt"}, request=request)
        _set_session(request, response, user, "full", db)
        return {"next": "done", "passkey": False}
    stage = "mfa" if user.totp_enabled else "enroll"
    _set_session(request, response, user, stage)
    # A passkey can stand in for the code once 2FA is set up (routers/passkeys.py).
    passkey = stage == "mfa" and db.scalar(select(Passkey.id).where(Passkey.user_id == user.id).limit(1)) is not None
    return {"next": "totp" if stage == "mfa" else "enroll", "passkey": passkey}


@router.post("/login/totp")
def login_totp(body: CodeIn, request: Request, response: Response, db: Session = Depends(get_db), session=Depends(get_session)):
    if not session or session[1] != "mfa":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "sign in with your password first")
    user = session[0]
    _throttle(f"totp:{user.id}")
    secret = decrypt_str(user.totp_secret_enc, TOTP_PURPOSE)
    counter = verify_totp(secret, body.code, user.totp_last_counter)
    if counter is None:
        audit(db, user, "auth.totp_failed", request=request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid code")
    user.totp_last_counter = counter
    user.last_login_at = datetime.now(UTC)
    db.commit()
    audit(db, user, "auth.login", request=request)
    _set_session(request, response, user, "full", db)
    return {"user": user_out(user)}


@router.post("/totp/setup")
def totp_setup(db: Session = Depends(get_db), session=Depends(get_session)):
    """Start enrolment: returns a fresh secret + otpauth URI for the QR code."""
    if not session or session[1] not in ("enroll",):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "enrolment session required")
    user = session[0]
    if user.totp_enabled:
        raise HTTPException(status.HTTP_409_CONFLICT, "2FA already enabled")
    secret = new_totp_secret()
    user.totp_secret_enc = encrypt_str(secret, TOTP_PURPOSE)
    db.commit()
    return {"secret": secret, "otpauth_uri": totp_uri(secret, user.username)}


@router.post("/totp/enable")
def totp_enable(body: CodeIn, request: Request, response: Response, db: Session = Depends(get_db), session=Depends(get_session)):
    if not session or session[1] != "enroll":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "enrolment session required")
    user = session[0]
    if not user.totp_secret_enc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "call /auth/totp/setup first")
    _throttle(f"totp:{user.id}")
    counter = verify_totp(decrypt_str(user.totp_secret_enc, TOTP_PURPOSE), body.code, None)
    if counter is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "code did not match, check your authenticator's clock")
    user.totp_enabled = True
    user.totp_last_counter = counter
    user.last_login_at = datetime.now(UTC)
    db.commit()
    audit(db, user, "auth.totp_enabled", request=request)
    _set_session(request, response, user, "full", db)
    return {"user": user_out(user)}


@router.post("/logout")
def logout(request: Request, response: Response, db: Session = Depends(get_db), session=Depends(get_session)):
    if session:
        sessions.end(db, getattr(request.state, "sid", None))
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@router.get("/me")
def me(user: User = Depends(get_current_user)):
    return user_out(user)


@router.post("/password")
def change_password(
    body: PasswordChangeIn,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if not verify_password(user.password_hash, body.current_password):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "current password is wrong")
    user.password_hash = hash_password(body.new_password)
    user.session_version += 1  # sign out other sessions
    sessions.end_all(db, user.id)
    db.commit()
    audit(db, user, "auth.password_changed", request=request)
    _set_session(request, response, user, "full", db)
    return {"ok": True}


@router.post("/sessions/revoke")
def sign_out_everywhere(request: Request, response: Response, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Sign out every other browser and device. Bumping session_version invalidates every cookie
    issued so far; this browser gets a new one and stays signed in."""
    user.session_version += 1
    sessions.end_all(db, user.id)
    db.commit()
    audit(db, user, "auth.sessions_revoked", request=request)
    _set_session(request, response, user, "full", db)
    return {"ok": True}


@router.get("/sessions")
def list_sessions(request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Your signed-in browsers and devices, most recently used first."""
    current = getattr(request.state, "sid", None)
    return [
        {"id": s.id, "device": sessions.describe(s.user_agent), "user_agent": s.user_agent, "ip": s.ip,
         "created_at": s.created_at, "last_seen_at": s.last_seen_at, "current": s.id == current}
        for s in sessions.list_for(db, user.id)
    ]


@router.delete("/sessions/{sid}")
def sign_out_session(sid: str, request: Request, response: Response, db: Session = Depends(get_db),
                     user: User = Depends(get_current_user)):
    """Sign out one device. Signing out this one also clears its cookie."""
    from ..models import UserSession

    row = db.get(UserSession, sid)
    if not row or row.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "session not found")
    device = sessions.describe(row.user_agent)
    sessions.end(db, sid)
    audit(db, user, "auth.session_revoked", device, {"ip": row.ip}, request)
    if sid == getattr(request.state, "sid", None):
        response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


@router.get("/sign-ins")
def recent_sign_ins(limit: int = 10, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Your own recent sign-ins (time and IP), newest first, from the audit log."""
    rows = db.scalars(
        select(AuditLog).where(AuditLog.user_id == user.id, AuditLog.action.in_(("auth.login", "auth.totp_enabled")))
        .order_by(AuditLog.id.desc()).limit(max(1, min(limit, 50)))
    )
    return [{"at": a.created_at, "ip": a.ip} for a in rows]


class ResetTotpIn(BaseModel):
    password: str
    code: str


@router.post("/totp/reset")
def reset_own_totp(
    body: ResetTotpIn, request: Request, response: Response, db: Session = Depends(get_db), user: User = Depends(get_current_user)
):
    """Re-enrol 2FA (new phone). Requires password and a current code."""
    if not verify_password(user.password_hash, body.password):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "wrong password")
    if verify_totp(decrypt_str(user.totp_secret_enc, TOTP_PURPOSE), body.code, user.totp_last_counter) is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid code")
    user.totp_enabled = False
    user.totp_secret_enc = None
    user.totp_last_counter = None
    user.session_version += 1
    sessions.end_all(db, user.id)
    db.commit()
    audit(db, user, "auth.totp_reset", request=request)
    _set_session(request, response, user, "enroll")
    return {"next": "enroll"}


# --- recovery key -------------------------------------------------------------------
# The recovery key is the vault key: everything encrypted at rest depends on it. It is
# shown once during first-run setup and afterwards only to an admin who re-authenticates.


@router.get("/setup/recovery-key")
def setup_recovery_key(db: Session = Depends(get_db)):
    """Only while no account exists (nothing is encrypted yet)."""
    if db.scalar(select(func.count(User.id))) > 0:
        raise HTTPException(status.HTTP_409_CONFLICT, "setup already completed")
    return {"recovery_key": recovery_key()}


class ReauthIn(BaseModel):
    password: str
    code: str


def reauthenticate(db: Session, user: User, body: ReauthIn, scope: str) -> None:
    """Admin-only step-up check for sensitive actions: password plus a fresh TOTP code."""
    if user.role != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "admin role required")
    _throttle(f"{scope}:{user.id}")
    if not verify_password(user.password_hash, body.password):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "wrong password")
    counter = verify_totp(decrypt_str(user.totp_secret_enc, TOTP_PURPOSE), body.code, user.totp_last_counter)
    if counter is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid code")
    user.totp_last_counter = counter
    db.commit()


@router.post("/recovery-key")
def show_recovery_key(body: ReauthIn, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    reauthenticate(db, user, body, "recovery")
    audit(db, user, "auth.recovery_key_shown", request=request)
    return {"recovery_key": recovery_key()}


@router.post("/recovery-key/rotate")
def rotate_recovery_key(body: ReauthIn, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Replace the vault key and re-encrypt every secret. The old recovery key stops working
    for this database (older backups still need it)."""
    reauthenticate(db, user, body, "recovery")
    try:
        new_key = rotate_vault_key()
    except RuntimeError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    audit(db, user, "auth.recovery_key_rotated", request=request)
    return {"recovery_key": new_key}
