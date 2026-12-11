"""The hub's data for Prometheus and Grafana (Phase 3).

GET  /api/metrics                  Prometheus text format, behind the generated scrape token
                                   (``Authorization: Bearer <token>``). Status numbers only.
POST /api/hooks/grafana/<token>    Grafana's webhook contact point. Alerts carrying a
                                   ``service="<hub slug>"`` label show on that service and in its
                                   Activity, and go to channels subscribed to "grafana".

Neither uses the session cookie, so both are exempt from the CSRF header check (main.py).
"""

from __future__ import annotations

import hmac
import re
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import PlainTextResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import SessionLocal
from ..grafana import hub_tokens
from ..maintenance import hub_quiet
from ..models import AuditLog, GrafanaAlert, Monitor, Service
from ..notify import FAILED, Event, dispatch

router = APIRouter(tags=["metrics"])

EXPIRY_RE = re.compile(r"expires in -?\d+ days \((\d{4}-\d{2}-\d{2})\)")


def _token_ok(given: str, expected: str) -> bool:
    return bool(given) and hmac.compare_digest(given.encode(), expected.encode())


def _tokens() -> dict[str, str]:
    with SessionLocal() as db:
        tokens = hub_tokens(db)
        db.commit()  # generated on first use
        return tokens


# --- /api/metrics -----------------------------------------------------------------------------


def _esc(v: object) -> str:
    return str(v).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


class _Family:
    def __init__(self, name: str, kind: str, help_text: str):
        self.name, self.kind, self.help, self.samples = name, kind, help_text, []

    def add(self, value: float, **labels: object) -> None:
        self.samples.append((labels, value))

    def render(self) -> str:
        lines = [f"# HELP {self.name} {self.help}", f"# TYPE {self.name} {self.kind}"]
        for labels, value in self.samples:
            lab = ",".join(f'{k}="{_esc(v)}"' for k, v in labels.items())
            lines.append(f"{self.name}{{{lab}}} {value:g}" if lab else f"{self.name} {value:g}")
        return "\n".join(lines)


def render_metrics() -> str:
    now = datetime.now(UTC)
    up = _Family("hub_monitor_up", "gauge", "1 when the monitor is up or warning, 0 when it is down. Unknown and disabled monitors are left out.")
    warn = _Family("hub_monitor_warning", "gauge", "1 when the monitor is in warning (certificate expiring, packet loss...).")
    latency = _Family("hub_monitor_latency_seconds", "gauge", "Latency of the monitor's last check.")
    checked = _Family("hub_monitor_last_check_timestamp_seconds", "gauge", "When the monitor last ran (Unix time).")
    expiry = _Family("hub_monitor_cert_expiry_seconds", "gauge", "Time left until the certificate (tls) or registration (domain) expires.")
    maint = _Family("hub_service_maintenance", "gauge", "1 while the service is in maintenance mode.")
    alerts = _Family("hub_grafana_alerts_firing", "gauge", "Grafana alerts firing on the service, from the hub's webhook.")
    failed = _Family("hub_notifications_failed_total", "counter", "Notification sends that failed, per channel, since the hub started.")

    with SessionLocal() as db:
        services = db.scalars(select(Service).order_by(Service.id)).all()
        names = {s.id: s.slug for s in services}
        for m in db.scalars(select(Monitor).where(Monitor.enabled).order_by(Monitor.id)):
            labels = {"monitor": m.name, "service": names.get(m.service_id, ""), "type": m.type}
            if m.status in ("up", "warn", "down"):
                up.add(0 if m.status == "down" else 1, **labels)
                warn.add(1 if m.status == "warn" else 0, **labels)
            if m.last_latency_ms is not None:
                latency.add(m.last_latency_ms / 1000, **labels)
            if m.last_checked:
                checked.add(round(m.last_checked.timestamp(), 3), **labels)
            if m.type in ("tls", "domain") and (hit := EXPIRY_RE.search(m.last_message or "")):
                when = datetime.fromisoformat(hit.group(1)).replace(tzinfo=UTC)
                expiry.add(int((when - now).total_seconds()), **labels)
        firing: dict[int, int] = {}
        for a in db.scalars(select(GrafanaAlert).where(GrafanaAlert.service_id.is_not(None))):
            firing[a.service_id] = firing.get(a.service_id, 0) + 1
        for s in services:
            maint.add(1 if s.in_maintenance else 0, service=s.slug)
            alerts.add(firing.get(s.id, 0), service=s.slug)
    for channel, count in sorted(FAILED.items()):
        failed.add(count, channel=channel)
    families = [up, warn, latency, checked, expiry, maint, alerts, failed]
    return "\n".join(f.render() for f in families) + "\n"


