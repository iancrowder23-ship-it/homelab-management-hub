from fastapi import Request
from sqlalchemy.orm import Session

from .models import AuditLog, User


def audit(
    db: Session,
    user: User | None,
    action: str,
    target: str | None = None,
    detail: dict | None = None,
    request: Request | None = None,
    commit: bool = True,
) -> None:
    db.add(
        AuditLog(
            user_id=user.id if user else None,
            action=action,
            target=target,
            detail=detail or {},
            ip=request.client.host if request and request.client else None,
        )
    )
    if commit:
        db.commit()
