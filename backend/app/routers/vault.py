"""Encrypted vault: passwords, TOTP seeds and secure notes, per service.

Viewers cannot see the vault at all. Listing returns metadata (and usernames);
the secret itself is only returned by /reveal, which is audited. TOTP items return
the current code, never the seed, unless revealed.
"""

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import require_role
from ..models import Service, User, VaultItem
from ..security import current_totp, parse_totp_input

router = APIRouter(tags=["vault"])

PURPOSE = "vault"
TYPES = ("password", "totp", "note")


class VaultIn(BaseModel):
    type: str = Field(pattern=r"^(password|totp|note)$")
    name: str = Field(min_length=1, max_length=255)
    username: str | None = None
    url: str | None = None
    notes: str | None = None
    # password: the password; totp: base32 secret or otpauth:// URI; note: the note body.
    # On update, omit (null) to keep the existing secret.
    secret: str | None = None


def _payload(item: VaultItem) -> dict:
    return decrypt_json(item.encrypted_value, PURPOSE, {})


def item_out(item: VaultItem) -> dict:
    p = _payload(item)
    out = {
        "id": item.id,
        "service_id": item.service_id,
        "type": item.type,
        "name": item.name,
        "username": p.get("username"),
        "url": p.get("url"),
        "notes": p.get("notes") if item.type != "note" else None,
        "pinned": item.pinned,
        "updated_at": item.updated_at,
    }
    if item.type == "totp" and p.get("totp"):
        out["issuer"] = p["totp"].get("issuer")
    return out


def _build_payload(body: VaultIn, existing: dict | None) -> dict:
    payload = {"username": body.username, "url": body.url, "notes": body.notes}
    if body.secret is None:
        if not existing:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "secret is required")
        payload["secret"] = existing.get("secret")
        payload["totp"] = existing.get("totp")
        return payload
    if body.type == "totp":
        try:
            payload["totp"] = parse_totp_input(body.secret)
        except Exception as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"invalid TOTP secret: {exc}") from exc
        payload["secret"] = payload["totp"]["secret"]
    else:
        payload["secret"] = body.secret
    return payload


def _get(db: Session, item_id: int) -> VaultItem:
    item = db.get(VaultItem, item_id)
    if not item:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return item


@router.get("/services/{service_id}/vault")
def list_items(service_id: int, pinned: bool = False, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    q = select(VaultItem).where(VaultItem.service_id == service_id).order_by(VaultItem.name)
    if pinned:
        q = q.where(VaultItem.pinned)
    items = db.scalars(q)
    return [item_out(i) for i in items]


@router.post("/services/{service_id}/vault", status_code=201)
def create_item(
    service_id: int, body: VaultIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    if not db.get(Service, service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    item = VaultItem(
        service_id=service_id,
        type=body.type,
        name=body.name,
        encrypted_value=encrypt_json(_build_payload(body, None), PURPOSE),
        created_by=user.id,
    )
    db.add(item)
    db.commit()
    audit(db, user, "vault.create", f"{service_id}/{item.name}", request=request, service_id=service_id)
    return item_out(item)


@router.put("/vault/{item_id}")
def update_item(item_id: int, body: VaultIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    item = _get(db, item_id)
    item.encrypted_value = encrypt_json(_build_payload(body, _payload(item)), PURPOSE)
    item.type, item.name = body.type, body.name
    db.commit()
    db.refresh(item)
    audit(db, user, "vault.update", f"{item.service_id}/{item.name}", request=request, service_id=item.service_id)
    return item_out(item)


@router.delete("/vault/{item_id}", status_code=204)
def delete_item(item_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    item = _get(db, item_id)
    label, sid = f"{item.service_id}/{item.name}", item.service_id
    db.delete(item)
    db.commit()
    audit(db, user, "vault.delete", label, request=request, service_id=sid)


class PinIn(BaseModel):
    pinned: bool


@router.patch("/vault/{item_id}/pin")
def pin_item(item_id: int, body: PinIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Show (or stop showing) this item on its service's Overview. Only the name and username are
    shown there; copying the secret is a reveal like any other."""
    item = _get(db, item_id)
    item.pinned = body.pinned
    db.commit()
    audit(db, user, "vault.pin" if body.pinned else "vault.unpin", f"{item.service_id}/{item.name}", request=request,
          service_id=item.service_id)
    return item_out(item)


@router.post("/vault/{item_id}/reveal")
def reveal(
    item_id: int, request: Request, copy: bool = False, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))
):
    """Return the secret. ``?copy=true`` is the Overview's copy button: the same reveal, audited
    as ``vault.copy`` so the log says what happened."""
    item = _get(db, item_id)
    p = _payload(item)
    audit(db, user, "vault.copy" if copy else "vault.reveal", f"{item.service_id}/{item.name}", request=request,
          service_id=item.service_id)
    return {"secret": p.get("secret"), "username": p.get("username")}


@router.get("/vault/{item_id}/totp")
def totp_code(item_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    item = _get(db, item_id)
    if item.type != "totp":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "not a TOTP item")
    code, remaining = current_totp(_payload(item)["totp"])
    return {"code": code, "remaining": remaining}
