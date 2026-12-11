"""The Updates page: container images with a newer version (app/image_updates.py) and, through
the Proxmox routes, each node's pending packages."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.concurrency import run_in_threadpool

from .. import image_updates
from ..deps import require_role
from ..models import User

router = APIRouter(prefix="/updates", tags=["updates"])


@router.get("/images")
async def images(_: User = Depends(require_role("editor"))):
    """The last check (the health watcher runs one twice a day); ``null`` before the first."""
    return {"result": await run_in_threadpool(image_updates.last_result)}


@router.post("/images/check")
async def check_images(_: User = Depends(require_role("editor"))):
    return {"result": await image_updates.check_all()}