@router.get("/metrics", response_class=PlainTextResponse)
async def metrics(request: Request):
    tokens = await run_in_threadpool(_tokens)
    auth = request.headers.get("authorization", "")
    given = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    if not _token_ok(given, tokens["scrape_token"]):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "scrape token required (Settings → Integrations)",
                            headers={"WWW-Authenticate": "Bearer"})
    body = await run_in_threadpool(render_metrics)
    return PlainTextResponse(body, media_type="text/plain; version=0.0.4; charset=utf-8")


# --- Grafana alert webhook ---------------------------------------------------------------------


def _parse_time(v: str | None) -> datetime | None:
    if not v or v.startswith("0001-"):
        return None
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return None


def ingest_alerts(db: Session, payload: dict) -> dict:
    """Upsert firing alerts, delete resolved ones; record changes in the audit log and return
    the events to send. The caller commits."""
    slugs = {s.slug: s for s in db.scalars(select(Service))}
    counts = {"firing": 0, "resolved": 0, "unmatched": 0}
    events: list[Event] = []
    for a in (payload.get("alerts") or [])[:200]:
        if not isinstance(a, dict):
            continue
        labels = {str(k): str(v) for k, v in (a.get("labels") or {}).items()}
        notes = a.get("annotations") or {}
        fingerprint = str(a.get("fingerprint") or "")[:128] or "|".join(f"{k}={v}" for k, v in sorted(labels.items()))[:128]
        name = labels.get("alertname") or "Grafana alert"
        svc = slugs.get(labels.get("service", ""))
        if not svc:
            counts["unmatched"] += 1
        summary = str(notes.get("summary") or notes.get("description") or "")[:2000] or None
        existing = db.scalar(select(GrafanaAlert).where(GrafanaAlert.fingerprint == fingerprint))
        firing = a.get("status") != "resolved"
        changed = False
        if firing:
            counts["firing"] += 1
            if not existing:
                existing = GrafanaAlert(fingerprint=fingerprint)
                db.add(existing)
                changed = True
            existing.service_id = svc.id if svc else None
            existing.name, existing.summary, existing.labels = name[:255], summary, labels
            existing.severity = (labels.get("severity") or "")[:32] or None
            existing.url = str(a.get("generatorURL") or "")[:1024] or None
            existing.starts_at = _parse_time(a.get("startsAt"))
            existing.updated_at = datetime.now(UTC)
        else:
            counts["resolved"] += 1
            if existing:
                db.delete(existing)
                changed = True
        if not changed:
            continue
        state = "firing" if firing else "resolved"
        db.add(AuditLog(action=f"grafana.{state}", target=name[:255], service_id=svc.id if svc else None,
                        detail={"summary": summary, "labels": labels}))
        where = f" ({svc.name})" if svc else ""
        events.append(Event(
            kind="grafana",
            title=(f"{name} is firing" if firing else f"{name} resolved") + where,
            message=summary or ", ".join(f"{k}={v}" for k, v in labels.items() if k != "alertname"),
            severity="bad" if firing else "good",
            path=f"/services/{svc.slug}" if svc else None,
            data={"state": state, "labels": labels, "service": svc.slug if svc else None},
        ))
    return {"counts": counts, "events": events}


@router.post("/hooks/grafana/{token}")
async def grafana_webhook(token: str, request: Request):
    tokens = await run_in_threadpool(_tokens)
    if not _token_ok(token, tokens["webhook_token"]):
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    raw = await request.body()
    if len(raw) > 1_000_000:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE)
    try:
        payload = await request.json()
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "expected Grafana's webhook JSON") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "expected Grafana's webhook JSON")

    def _store():
        with SessionLocal() as db:
            result = ingest_alerts(db, payload)
            db.commit()
            return result

    def _store_and_check():
        result = _store()
        with SessionLocal() as db:
            result["quiet"] = hub_quiet(db)  # a hub-wide maintenance window holds alerts back
        return result

    result = await run_in_threadpool(_store_and_check)
    for event in [] if result["quiet"] else result["events"]:
        dispatch(event)
    return result["counts"]


def firing_alerts(db: Session, service_id: int) -> list[dict]:
    rows = db.scalars(select(GrafanaAlert).where(GrafanaAlert.service_id == service_id).order_by(GrafanaAlert.starts_at)).all()
    return [{"name": a.name, "summary": a.summary, "severity": a.severity, "url": a.url, "starts_at": a.starts_at} for a in rows]

