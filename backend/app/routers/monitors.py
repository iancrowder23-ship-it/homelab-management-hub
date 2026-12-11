from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import SessionLocal, get_db
from ..deps import get_current_user, require_role
from ..models import Monitor, MonitorResult, Service, User
from ..monitoring import run_check, save_result, snapshot

router = APIRouter(tags=["monitors"])


def monitor_out(m: Monitor) -> dict:
    return {
        "id": m.id,
        "service_id": m.service_id,
        "name": m.name,
        "type": m.type,
        "target": m.target,
        "interval_seconds": m.interval_seconds,
        "timeout_seconds": m.timeout_seconds,
        "expected_status": m.expected_status,
        "config": m.config or {},
        "enabled": m.enabled,
        "status": m.status,
        "last_checked": m.last_checked,
        "last_latency_ms": m.last_latency_ms,
        "last_message": m.last_message,
        "alert_state": m.alert_state,
    }


class MonitorIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    type: str = Field(pattern=r"^(http|tcp|tls|domain|ping|promql|cf_tunnel)$")
    target: str = Field(min_length=1, max_length=1024)
    service_id: int | None = None
    interval_seconds: int = Field(default=60, ge=10, le=86400)
    timeout_seconds: int = Field(default=10, ge=1, le=120)
    expected_status: int | None = None
    config: dict = {}
    enabled: bool = True


@router.get("/monitors")
def list_monitors(service_id: int | None = None, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    q = select(Monitor).order_by(Monitor.name)
    if service_id is not None:
        q = q.where(Monitor.service_id == service_id)
    return [monitor_out(m) for m in db.scalars(q)]


@router.post("/monitors", status_code=201)
def create_monitor(body: MonitorIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    if body.service_id and not db.get(Service, body.service_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "service not found")
    m = Monitor(**body.model_dump())
    db.add(m)
    db.commit()
    return monitor_out(m)


@router.put("/monitors/{monitor_id}")
def update_monitor(monitor_id: int, body: MonitorIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    m = db.get(Monitor, monitor_id)
    if not m:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    for k, v in body.model_dump().items():
        setattr(m, k, v)
    m.last_checked = None  # re-check on the next tick
    db.commit()
    return monitor_out(m)


@router.delete("/monitors/{monitor_id}", status_code=204)
def delete_monitor(monitor_id: int, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    m = db.get(Monitor, monitor_id)
    if not m:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    db.delete(m)
    db.commit()


@router.get("/monitors/{monitor_id}/results")
def monitor_results(monitor_id: int, limit: int = 100, db: Session = Depends(get_db), _: User = Depends(get_current_user)):
    rows = db.scalars(
        select(MonitorResult)
        .where(MonitorResult.monitor_id == monitor_id)
        .order_by(MonitorResult.checked_at.desc())
        .limit(min(limit, 1000))
    )
    return [
        {"checked_at": r.checked_at, "status": r.status, "latency_ms": r.latency_ms, "message": r.message} for r in rows
    ][::-1]


def _snapshot_for(monitor_id: int):
    with SessionLocal() as db:
        m = db.get(Monitor, monitor_id)
        return snapshot(m) if m else None


@router.post("/monitors/{monitor_id}/run")
async def run_now(monitor_id: int, _: User = Depends(require_role("editor"))):
    snap = await run_in_threadpool(_snapshot_for, monitor_id)
    if not snap:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    res = await run_check(snap)
    await run_in_threadpool(save_result, monitor_id, res)
    return {"status": res.status, "latency_ms": res.latency_ms, "message": res.message}
