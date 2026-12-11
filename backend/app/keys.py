"""Every encrypted column in one place, and vault (recovery) key rotation.

Rotation, crash-safe at every step:

  1. write the new key to SECRETS_DIR/vault_key.new
  2. in one transaction, with writers to the encrypted tables locked out: switch the keyring
     to (new, old) and re-encrypt every value with the new key; commit
  3. atomically rename vault_key.new over vault_key and drop the old key from the keyring

If the process dies anywhere in between, vault_key.new is still there on the next start:
crypto.py loads both keys and ``finish_pending_rotation`` (run at startup) redoes step 2,
which decrypts each value with whichever key works, then step 3.

Adding a new kind of secret? Add its column here, or rotation and restore will skip it.
"""

from __future__ import annotations

import logging
import os
import secrets
from pathlib import Path

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from . import crypto
from .config import settings
from .db import SessionLocal
from .models import Automation, Integration, NotificationChannel, ProxmoxConnection, User, VaultItem, Widget

log = logging.getLogger("hub.keys")

def _integration_purpose(row) -> str:
    """Cloudflare's token and the hub's SSH key have their own purposes; the other integrations
    share "integration"."""
    kind = row.get("type") if isinstance(row, dict) else row.type
    return kind if kind in ("cloudflare", "ssh") else "integration"


def purpose_of(purpose, row) -> str:
    """A purpose is a string, or a function of the row (an ORM object or a backup's dict)."""
    return purpose(row) if callable(purpose) else purpose


# (model, column, purpose). Purposes must match the ones used where the value is written.
ENCRYPTED_COLUMNS = [
    (User, "totp_secret_enc", "user-totp"),
    (VaultItem, "encrypted_value", "vault"),
    (Widget, "secret_config_enc", "widget"),
    (ProxmoxConnection, "secret_enc", "proxmox"),
    (NotificationChannel, "secret_config_enc", "notification"),
    (Integration, "secret_config_enc", _integration_purpose),
    (Automation, "secret_config_enc", "automation"),
]


def _key_path(name: str = "vault_key") -> Path:
    return Path(settings.secrets_dir) / name


def key_from_file() -> bool:
    """Rotation rewrites the key file, so it only works when the key came from it (not from
    a VAULT_KEY environment variable)."""
    try:
        return crypto.parse_key(_key_path().read_text()) in crypto.keyring().keys
    except (OSError, ValueError):
        return False


def _write_atomic(path: Path, content: str) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(content + "\n")
    os.chmod(tmp, 0o600)
    tmp.replace(path)


def reencrypt_all(db: Session, decrypt: crypto.Keyring, encrypt: crypto.Keyring) -> int:
    """Decrypt every encrypted value with ``decrypt`` and store it encrypted with ``encrypt``."""
    count = 0
    for model, column, purpose in ENCRYPTED_COLUMNS:
        for row in db.scalars(select(model).where(getattr(model, column).is_not(None))):
            p = purpose_of(purpose, row)
            setattr(row, column, encrypt.encrypt(decrypt.decrypt(getattr(row, column), p), p))
            count += 1
    return count


def _lock_tables(db: Session) -> None:
    names = ", ".join(model.__tablename__ for model, _, _ in ENCRYPTED_COLUMNS)
    db.execute(text(f"LOCK TABLE {names} IN EXCLUSIVE MODE"))


def _apply(new_key: bytes, old_keys: list[bytes], discard_on_failure: bool = False) -> int:
    """Steps 2 and 3. ``old_keys`` are the keys current values may be encrypted with.

    ``discard_on_failure`` removes vault_key.new if nothing was committed. It must stay off when
    finishing an interrupted rotation, whose database may already use the new key."""
    ring = crypto.Keyring([new_key, *[k for k in old_keys if k != new_key]])
    previous = crypto.keyring()
    with SessionLocal() as db:
        try:
            _lock_tables(db)
            crypto.set_keyring(ring)  # concurrent writers (after the lock) use the new key
            count = reencrypt_all(db, ring, crypto.Keyring([new_key]))
            db.commit()
        except Exception:
            db.rollback()
            crypto.set_keyring(previous)
            if discard_on_failure:
                _key_path("vault_key.new").unlink(missing_ok=True)
            raise
    _key_path("vault_key.new").replace(_key_path())
    crypto.set_keyring(crypto.Keyring([new_key]))
    return count


def rotate_vault_key() -> str:
    """Generate a new vault key, re-encrypt everything, return the new recovery key."""
    if not key_from_file():
        raise RuntimeError("the vault key is set by the VAULT_KEY environment variable; change it there instead")
    new_key = secrets.token_bytes(32)
    _write_atomic(_key_path("vault_key.new"), crypto.encode_key(new_key))
    count = _apply(new_key, crypto.keyring().keys, discard_on_failure=True)
    log.info("vault key rotated, %d values re-encrypted", count)
    return crypto.encode_key(new_key)


def finish_pending_rotation() -> None:
    """Complete a rotation that was interrupted (vault_key.new left behind)."""
    pending = _key_path("vault_key.new")
    if not pending.exists():
        return
    try:
        new_key = crypto.parse_key(pending.read_text())
    except (OSError, ValueError):
        log.warning("ignoring unreadable %s", pending)
        return
    log.warning("finishing an interrupted vault key rotation")
    count = _apply(new_key, crypto.keyring().keys)
    log.info("vault key rotation finished, %d values re-encrypted", count)
