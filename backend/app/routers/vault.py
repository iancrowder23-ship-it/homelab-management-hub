"""Encrypted vault: passwords, TOTP seeds and secure notes, per service or shared (no service:
Wi-Fi, router, ISP, domain registrar).

Viewers cannot see the vault at all. Listing returns metadata (and usernames);
the secret itself is only returned by /reveal, which is audited. TOTP items return
the current code, never the seed, unless revealed.
"""

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..crypto import decrypt_json, encrypt_json
from ..db import get_db
from ..deps import require_role
from ..models import Doc, DocVaultLink, Service, User, VaultItem
from ..security import current_totp, parse_totp_input
from ..tags import clean, shared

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
    # Shows the item on every service with one of these tags too. Omit (null) on update to keep.
    tags: list[str] | None = None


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
        "tags": item.tags or [],
        "pinned": item.pinned,
        "updated_at": item.updated_at,
    }
    if item.type == "totp" and p.get("totp"):
        out["issuer"] = p["totp"].get("issuer")
    return out


def _build_payload(body: VaultIn, existing: dict | None) -> dict:
    from datetime import UTC, datetime

    payload = {"username": body.username, "url": body.url, "notes": body.notes}
    # When the secret last changed (the hygiene report's "old" check), kept inside the ciphertext.
    changed = (existing or {}).get("changed_at")
    if body.secret is None:
        if not existing:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "secret is required")
        payload["secret"] = existing.get("secret")
        payload["totp"] = existing.get("totp")
        payload["changed_at"] = changed
        return payload
    if not existing or body.secret != existing.get("secret"):
        changed = datetime.now(UTC).isoformat()
    payload["changed_at"] = changed
    if body.type == "totp":
        try:
            payload["totp"] = parse_totp_input(body.secret)
        except Exception as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"invalid TOTP secret: {exc}") from exc
        payload["secret"] = payload["totp"]["secret"]
    else:
        payload["secret"] = body.secret
    return payload


def _label(item: VaultItem) -> str:
    """Audit target: "<service id>/<name>", or "shared/<name>"."""
    return f"{item.service_id if item.service_id is not None else 'shared'}/{item.name}"


def _get(db: Session, item_id: int) -> VaultItem:
    item = db.get(VaultItem, item_id)
    if not item:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return item


