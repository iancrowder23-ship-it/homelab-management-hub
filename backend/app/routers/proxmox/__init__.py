"""Proxmox: connections (admin), inventory, power actions, snapshots, backups and consoles.

One router per area, joined here under /proxmox. Connections come first so
``/connections/{id}/test`` is never read as ``/{conn_id}/{node}/storage``."""

from fastapi import APIRouter

from . import actions, backups, connections, consoles, create, health, inventory
from .common import _client, _pve, linked_service_id
from .inventory import guest_addresses

router = APIRouter(prefix="/proxmox", tags=["proxmox"])
# health and create before inventory: their fixed paths (/health-settings...) must win over /{conn}/{node}/...
for _module in (connections, health, create, inventory, actions, backups, consoles):
    router.include_router(_module.router)

__all__ = ["router", "_client", "_pve", "linked_service_id", "guest_addresses"]
