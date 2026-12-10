"""Authenticated encryption (AES-256-GCM) for secrets stored in the database.

Ciphertexts look like ``v1:<base64(nonce || ciphertext)>``. The ``purpose`` string is
bound as associated data, so a vault ciphertext cannot be replayed as, say, a TOTP secret.

The active key is the vault key (shown to admins as the recovery key). While a key rotation
is in progress the keyring holds the new key (used for encryption) and the old one (still
accepted for decryption); see app/keys.py.
"""

import base64
import binascii
import json
import os
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .config import settings

_PREFIX = "v1:"


def parse_key(value: str) -> bytes:
    """Decode a base64 (standard or URL-safe) vault / recovery key to its 32 bytes."""
    raw = value.strip().replace("-", "+").replace("_", "/")
    try:
        key = base64.b64decode(raw + "=" * (-len(raw) % 4), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("not a valid recovery key (base64)") from exc
    if len(key) != 32:
        raise ValueError("a recovery key decodes to exactly 32 bytes")
    return key


def encode_key(key: bytes) -> str:
    return base64.b64encode(key).decode()


class Keyring:
    """Encrypts with the first key, decrypts with any of them."""

    def __init__(self, keys: list[bytes]):
        if not keys:
            raise ValueError("keyring needs at least one key")
        self.keys = keys
        self._aeads = [AESGCM(k) for k in keys]

    @property
    def primary(self) -> bytes:
        return self.keys[0]

    def encrypt(self, plaintext: str, purpose: str) -> str:
        nonce = os.urandom(12)
        ct = self._aeads[0].encrypt(nonce, plaintext.encode("utf-8"), purpose.encode())
        return _PREFIX + base64.b64encode(nonce + ct).decode()

    def decrypt(self, token: str, purpose: str) -> str:
        if not token.startswith(_PREFIX):
            raise ValueError("unknown ciphertext version")
        blob = base64.b64decode(token[len(_PREFIX) :])
        for aead in self._aeads:
            try:
                return aead.decrypt(blob[:12], blob[12:], purpose.encode()).decode("utf-8")
            except InvalidTag:
                continue
        raise InvalidTag("no key in the keyring decrypts this value")


def _initial_keys() -> list[bytes]:
    try:
        keys = [parse_key(settings.vault_key)]
    except ValueError as exc:
        raise RuntimeError(f"VAULT_KEY: {exc} (generate with: openssl rand -base64 32)") from exc
    pending = os.path.join(settings.secrets_dir, "vault_key.new")
    try:
        with open(pending) as f:
            keys.insert(0, parse_key(f.read()))  # an interrupted rotation; finished at startup
    except (OSError, ValueError):
        pass
    return keys


_ring = Keyring(_initial_keys())


def keyring() -> Keyring:
    return _ring


def set_keyring(ring: Keyring) -> None:
    global _ring
    _ring = ring


def recovery_key() -> str:
    """The active vault key, base64: what an admin must keep to restore secrets."""
    return encode_key(_ring.primary)


def encrypt_str(plaintext: str, purpose: str) -> str:
    return _ring.encrypt(plaintext, purpose)


def decrypt_str(token: str, purpose: str) -> str:
    return _ring.decrypt(token, purpose)


def encrypt_json(value: Any, purpose: str) -> str:
    return encrypt_str(json.dumps(value), purpose)


def decrypt_json(token: str | None, purpose: str, default: Any = None) -> Any:
    if not token:
        return default
    return json.loads(decrypt_str(token, purpose))