@router.get("/services/{service_id}/vault")
def list_items(service_id: int, pinned: bool = False, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    """The service's own items, then (unless ``pinned``) every other item sharing one of its tags,
    with ``via`` (the matching tags) and the service it belongs to."""
    q = select(VaultItem).where(VaultItem.service_id == service_id).order_by(VaultItem.name)
    if pinned:
        q = q.where(VaultItem.pinned)
    out = [item_out(i) | {"via": []} for i in db.scalars(q)]
    s = db.get(Service, service_id)
    if pinned or not s or not s.tags:
        return out
    others = db.execute(select(VaultItem, Service).outerjoin(Service, Service.id == VaultItem.service_id)
                        .where(or_(VaultItem.service_id.is_(None), VaultItem.service_id != service_id))
                        .where(func.jsonb_array_length(VaultItem.tags) > 0).order_by(VaultItem.name))
    for item, owner in others:
        if via := shared(item.tags, s.tags):
            out.append(item_out(item) | {"via": via, "service": _svc(owner)})
    return out


def _svc(s: Service | None) -> dict | None:
    return {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} if s else None


@router.get("/vault")
def list_all(
    q: str | None = None,
    type: str | None = Query(default=None, pattern=r"^(password|totp|note)$"),
    service: str | None = Query(default=None, description='a service id, or "shared" for items without one'),
    tag: str | None = None,
    db: Session = Depends(get_db),
    _: User = Depends(require_role("editor")),
):
    """Every item across services, for the Vault page. Metadata only, like the per-service list."""
    stmt = select(VaultItem, Service).outerjoin(Service).order_by(Service.name.nulls_first(), VaultItem.name)
    if type:
        stmt = stmt.where(VaultItem.type == type)
    docs: dict[int, list[dict]] = {}
    for item_id, doc_id, title in db.execute(select(DocVaultLink.vault_item_id, Doc.id, Doc.title)
                                             .join(Doc, Doc.id == DocVaultLink.doc_id).order_by(func.lower(Doc.title))):
        docs.setdefault(item_id, []).append({"id": doc_id, "title": title})
    if service == "shared":
        stmt = stmt.where(VaultItem.service_id.is_(None))
    elif service and service.isdigit():
        stmt = stmt.where(VaultItem.service_id == int(service))
    out = []
    needle = (q or "").strip().lower()
    for item, svc in db.execute(stmt):
        if tag and not shared([tag], item.tags):
            continue
        row = item_out(item) | {"service": _svc(svc), "docs": docs.get(item.id, [])}
        # Usernames and URLs are encrypted, so the text filter runs after decryption.
        hay = " ".join(str(x or "") for x in (row["name"], row["username"], row["url"], svc.name if svc else "shared",
                                               *row["tags"])).lower()
        if not needle or needle in hay:
            out.append(row)
    return out


class SharedVaultIn(VaultIn):
    service_id: int | None = None


@router.post("/vault", status_code=201)
def create_any(body: SharedVaultIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Add an item from the Vault page: shared (no service_id) or for a service."""
    if body.service_id is not None and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    item = VaultItem(service_id=body.service_id, type=body.type, name=body.name, tags=clean(body.tags),
                     encrypted_value=encrypt_json(_build_payload(body, None), PURPOSE), created_by=user.id)
    db.add(item)
    db.commit()
    audit(db, user, "vault.create", _label(item), request=request, service_id=item.service_id)
    return item_out(item)


class MoveIn(BaseModel):
    service_id: int | None = None


@router.patch("/vault/{item_id}/service")
def move_item(item_id: int, body: MoveIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Move an item to another service, or make it shared (null)."""
    item = _get(db, item_id)
    if body.service_id is not None and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    before = _label(item)
    item.service_id = body.service_id
    if body.service_id is None:
        item.pinned = False  # pinning puts it on a service's Overview
    db.commit()
    audit(db, user, "vault.move", _label(item), {"from": before}, request, service_id=item.service_id)
    return item_out(item)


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
        tags=clean(body.tags),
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
    if body.tags is not None:
        item.tags = clean(body.tags)
    db.commit()
    db.refresh(item)
    audit(db, user, "vault.update", _label(item), request=request, service_id=item.service_id)
    return item_out(item)


@router.delete("/vault/{item_id}", status_code=204)
def delete_item(item_id: int, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    item = _get(db, item_id)
    label, sid = _label(item), item.service_id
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
    if body.pinned and item.service_id is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "shared items have no Overview to pin to")
    item.pinned = body.pinned
    db.commit()
    audit(db, user, "vault.pin" if body.pinned else "vault.unpin", _label(item), request=request,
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
    audit(db, user, "vault.copy" if copy else "vault.reveal", _label(item), request=request,
          service_id=item.service_id)
    return {"secret": p.get("secret"), "username": p.get("username")}


@router.get("/vault/{item_id}/totp")
def totp_code(item_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    item = _get(db, item_id)
    if item.type != "totp":
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "not a TOTP item")
    code, remaining = current_totp(_payload(item)["totp"])
    return {"code": code, "remaining": remaining}


# --- hygiene ---------------------------------------------------------------------------------------


def _strength(pw: str) -> tuple[int, str | None]:
    """A rough guess in bits, and why it's weak. Not a cracking estimate: it catches the obvious."""
    import math
    import re

    if not pw:
        return 0, "empty"
    pool = sum(n for pattern, n in ((r"[a-z]", 26), (r"[A-Z]", 26), (r"\d", 10), (r"[^A-Za-z0-9]", 33)) if re.search(pattern, pw))
    unique = len(set(pw))
    bits = int(min(len(pw), unique * 2) * math.log2(max(pool, 2)))
    low = pw.lower()
    if low in COMMON or re.fullmatch(r"(.)\1+", pw) or low.rstrip("0123456789!") in COMMON:
        return min(bits, 10), "a very common password"
    if len(pw) < 10:
        return bits, f"only {len(pw)} characters"
    if bits < 50:
        return bits, "too simple"
    return bits, None


COMMON = {"password", "admin", "changeme", "letmein", "welcome", "qwerty", "123456", "12345678", "123456789", "iloveyou", "monkey",
          "dragon", "abc123", "football", "baseball", "master", "proxmox", "root", "toor", "raspberry", "ubnt", "default", "homelab",
          "passw0rd", "p@ssw0rd", "secret", "login", "guest", "test", "pihole", "1q2w3e4r", "qwertyuiop", "trustno1"}


@router.get("/vault/hygiene")
def hygiene(request: Request, old_days: int = Query(default=365, ge=30, le=3650), db: Session = Depends(get_db),
            user: User = Depends(require_role("editor"))):
    """Reused, weak and old passwords. Worked out on the server; only names come back, never the
    passwords. Audited, because it reads every secret."""
    import hashlib
    from datetime import UTC, datetime

    now = datetime.now(UTC)
    services = {s.id: {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} for s in db.scalars(select(Service))}
    by_hash: dict[str, list[dict]] = {}
    weak, old = [], []
    count = 0
    for item in db.scalars(select(VaultItem).where(VaultItem.type == "password").order_by(VaultItem.name)):
        p = _payload(item)
        pw = p.get("secret") or ""
        count += 1
        ref = {"id": item.id, "name": item.name, "username": p.get("username"), "service": services.get(item.service_id)}
        if pw:
            by_hash.setdefault(hashlib.sha256(pw.encode()).hexdigest(), []).append(ref)
        bits, why = _strength(pw)
        if why:
            weak.append({**ref, "reason": why, "bits": bits})
        changed = p.get("changed_at")
        since = datetime.fromisoformat(changed) if changed else item.created_at
        age = (now - since).days
        if age >= old_days:
            old.append({**ref, "days": age, "known": bool(changed)})
    reused = [group for group in by_hash.values() if len(group) > 1]
    audit(db, user, "vault.hygiene", "vault", {"passwords": count}, request)
    return {"passwords": count, "reused": reused, "weak": weak, "old": sorted(old, key=lambda r: -r["days"]), "old_days": old_days}


# --- import ----------------------------------------------------------------------------------------


class ImportIn(BaseModel):
    data: dict
    apply: bool = False
    # Where items go: "shared", "match" (a service whose name matches the item's folder, or whose
    # address matches the item's URL; shared otherwise), or a service id.
    target: str = Field(default="match", pattern=r"^(shared|match|\d+)$")


def _bitwarden_items(data: dict) -> list[dict]:
    """Items from a Bitwarden / Vaultwarden *unencrypted* JSON export."""
    if data.get("encrypted"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "this export is encrypted: export again as JSON (not the encrypted kind)")
    if not isinstance(data.get("items"), list):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "this isn't a Bitwarden or Vaultwarden JSON export (no items)")
    folders = {f.get("id"): f.get("name") for f in data.get("folders") or [] if isinstance(f, dict)}
    out = []
    for it in data["items"]:
        if not isinstance(it, dict) or not it.get("name"):
            continue
        folder = folders.get(it.get("folderId"))
        notes = it.get("notes") or None
        fields = [f"{f.get('name')}: {f.get('value')}" for f in it.get("fields") or [] if isinstance(f, dict) and f.get("name")]
        if fields:
            notes = ((notes + "\n\n") if notes else "") + "\n".join(fields)
        t = it.get("type")
        if t == 1:
            login = it.get("login") or {}
            uris = [u.get("uri") for u in login.get("uris") or [] if isinstance(u, dict) and u.get("uri")]
            out.append({"type": "password", "name": it["name"], "username": login.get("username"), "url": uris[0] if uris else None,
                        "notes": notes, "secret": login.get("password") or "", "folder": folder})
            if login.get("totp"):
                out.append({"type": "totp", "name": f"{it['name']} (2FA)", "username": login.get("username"), "url": uris[0] if uris else None,
                            "notes": None, "secret": login["totp"], "folder": folder})
        elif t == 2:
            out.append({"type": "note", "name": it["name"], "username": None, "url": None, "notes": None, "secret": notes or "",
                        "folder": folder})
        elif t in (3, 4):  # cards and identities become notes with their fields
            block = it.get("card") if t == 3 else it.get("identity")
            body = "\n".join(f"{k}: {v}" for k, v in (block or {}).items() if v)
            out.append({"type": "note", "name": it["name"], "username": None, "url": None, "notes": None,
                        "secret": body + (f"\n\n{notes}" if notes else ""), "folder": folder})
    return out


@router.post("/vault/import")
def import_items(body: ImportIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """Preview (``apply: false``) or import a Bitwarden / Vaultwarden JSON export. Items that are
    already in the vault (same name and username in the same place) are skipped."""
    from urllib.parse import urlparse

    items = _bitwarden_items(body.data)
    services = list(db.scalars(select(Service)))
    by_name = {s.name.lower(): s for s in services}

    def host(u: str | None) -> str | None:
        return (urlparse(u if u and "://" in u else f"http://{u}").hostname or "").lower() if u else None

    def place(it: dict) -> Service | None:
        if body.target == "shared":
            return None
        if body.target.isdigit():
            return db.get(Service, int(body.target))
        if it["folder"] and it["folder"].lower() in by_name:
            return by_name[it["folder"].lower()]
        h = host(it["url"])
        if h:
            for s in services:
                if h in {host(s.url), (s.ip or "").lower(), (s.host or "").lower()}:
                    return s
        return None

    existing = {(i.service_id, i.name.lower(), (_payload(i).get("username") or "").lower()) for i in db.scalars(select(VaultItem))}
    plan = []
    for it in items:
        s = place(it)
        key = (s.id if s else None, it["name"].lower(), (it["username"] or "").lower())
        dup = key in existing
        if not dup:
            existing.add(key)
        plan.append({"type": it["type"], "name": it["name"][:255], "username": it["username"], "url": it["url"],
                     "service": {"id": s.id, "name": s.name} if s else None, "duplicate": dup, "_item": it, "_service_id": s.id if s else None})
    created = 0
    if body.apply:
        for row in plan:
            if row["duplicate"]:
                continue
            it = row["_item"]
            vin = VaultIn(type=it["type"], name=it["name"][:255], username=it["username"], url=it["url"], notes=it["notes"], secret=it["secret"])
            try:
                payload = _build_payload(vin, None)
            except HTTPException:
                continue  # a TOTP seed the hub can't read
            db.add(VaultItem(service_id=row["_service_id"], type=it["type"], name=vin.name, encrypted_value=encrypt_json(payload, PURPOSE),
                             created_by=user.id))
            created += 1
        db.commit()
        audit(db, user, "vault.import", "vault", {"created": created, "skipped": len(plan) - created, "format": "bitwarden"}, request)
    return {"items": [{k: v for k, v in r.items() if not k.startswith("_")} for r in plan], "created": created,
            "new": sum(1 for r in plan if not r["duplicate"])}
