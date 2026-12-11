"""Passkeys (WebAuthn) as a faster second step at sign-in (Phase 5).

TOTP stays required on every account: a passkey can only be added by someone who already has
2FA, adding one asks for a current TOTP code, and the TOTP code keeps working at sign-in. After
the password step a passkey can stand in for the code.

WebAuthn only works in a secure context, so passkeys need the hub on HTTPS (for example
through ``tailscale serve``) or on ``localhost``. The relying party ID is the host name the
browser used; a passkey made on one name doesn't work on another.

Challenges live in memory for two minutes, keyed by user (one API process is assumed, like the
sign-in throttle).
"""

from __future__ import annotations

import json
import time
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.exceptions import InvalidAuthenticationResponse, InvalidRegistrationResponse
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from ..audit import audit
from ..crypto import decrypt_str
from ..db import get_db
from ..deps import get_current_user, get_session
from ..models import Passkey, User
from ..security import verify_totp
from .auth import TOTP_PURPOSE, _set_session, _throttle, user_out

router = APIRouter(prefix="/auth", tags=["auth"])

CHALLENGE_TTL = 120
_CHALLENGES: dict[tuple[str, int], tuple[bytes, float]] = {}


def _put_challenge(kind: str, user_id: int, challenge: bytes) -> None:
    now = time.monotonic()
    for k, (_, t) in list(_CHALLENGES.items()):
        if now - t > CHALLENGE_TTL:
            _CHALLENGES.pop(k, None)
    _CHALLENGES[(kind, user_id)] = (challenge, now)


def _take_challenge(kind: str, user_id: int) -> bytes:
    item = _CHALLENGES.pop((kind, user_id), None)
    if not item or time.monotonic() - item[1] > CHALLENGE_TTL:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "the passkey request expired; try again")
    return item[0]


def _rp(request: Request) -> tuple[str, str]:
    """(relying party ID, expected origin) from the address the browser used."""
    host = request.headers.get("host") or request.url.netloc
    scheme = request.url.scheme
    rp_id = host.rsplit(":", 1)[0] if not host.endswith("]") else host
    rp_id = rp_id.strip("[]")
    if scheme != "https" and rp_id not in ("localhost", "127.0.0.1"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "passkeys need the hub on HTTPS (for example through tailscale serve) or on localhost")
    return rp_id, f"{scheme}://{host}"


def passkey_out(p: Passkey) -> dict:
    return {"id": p.id, "name": p.name, "created_at": p.created_at, "last_used_at": p.last_used_at}


def _descriptors(rows: list[Passkey]) -> list[PublicKeyCredentialDescriptor]:
    return [PublicKeyCredentialDescriptor(id=base64url_to_bytes(p.credential_id)) for p in rows]


# --- managing your passkeys --------------------------------------------------------------


