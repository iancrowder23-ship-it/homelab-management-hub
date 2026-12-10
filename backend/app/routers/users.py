"""User administration (admin only) and per-user preferences."""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import get_current_user, require_role
from ..models import ROLES, User
from ..security import hash_password
from .auth import user_out

router = APIRouter(tags=["users"])


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")
    display_name: str | None = None
    password: str = Field(min_length=10, max_length=256)
    role: str = "viewer"


class UserUpdate(BaseModel):
    display_name: str | None = None
    role: str | None = None
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=10, max_length=256)
    reset_totp: bool = False


def _check_role(role: str | None) -> None:
    if role is not None and role not in ROLES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"role must be one of {ROLES}")


@router.get("/users")
def list_users(db: Session = Depends(get_db), _: User = Depends(require_role("admin"))):
    return [user_out(u) for u in db.scalars(select(User).order_by(User.username))]


@router.post("/users", status_code=201)
def create_user(body: UserCreate, request: Request, db: Session = Depends(get_db), admin: User = Depends(require_role("admin"))):
    _check_role(body.role)
    if db.scalar(select(User).where(func.lower(User.username) == body.username.lower())):
        raise HTTPException(status.HTTP_409_CONFLICT, "username taken")
    user = User(
        username=body.username,
        display_name=body.display_name,
        password_hash=hash_password(body.password),
        role=body.role,
    )
    db.add(user)
    db.commit()
    audit(db, admin, "user.create", user.username, {"role": user.role}, request)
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
    db.commit()
    changed = body.model_dump(exclude_none=True, exclude={"password"}) | {"password_reset": bool(body.password)}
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


@router.put("/me/preferences")
def update_preferences(prefs: dict, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    user.preferences = {**(user.preferences or {}), **prefs}
    db.commit()
    return user.preferences
