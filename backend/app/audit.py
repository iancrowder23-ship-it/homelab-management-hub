from fastapi import Request
from sqlalchemy.orm import Session

from .models import AuditLog, User
from .notify import Event, dispatch

# Audit actions that are also sent to notification channels subscribed to "security".
SECURITY_EVENTS = {
    "auth.recovery_key_shown": "Recovery key viewed",
    "auth.recovery_key_rotated": "Recovery key rotated",
    "auth.totp_reset": "2FA re-enrolled",
    "auth.password_changed": "Password changed",
    "user.create": "User created",
    "user.update": "User changed",
    "user.delete": "User deleted",
    "user.totp_exempted": "2FA requirement turned off for a user",
    "user.totp_required": "2FA requirement turned back on for a user",
    "proxmox.connection_create": "Proxmox connection added",
    "proxmox.connection_update": "Proxmox connection changed",
    "proxmox.connection_delete": "Proxmox connection removed",
    "integration.grafana_create": "Grafana connected",
    "integration.grafana_update": "Grafana connection changed",
    "integration.grafana_delete": "Grafana disconnected",
    "integration.token_rotated": "Metrics or webhook token rotated",
    "backup.download": "Hub backup downloaded",
    "backup.restore": "Hub restored from a backup",
    "backup.scheduled_failed": "Scheduled hub backup failed",
    "backup.file_download": "Stored hub backup downloaded",
    "auth.sessions_revoked": "Signed out everywhere else",
    "auth.passkey_added": "Passkey added",
    "auth.passkey_removed": "Passkey removed",
    "automation.create": "Automation created",
    "automation.update": "Automation changed",
    "automation.delete": "Automation deleted",
    "recipe.create": "Recipe added",
    "recipe.update": "Recipe changed",
    "recipe.delete": "Recipe deleted",
    "proxmox.command_access": "Proxmox command access changed",
    "auth.session_revoked": "A device was signed out",
    "display.paired": "Wall display paired",
    "display.unpaired": "Wall display removed",
    "vault.import": "Vault items imported",
}
# ... and to channels subscribed to "proxmox".
PROXMOX_EVENTS = {
    "proxmox.start": "started", "proxmox.stop": "force-stopped", "proxmox.shutdown": "shut down",
    "proxmox.reboot": "rebooted", "proxmox.suspend": "suspended", "proxmox.resume": "resumed",
    "proxmox.backup": "backup started", "proxmox.console": "console opened",
    "proxmox.snapshot_create": "snapshot taken", "proxmox.snapshot_rollback": "rolled back to a snapshot",
    "proxmox.snapshot_delete": "snapshot deleted",
    "recipe.run": "recipe finished", "recipe.failed": "recipe failed",
    "proxmox.create": "created", "proxmox.guest_meta": "notes or tags changed",
}


def _event_for(user: User | None, action: str, target: str | None, detail: dict, ip: str | None) -> Event | None:
    who = user.username if user else "someone"
    if action == "backup.scheduled_failed":
        return Event("security", SECURITY_EVENTS[action], f"{detail.get('error') or 'unknown error'} · folder {target}", "bad",
                     "/settings/backup", {"action": action, "target": target, "detail": detail})
    if action in SECURITY_EVENTS:
        parts = [f"by {who}"] + ([target] if target else []) + ([f"from {ip}"] if ip else [])
        return Event("security", SECURITY_EVENTS[action], " · ".join(parts), "warn", "/settings/audit",
                     {"action": action, "user": who, "target": target, "ip": ip, "detail": detail})
    if action in PROXMOX_EVENTS:
        return Event("proxmox", f"Guest {target} {PROXMOX_EVENTS[action]}", f"by {who}", "info", "/proxmox",
                     {"action": action, "user": who, "target": target, "detail": detail})
    return None


def audit(
    db: Session,
    user: User | None,
    action: str,
    target: str | None = None,
    detail: dict | None = None,
    request: Request | None = None,
    commit: bool = True,
    service_id: int | None = None,
) -> None:
    """Record an action. ``service_id`` puts it on that service's Activity tab."""
    ip = request.client.host if request and request.client else None
    db.add(AuditLog(user_id=user.id if user else None, action=action, target=target, detail=detail or {}, ip=ip,
                    service_id=service_id))
    if commit:
        db.commit()
    event = _event_for(user, action, target, detail or {}, ip)
    if event:
        dispatch(event)
