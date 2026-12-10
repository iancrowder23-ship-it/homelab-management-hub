"""Authenticated encryption (AES-256-GCM) for secrets stored in the database.

Ciphertexts look like ``v1:<base64(nonce || ciphertext)>``. The ``purpose`` string is
bound as associated data, so a vault ciphertext cannot be replayed as, say, a TOTP secret.
"""

import base64
import binascii
import json
import os
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import settings

_PREFIX = "v1:"


def _load_key() -> bytes:
    raw = settings.vault_key.strip().replace("-", "+").replace("_", "/")
    try:
        key = base64.b64decode(raw + "=" * (-len(raw) % 4), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise RuntimeError("VAULT_KEY is not valid base64 (generate with: openssl rand -base64 32)") from exc
    if len(key) != 32:
        raise RuntimeError("VAULT_KEY must decode to exactly 32 bytes (openssl rand -base64 32)")
    return key


_aead = AESGCM(_load_key())


def encrypt_str(plaintext: str, purpose: str) -> str:
    nonce = os.urandom(12)
    ct = _aead.encrypt(nonce, plaintext.encode("utf-8"), purpose.encode())
    return _PREFIX + base64.b64encode(nonce + ct).decode()


def decrypt_str(token: str, purpose: str) -> str:
    if not token.startswith(_PREFIX):
        raise ValueError("unknown ciphertext version")
    blob = base64.b64decode(token[len(_PREFIX) :])
    return _aead.decrypt(blob[:12], blob[12:], purpose.encode()).decode("utf-8")


def encrypt_json(value: Any, purpose: str) -> str:
    return encrypt_str(json.dumps(value), purpose)


def decrypt_json(token: str | None, purpose: str, default: Any = None) -> Any:
    if not token:
        return default
    return json.loads(decrypt_str(token, purpose))
