"""Hub backup and restore: every table as gzipped JSON.

Secrets stay encrypted in the file, so a backup on its own reveals no passwords, 2FA seeds or
API keys; restoring them needs the recovery key that was active when the backup was made.
The file records a fingerprint of that key. Restoring into a hub with a different key (a
rebuilt server, or after a key rotation) asks for the backup's recovery key and re-encrypts
every secret with the current one.

Format::

    {"format": "homelab-hub-backup", "version": 1, "schema": "0002", "created_at": "...",
     "key_fingerprint": "<16 hex>", "tables": {"users": [{...}, ...], ...}}

Restores accept backups from the same or an older schema revision: columns added since then
take their defaults, and unknown columns are ignored.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import Date, DateTime, Integer, LargeBinary, select, text
from sqlalchemy.orm import Session

from . import crypto
from .db import Base
from .keys import ENCRYPTED_COLUMNS, purpose_of

FORMAT, VERSION = "homelab-hub-backup", 1
HISTORY_TABLES = {"monitor_results", "notification_deliveries", "recipe_runs", "notification_queue", "guest_configs"}  # optional
NEVER_TABLES = {"sessions", "login_attempts"}  # sign-ins belong to this hub, not to a backup


class BackupError(Exception):
    pass


def key_fingerprint(key: bytes) -> str:
    return hashlib.sha256(b"homelab-hub-backup:" + key).hexdigest()[:16]


def schema_revision(db: Session) -> str:
    return db.execute(text("SELECT version_num FROM alembic_version")).scalar_one()


def _json_default(v: Any) -> Any:
    if isinstance(v, datetime | date):
        return v.isoformat()
    if isinstance(v, bytes | memoryview):  # doc attachments
        return {"$b64": base64.b64encode(bytes(v)).decode()}
    raise TypeError(f"cannot serialise {type(v).__name__}")


def export_backup(db: Session, include_history: bool = False) -> bytes:
    tables: dict[str, list[dict]] = {}
    for table in Base.metadata.sorted_tables:
        if table.name in NEVER_TABLES or (table.name in HISTORY_TABLES and not include_history):
            continue
        order = [c for c in table.primary_key.columns]
        tables[table.name] = [dict(row._mapping) for row in db.execute(select(table).order_by(*order))]
    doc = {
        "format": FORMAT,
        "version": VERSION,
        "schema": schema_revision(db),
        "created_at": datetime.now(UTC).isoformat(),
        "key_fingerprint": key_fingerprint(crypto.keyring().primary),
        "tables": tables,
    }
    return gzip.compress(json.dumps(doc, default=_json_default, separators=(",", ":")).encode(), compresslevel=6)


def parse_backup(raw: bytes) -> dict:
    try:
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        doc = json.loads(raw)
    except (OSError, ValueError) as exc:
        raise BackupError("not a Homelab Hub backup file") from exc
    if not isinstance(doc, dict) or doc.get("format") != FORMAT or not isinstance(doc.get("tables"), dict):
        raise BackupError("not a Homelab Hub backup file")
    if doc.get("version") != VERSION:
        raise BackupError(f"unsupported backup version {doc.get('version')!r}")
    return doc


def backup_summary(doc: dict) -> dict:
    t = doc["tables"]
    return {
        "created_at": doc.get("created_at"),
        "schema": doc.get("schema"),
        "users": len(t.get("users", [])),
        "services": len(t.get("services", [])),
        "vault_items": len(t.get("vault_items", [])),
        "monitors": len(t.get("monitors", [])),
    }


def needs_recovery_key(doc: dict) -> bool:
    return doc.get("key_fingerprint") != key_fingerprint(crypto.keyring().primary)


def _rev(r: str) -> int:
    try:
        return int(r)
    except (TypeError, ValueError) as exc:
        raise BackupError(f"unknown schema revision {r!r}") from exc


def check_restorable(db: Session, doc: dict, backup_key: str | None) -> tuple[crypto.Keyring, crypto.Keyring] | None:
    """Raise BackupError if ``doc`` can't be restored here; return (backup ring, current ring)
    when its secrets must be re-encrypted, else None."""
    if _rev(doc.get("schema")) > _rev(schema_revision(db)):
        raise BackupError("this backup comes from a newer version of the hub; update the hub first")
    if not needs_recovery_key(doc):
        return None
    if not backup_key:
        raise BackupError("this backup was made with a different recovery key; enter that key to restore")
    try:
        key = crypto.parse_key(backup_key)
    except ValueError as exc:
        raise BackupError(str(exc)) from exc
    if key_fingerprint(key) != doc.get("key_fingerprint"):
        raise BackupError("that recovery key does not match this backup")
    return crypto.Keyring([key]), crypto.Keyring([crypto.keyring().primary])


def restore_backup(db: Session, doc: dict, backup_key: str | None = None) -> dict:
    """Replace every table with the backup's rows. The caller commits."""
    reencrypt = check_restorable(db, doc, backup_key)
    by_table = {(m.__tablename__, col): purpose for m, col, purpose in ENCRYPTED_COLUMNS}

    db.execute(text("TRUNCATE " + ", ".join(t.name for t in Base.metadata.sorted_tables) + " CASCADE"))
    counts: dict[str, int] = {}
    for table in Base.metadata.sorted_tables:  # parents before children
        rows = doc["tables"].get(table.name, [])
        if not rows:
            continue
        clean = []
        for row in rows:
            out = {}
            for col in table.columns:
                if col.name not in row:
                    continue  # added after the backup was made: server default applies
                v = row[col.name]
                if v is not None and isinstance(col.type, DateTime):
                    v = datetime.fromisoformat(v)
                elif v is not None and isinstance(col.type, Date):
                    v = date.fromisoformat(v)
                elif isinstance(v, dict) and isinstance(col.type, LargeBinary):
                    v = base64.b64decode(v["$b64"])
                purpose = by_table.get((table.name, col.name))
                if v is not None and purpose and reencrypt:
                    p = purpose_of(purpose, row)
                    v = reencrypt[1].encrypt(reencrypt[0].decrypt(v, p), p)
                out[col.name] = v
            clean.append(out)
        db.execute(table.insert(), clean)
        counts[table.name] = len(clean)
    # Continue id sequences after the restored ids.
    for table in Base.metadata.sorted_tables:
        pk = list(table.primary_key.columns)
        if len(pk) == 1 and isinstance(pk[0].type, Integer):
            db.execute(text(
                f"SELECT setval(pg_get_serial_sequence('{table.name}', '{pk[0].name}'), "
                f"COALESCE(MAX({pk[0].name}), 1), MAX({pk[0].name}) IS NOT NULL) FROM {table.name}"
            ))
    return counts
