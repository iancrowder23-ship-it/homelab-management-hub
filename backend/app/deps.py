"""FastAPI dependencies: current user, role checks."""

from collections.abc import Callable

from fastapi import Depends, HTTPException, Request, WebSocket, status
from sqlalchemy.orm import Session

from .db import SessionLocal, get_db
from .models import User
from .security import SESSION_COOKIE, decode_session_token

ROLE_RANK = {"viewer": 0, "editor": 1, "admin": 2}


def _user_from_cookie(token: str | None, db: Session) -> tuple[User, str] | None:
    if not token:
        return None
    claims = decode_session_token(token)
    if not claims:
        return None
    user = db.get(User, int(claims["sub"]))
    if not user or not user.is_active or user.session_version != claims.get("sv"):
        return None
    return user, claims.get("stage", "")


def get_session(request: Request, db: Session = Depends(get_db)) -> tuple[User, str] | None:
    return _user_from_cookie(request.cookies.get(SESSION_COOKIE), db)


def get_current_user(session: tuple[User, str] | None = Depends(get_session)) -> User:
    if not session or session[1] != "full":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "not signed in")
    return session[0]


def require_role(role: str) -> Callable[..., User]:
    needed = ROLE_RANK[role]

    def dep(user: User = Depends(get_current_user)) -> User:
        if ROLE_RANK.get(user.role, -1) < needed:
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"{role} role required")
        return user

    return dep


def websocket_user(ws: WebSocket) -> User | None:
    """Resolve a fully signed-in user from a WebSocket handshake (runs in a thread)."""
    with SessionLocal() as db:
        res = _user_from_cookie(ws.cookies.get(SESSION_COOKIE), db)
        if not res or res[1] != "full":
            return None
        db.expunge(res[0])
        return res[0]


def client_ip(request: Request) -> str | None:
    return request.client.host if request.client else None
