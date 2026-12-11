"""Password hashing, session tokens and TOTP."""

import hmac
import time
from datetime import UTC, datetime, timedelta

import jwt
import pyotp
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from .config import settings

_ph = PasswordHasher()
# Verified against when a username does not exist, so timing does not reveal valid usernames.
DUMMY_HASH = _ph.hash("not-a-real-password")

SESSION_COOKIE = "hh_session"
# Stages a session cookie can be in:
#   mfa    - password ok, waiting for a TOTP code (short-lived)
#   enroll - password ok, user has no 2FA yet and may only enrol
#   full   - fully signed in
STAGE_TTL = {"mfa": timedelta(minutes=5), "enroll": timedelta(minutes=15)}

TOTP_ISSUER = "Homelab Hub"


def hash_password(password: str) -> str:
    return _ph.hash(password)


def verify_password(password_hash: str, password: str) -> bool:
    try:
        return _ph.verify(password_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def create_session_token(user_id: int, session_version: int, stage: str, sid: str | None = None) -> tuple[str, int]:
    """Returns (token, max_age_seconds). Full sessions carry ``sid``, their row in ``sessions``."""
    ttl = STAGE_TTL.get(stage, timedelta(hours=settings.session_hours))
    now = datetime.now(UTC)
    payload = {"sub": str(user_id), "sv": session_version, "stage": stage, "iat": now, "exp": now + ttl}
    if sid:
        payload["sid"] = sid
    return jwt.encode(payload, settings.secret_key, algorithm="HS256"), int(ttl.total_seconds())


def decode_session_token(token: str) -> dict | None:
    try:
        return jwt.decode(token, settings.secret_key, algorithms=["HS256"])
    except jwt.PyJWTError:
        return None


# --- TOTP -----------------------------------------------------------------


def new_totp_secret() -> str:
    return pyotp.random_base32()


def totp_uri(secret: str, account: str) -> str:
    return pyotp.TOTP(secret).provisioning_uri(name=account, issuer_name=TOTP_ISSUER)


def verify_totp(secret: str, code: str, last_counter: int | None) -> int | None:
    """Check a 6-digit code (±1 step of clock drift). Returns the matched time-step,
    or None if invalid or already used (replay protection)."""
    code = code.strip().replace(" ", "")
    if not code.isdigit():
        return None
    totp = pyotp.TOTP(secret)
    now = int(time.time())
    for drift in (0, -1, 1):
        t = now + drift * totp.interval
        if hmac.compare_digest(totp.at(t), code):
            counter = t // totp.interval
            if last_counter is not None and counter <= last_counter:
                return None
            return counter
    return None


def parse_totp_input(value: str) -> dict:
    """Accept a raw base32 secret or an otpauth:// URI (as shown under most QR codes).
    Returns {"secret", "digits", "period", "algorithm", "issuer", "account"}."""
    value = value.strip()
    if value.lower().startswith("otpauth://"):
        otp = pyotp.parse_uri(value)
        if not isinstance(otp, pyotp.TOTP):
            raise ValueError("only time-based (TOTP) codes are supported")
        algo = getattr(otp.digest(), "name", "sha1").upper()
        return {
            "secret": otp.secret,
            "digits": otp.digits,
            "period": otp.interval,
            "algorithm": algo,
            "issuer": otp.issuer,
            "account": otp.name,
        }
    secret = value.replace(" ", "").upper()
    pyotp.TOTP(secret).now()  # raises on invalid base32
    return {"secret": secret, "digits": 6, "period": 30, "algorithm": "SHA1", "issuer": None, "account": None}


def current_totp(params: dict) -> tuple[str, int]:
    """(code, seconds_remaining) for a vault TOTP item."""
    import hashlib

    digest = {"SHA1": hashlib.sha1, "SHA256": hashlib.sha256, "SHA512": hashlib.sha512}.get(
        str(params.get("algorithm", "SHA1")).upper(), hashlib.sha1
    )
    period = int(params.get("period") or 30)
    totp = pyotp.TOTP(params["secret"], digits=int(params.get("digits") or 6), digest=digest, interval=period)
    now = time.time()
    return totp.at(int(now)), period - int(now) % period