@router.get("/passkeys")
def list_passkeys(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return [passkey_out(p) for p in db.scalars(select(Passkey).where(Passkey.user_id == user.id).order_by(Passkey.id))]


@router.post("/passkeys/options")
def registration_options(request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    rp_id, _origin = _rp(request)
    existing = list(db.scalars(select(Passkey).where(Passkey.user_id == user.id)))
    opts = generate_registration_options(
        rp_id=rp_id, rp_name="Homelab Hub", user_name=user.username, user_id=f"hub-user-{user.id}".encode(),
        user_display_name=user.display_name or user.username, exclude_credentials=_descriptors(existing),
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED, user_verification=UserVerificationRequirement.PREFERRED),
    )
    _put_challenge("register", user.id, opts.challenge)
    return json.loads(options_to_json(opts))


class RegisterIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    code: str = Field(min_length=6, max_length=10, description="a current TOTP code")
    credential: dict


@router.post("/passkeys", status_code=201)
def register_passkey(body: RegisterIn, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    rp_id, origin = _rp(request)
    _throttle(f"passkey-add:{user.id}")
    challenge = _take_challenge("register", user.id)
    counter = verify_totp(decrypt_str(user.totp_secret_enc, TOTP_PURPOSE), body.code, user.totp_last_counter)
    if counter is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "invalid 2FA code")
    try:
        v = verify_registration_response(credential=body.credential, expected_challenge=challenge, expected_rp_id=rp_id,
                                         expected_origin=origin)
    except InvalidRegistrationResponse as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"the passkey couldn't be verified: {exc}") from exc
    cred_id = bytes_to_base64url(v.credential_id)
    if db.scalar(select(Passkey.id).where(Passkey.credential_id == cred_id)):
        raise HTTPException(status.HTTP_409_CONFLICT, "that passkey is already registered")
    user.totp_last_counter = counter
    transports = (body.credential.get("response") or {}).get("transports") or []
    p = Passkey(user_id=user.id, name=body.name.strip(), credential_id=cred_id, public_key=bytes_to_base64url(v.credential_public_key),
                sign_count=v.sign_count, transports=[str(t) for t in transports][:8])
    db.add(p)
    db.commit()
    audit(db, user, "auth.passkey_added", p.name, request=request)
    return passkey_out(p)


@router.delete("/passkeys/{passkey_id}", status_code=204)
def delete_passkey(passkey_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    p = db.get(Passkey, passkey_id)
    if not p or p.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    name = p.name
    db.delete(p)
    db.commit()
    audit(db, user, "auth.passkey_removed", name, request=request)


# --- signing in with a passkey -------------------------------------------------------------


def _mfa_user(session) -> User:
    if not session or session[1] != "mfa":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "sign in with your password first")
    return session[0]


@router.post("/login/passkey/options")
def login_options(request: Request, db: Session = Depends(get_db), session=Depends(get_session)):
    user = _mfa_user(session)
    rp_id, _origin = _rp(request)
    rows = list(db.scalars(select(Passkey).where(Passkey.user_id == user.id)))
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "no passkeys on this account; use your 2FA code")
    opts = generate_authentication_options(rp_id=rp_id, allow_credentials=_descriptors(rows),
                                           user_verification=UserVerificationRequirement.PREFERRED)
    _put_challenge("login", user.id, opts.challenge)
    return json.loads(options_to_json(opts))


class LoginPasskeyIn(BaseModel):
    credential: dict


@router.post("/login/passkey")
def login_passkey(body: LoginPasskeyIn, request: Request, response: Response, db: Session = Depends(get_db),
                  session=Depends(get_session)):
    user = _mfa_user(session)
    rp_id, origin = _rp(request)
    _throttle(f"totp:{user.id}")  # shares the second-step budget with TOTP codes
    challenge = _take_challenge("login", user.id)
    p = db.scalar(select(Passkey).where(Passkey.user_id == user.id, Passkey.credential_id == str(body.credential.get("id", ""))))
    if not p:
        audit(db, user, "auth.passkey_failed", request=request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "that passkey isn't registered to this account")
    try:
        v = verify_authentication_response(credential=body.credential, expected_challenge=challenge, expected_rp_id=rp_id,
                                           expected_origin=origin, credential_public_key=base64url_to_bytes(p.public_key),
                                           credential_current_sign_count=p.sign_count)
    except InvalidAuthenticationResponse as exc:
        audit(db, user, "auth.passkey_failed", p.name, request=request)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "the passkey couldn't be verified") from exc
    now = datetime.now(UTC)
    p.sign_count, p.last_used_at = v.new_sign_count, now
    user.last_login_at = now
    db.commit()
    audit(db, user, "auth.login", detail={"method": "passkey", "passkey": p.name}, request=request)
    _set_session(request, response, user, "full")
    return {"user": user_out(user)}


def has_passkeys(db: Session, user_id: int) -> bool:
    return db.scalar(select(Passkey.id).where(Passkey.user_id == user_id).limit(1)) is not None
