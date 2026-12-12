"""User administration (admin only) and per-user preferences."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import sessions
from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..look import LookIn
from ..models import ROLES, User
from ..security import hash_password
from .auth import user_out
from .backgrounds import BackgroundPref, check_source

router = APIRouter(tags=["users"])


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    display_name: str | None = None
    password: str = Field(min_length=10, max_length=256)
    role: str = "viewer"
    totp_required: bool = True


class UserUpdate(BaseModel):
    display_name: str | None = None
    role: str | None = None
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=10, max_length=256)
    reset_totp: bool = False
    # False lets this viewer or editor sign in with just their password. Admins always need 2FA.
    totp_required: bool | None = None


def _check_role(role: str | None) -> None:
    if role is not None and role not in ROLES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"role must be one of {ROLES}")


def _check_totp_exemption(role: str, totp_required: bool) -> None:
    """Admins hold the recovery key, backups and user management, so they always need 2FA."""
    if not totp_required and role == "admin":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "admins always need 2FA; make them a viewer or editor first")


def _audit_totp_requirement(db: Session, admin: User, user: User, request: Request) -> None:
    action = "user.totp_required" if user.totp_required else "user.totp_exempted"
    audit(db, admin, action, user.username, {"totp_required": user.totp_required}, request)


@router.get("/users")
def list_users(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return [user_out(u) for u in db.scalars(select(User).order_by(User.username))]


@router.get("/users/directory")
def user_directory(db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    """Names only, for pickers such as a service's owner. No roles or sign-in details."""
    users = db.scalars(select(User).where(User.is_active).order_by(User.username))
    return [{"id": u.id, "username": u.username, "display_name": u.display_name} for u in users]


@router.post("/users", status_code=201)
def create_user(body: UserCreate, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    _check_role(body.role)
    _check_totp_exemption(body.role, body.totp_required)
    if db.scalar(select(User).where(func.lower(User.username) == body.username.lower())):
        raise HTTPException(status.HTTP_409_CONFLICT, "username taken")
    user = User(
        username=body.username,
        display_name=body.display_name,
        password_hash=hash_password(body.password),
        role=body.role,
        totp_required=body.totp_required,
    )
    db.add(user)
    db.commit()
    audit(db, admin, "user.create", user.username, {"role": user.role}, request)
    if not user.totp_required:
        _audit_totp_requirement(db, admin, user, request)
    return user_out(user)


@router.patch("/users/{user_id}")
def update_user(
    user_id: int, body: UserUpdate, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))
):
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    _check_role(body.role)
    demoting_self = user.id == admin.id and (body.role not in (None, "admin") or body.is_active is False)
    if demoting_self:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "you cannot demote or disable yourself")
    _check_totp_exemption(body.role or user.role, user.totp_required if body.totp_required is None else body.totp_required)
    totp_changed = body.totp_required is not None and body.totp_required != user.totp_required
    if body.display_name is not None:
        user.display_name = body.display_name
    if body.role is not None:
        user.role = body.role
    if body.is_active is not None:
        user.is_active = body.is_active
        user.session_version += 1
    if body.password:
        user.password_hash = hash_password(body.password)
        user.session_version += 1
    if body.reset_totp:
        user.totp_enabled = False
        user.totp_secret_enc = None
        user.totp_last_counter = None
        user.session_version += 1
    requiring_again = totp_changed and body.totp_required
    if totp_changed:
        user.totp_required = body.totp_required
    if requiring_again:
        # Sessions they started without a code end; next sign-in asks for one (or enrolment).
        user.session_version += 1
    if body.is_active is not None or body.password or body.reset_totp or requiring_again:
        sessions.end_all(db, user.id)
    db.commit()
    # The 2FA requirement gets its own audit entry (and security alert) so it stands out.
    if totp_changed:
        _audit_totp_requirement(db, admin, user, request)
    if body.model_dump(exclude_unset=True, exclude={"totp_required"}):
        changed = body.model_dump(exclude_none=True, exclude={"password", "totp_required"}) | {"password_reset": bool(body.password)}
        audit(db, admin, "user.update", user.username, changed, request)
    return user_out(user)


@router.delete("/users/{user_id}", status_code=204)
def delete_user(user_id: int, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    if user.id == admin.id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "you cannot delete yourself")
    name = user.username
    db.delete(user)
    db.commit()
    audit(db, admin, "user.delete", name, request=request)


class PreferencesIn(BaseModel):
    """Per-user UI state. Every key is optional; the ones sent are merged into what's stored."""

    model_config = ConfigDict(extra="forbid")

    # Services starred for the sidebar, in the order they were pinned.
    pinned: list[int] | None = Field(default=None, max_length=500)
    # Group id (as a string, since JSON keys are strings) -> collapsed. Overrides the group's
    # shared `collapsed` default for this user.
    collapsed_groups: dict[str, bool] | None = None
    services_view: Literal["grid", "list"] | None = None
    services_sort: Literal["manual", "name", "status"] | None = None
    hide_header_widgets: bool | None = None
    # Per-user layout (Phase 5), on top of the shared one: services hidden for this user only,
    # and their own group order (group ids; groups not listed follow in the shared order).
    hidden_services: list[int] | None = Field(default=None, max_length=1000)
    group_order: list[int] | None = Field(default=None, max_length=500)
    # Phase 6: glass or solid panels; "auto" follows the system's reduce-transparency setting.
    surfaces: Literal["auto", "glass", "solid"] | None = None
    # Their own background on top of the hub's (source None = use the hub's), and whether the
    # hub's right-click menu replaces the browser's.
    background: BackgroundPref | None = None
    context_menu: bool | None = None
    # Their own look on top of the hub's (each key None = the hub's default).
    look: LookIn | None = None


@router.put("/me/preferences")
def update_preferences(prefs: PreferencesIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    changes = prefs.model_dump(exclude_unset=True)
    if "pinned" in changes:
        changes["pinned"] = list(dict.fromkeys(changes["pinned"] or []))  # drop duplicates, keep order
    for key in ("hidden_services", "group_order"):
        if key in changes:
            changes[key] = list(dict.fromkeys(changes[key] or []))
    if changes.get("background") is not None:
        check_source(changes["background"].get("source"))
        check_source(changes["background"].get("source_dark"))
    if "collapsed_groups" in changes:
        changes["collapsed_groups"] = {k: v for k, v in (changes["collapsed_groups"] or {}).items() if k.isdigit()}
    user.preferences = {**(user.preferences or {}), **changes}
    db.commit()
    return user.preferences
