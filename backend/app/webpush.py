"""Web Push (RFC 8030 / 8291 / 8292) for the hub's installed app, with no extra dependencies.

The hub has one VAPID key pair, made on first use and kept in the ``webpush`` integrations row
(private key encrypted, purpose "integration", so key rotation and backups cover it). A browser
subscribes with the public key; its subscription ({endpoint, keys: {p256dh, auth}}) is stored
as the secret config of a personal "webpush" notification channel (app/notify.py).

Each message is encrypted for that one browser (aes128gcm, RFC 8291) and signed with a short
VAPID JWT (RFC 8292). Push services need HTTPS on the hub's side only for subscribing: browsers
only offer push in a secure context (https or localhost).
"""

from __future__ import annotations

import base64
import json
import os
import struct
import time
from urllib.parse import urlparse

import httpx
import jwt
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy.orm import Session

from .crypto import decrypt_json, encrypt_json
from .models import Integration

PURPOSE = "integration"


class PushError(Exception):
    pass


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _public_bytes(key: ec.EllipticCurvePublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def vapid_keys(db: Session) -> tuple[ec.EllipticCurvePrivateKey, str]:
    """(private key, public key as base64url), creating the pair on first use (commits)."""
    row = db.query(Integration).filter(Integration.type == "webpush").one_or_none()
    if row and row.secret_config_enc:
        pem = (decrypt_json(row.secret_config_enc, PURPOSE, {}) or {}).get("private_key")
        if pem:
            key = serialization.load_pem_private_key(pem.encode(), password=None)
            return key, row.config["public_key"]  # type: ignore[return-value]
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    public = b64u(_public_bytes(key.public_key()))
    if not row:
        row = Integration(type="webpush")
        db.add(row)
    row.config = {"public_key": public}
    row.secret_config_enc = encrypt_json({"private_key": pem}, PURPOSE)
    db.commit()
    return key, public


def encrypt(payload: bytes, p256dh: str, auth: str) -> bytes:
    """aes128gcm content encoding for one subscription (RFC 8291, one record)."""
    ua_public = unb64u(p256dh)
    auth_secret = unb64u(auth)
    ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public)
    as_private = ec.generate_private_key(ec.SECP256R1())
    as_public = _public_bytes(as_private.public_key())
    shared = as_private.exchange(ec.ECDH(), ua_key)
    ikm = HKDF(hashes.SHA256(), 32, auth_secret, b"WebPush: info\x00" + ua_public + as_public).derive(shared)
    salt = os.urandom(16)
    cek = HKDF(hashes.SHA256(), 16, salt, b"Content-Encoding: aes128gcm\x00").derive(ikm)
    nonce = HKDF(hashes.SHA256(), 12, salt, b"Content-Encoding: nonce\x00").derive(ikm)
    body = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)
    return salt + struct.pack("!IB", 4096, len(as_public)) + as_public + body


def vapid_header(key: ec.EllipticCurvePrivateKey, public: str, endpoint: str, subject: str) -> str:
    u = urlparse(endpoint)
    claims = {"aud": f"{u.scheme}://{u.netloc}", "exp": int(time.time()) + 12 * 3600, "sub": subject}
    token = jwt.encode(claims, key, algorithm="ES256")
    return f"vapid t={token}, k={public}"


def send(subscription: dict, message: dict, key: ec.EllipticCurvePrivateKey, public: str, subject: str,
         urgency: str = "normal") -> None:
    """POST one encrypted message. 404/410 mean the browser unsubscribed."""
    try:
        endpoint = subscription["endpoint"]
        keys = subscription["keys"]
        body = encrypt(json.dumps(message).encode(), keys["p256dh"], keys["auth"])
    except (KeyError, TypeError, ValueError) as exc:
        raise PushError(f"this browser's subscription is incomplete ({exc})") from exc
    headers = {"Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": "86400",
               "Urgency": urgency, "Authorization": vapid_header(key, public, endpoint, subject)}
    r = httpx.post(endpoint, content=body, headers=headers, timeout=10)
    if r.status_code in (404, 410):
        raise PushError("this browser is no longer subscribed; turn notifications on again there")
    if r.status_code >= 400:
        raise PushError(f"push service answered HTTP {r.status_code}: {r.text[:200]}")
