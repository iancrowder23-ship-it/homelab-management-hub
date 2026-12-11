"""Health checks and the background scheduler that runs them.

Types:
  http    GET (or config.method) a URL; up if status matches expected_status (default <400)
          and, if config.keyword is set, the body contains it.
  tcp     connect to host:port.
  tls     certificate expiry for host[:port]; warn under config.warn_days (default 14).
  domain  DNS resolves + registration expiry via RDAP (rdap.org); warn under warn_days (default 30).
  ping    ICMP echo (config.count packets, default 3); down if none answer, warn on any loss
          or when the average is above config.warn_ms.
  promql  a Prometheus instant query (the target; {{ip}}, {{slug}}… are filled from the
          service) through the Grafana connection; up when every series it returns is above
          config.above (default 0), down when one isn't or it returns nothing.
  cf_tunnel  a Cloudflare Tunnel (the target is its name or id) through the Cloudflare
          connection: up when healthy, warn when degraded, down when down or inactive.
  push    a heartbeat: something calls the monitor's URL (app/heartbeat.py); down when the
          check-in is overdue, otherwise whatever the last check-in said.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import random
import socket
import ssl
import struct
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse

import httpx
from sqlalchemy import delete, select

from . import cloudflare as cf
from . import heartbeat
from .automations import on_monitor_alert
from .automations import run_due as run_due_automations
from .backup_schedule import run_scheduled_backup_if_due
from .config import settings
from .db import SessionLocal
from .grafana import GrafanaError, fill, load_conn, prom_query, service_vars
from .health import tick as health_tick
from .maintenance import end_expired_hub_maintenance, quiet_scope
from .models import AuditLog, Monitor, MonitorResult, Service
from .notify import Event, dispatch
from .notify import process_due as process_notifications

log = logging.getLogger("hub.monitor")


@dataclass
class Snapshot:
    id: int
    type: str
    target: str
    timeout: int
    expected_status: int | None
    config: dict
    values: dict | None = None  # the service's template values, for promql


@dataclass
class Result:
    status: str  # up | down | warn
    latency_ms: int | None
    message: str | None


def _host_port(target: str, default_port: int) -> tuple[str, int]:
    if "://" in target:
        u = urlparse(target)
        return u.hostname or "", u.port or default_port
    if target.startswith("["):  # [ipv6]:port
        host, _, rest = target[1:].partition("]")
        return host, int(rest.lstrip(":") or default_port)
    host, sep, port = target.rpartition(":")
    if sep and port.isdigit() and ":" not in host:
        return host, int(port)
    return target, default_port


async def check_http(m: Snapshot) -> Result:
    cfg = m.config
    start = time.perf_counter()
    async with httpx.AsyncClient(timeout=m.timeout, verify=cfg.get("verify_tls", True), follow_redirects=True) as c:
        r = await c.request(cfg.get("method", "GET"), m.target)
    latency = int((time.perf_counter() - start) * 1000)
    ok = r.status_code == m.expected_status if m.expected_status else r.status_code < 400
    if not ok:
        return Result("down", latency, f"HTTP {r.status_code}")
    keyword = cfg.get("keyword")
    if keyword and keyword not in r.text:
        return Result("down", latency, f"keyword {keyword!r} not found")
    return Result("up", latency, f"HTTP {r.status_code}")


async def check_tcp(m: Snapshot) -> Result:
    host, port = _host_port(m.target, 80)
    start = time.perf_counter()
    _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), m.timeout)
    latency = int((time.perf_counter() - start) * 1000)
    writer.close()
    await writer.wait_closed()
    return Result("up", latency, f"connected to {host}:{port}")


async def check_tls(m: Snapshot) -> Result:
    host, port = _host_port(m.target, 443)
    ctx = ssl.create_default_context()
    start = time.perf_counter()
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port, ssl=ctx, server_hostname=host), m.timeout)
    except ssl.SSLCertVerificationError as exc:
        return Result("down", None, f"certificate invalid: {exc.verify_message}")
    latency = int((time.perf_counter() - start) * 1000)
    cert = writer.get_extra_info("peercert")
    writer.close()
    await writer.wait_closed()
    expires = datetime.fromtimestamp(ssl.cert_time_to_seconds(cert["notAfter"]), UTC)
    days = (expires - datetime.now(UTC)).days
    warn_days = int(m.config.get("warn_days", 14))
    status = "down" if days < 0 else "warn" if days < warn_days else "up"
    return Result(status, latency, f"certificate expires in {days} days ({expires:%Y-%m-%d})")


async def check_domain(m: Snapshot) -> Result:
    domain = _host_port(m.target, 0)[0].lower().strip(".")
    start = time.perf_counter()
    loop = asyncio.get_running_loop()
    try:
        await asyncio.wait_for(loop.getaddrinfo(domain, None, type=socket.SOCK_STREAM), m.timeout)
        dns_msg = "resolves"
    except (OSError, TimeoutError):
        dns_msg = "does not resolve"
    latency = int((time.perf_counter() - start) * 1000)

    async with httpx.AsyncClient(timeout=m.timeout, follow_redirects=True) as c:
        r = await c.get(f"https://rdap.org/domain/{domain}")
    if r.status_code != 200:
        return Result("warn" if dns_msg == "resolves" else "down", latency, f"{dns_msg}; RDAP lookup failed ({r.status_code})")
    expiry = next(
        (e.get("eventDate") for e in r.json().get("events", []) if e.get("eventAction") == "expiration"), None
    )
    if not expiry:
        return Result("up" if dns_msg == "resolves" else "down", latency, f"{dns_msg}; registry publishes no expiry")
    expires = datetime.fromisoformat(expiry.replace("Z", "+00:00"))
    days = (expires - datetime.now(UTC)).days
    warn_days = int(m.config.get("warn_days", 30))
    status = "down" if days < 0 or dns_msg != "resolves" else "warn" if days < warn_days else "up"
    return Result(status, latency, f"{dns_msg}; registration expires in {days} days ({expires:%Y-%m-%d})")


def _open_icmp(family: int) -> tuple[socket.socket, bool]:
    """An ICMP socket and whether it is raw. Unprivileged "ping sockets" (SOCK_DGRAM) need the
    process's group inside net.ipv4.ping_group_range, which Docker allows by default; raw
    sockets are the fallback when running as root."""
    proto = socket.IPPROTO_ICMP if family == socket.AF_INET else socket.IPPROTO_ICMPV6
    try:
        return socket.socket(family, socket.SOCK_DGRAM, proto), False
    except PermissionError:
        try:
            return socket.socket(family, socket.SOCK_RAW, proto), True
        except PermissionError as exc:
            raise PermissionError("ICMP not permitted here (allow it with net.ipv4.ping_group_range)") from exc


def _icmp_checksum(data: bytes) -> int:
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack(f"!{len(data) // 2}H", data))
    total = (total >> 16) + (total & 0xFFFF)
    total += total >> 16
    return ~total & 0xFFFF


async def _ping_once(loop, sock: socket.socket, raw: bool, family: int, addr: str, ident: int, seq: int, wait: float) -> float | None:
    echo_req, echo_rep = (8, 0) if family == socket.AF_INET else (128, 129)
    payload = struct.pack("!d", time.time()) + b"homelab-hub"
    header = struct.pack("!BBHHH", echo_req, 0, 0, ident, seq)
    if raw and family == socket.AF_INET:  # the kernel fills in checksums for ping sockets and ICMPv6
        header = struct.pack("!BBHHH", echo_req, 0, _icmp_checksum(header + payload), ident, seq)
    start = time.perf_counter()
    # Plain sendto: uvloop has no sock_sendto, and a single echo request never blocks.
    sock.sendto(header + payload, (addr, 0))
    deadline = start + wait
    while (left := deadline - time.perf_counter()) > 0:
        try:
            data = await asyncio.wait_for(loop.sock_recv(sock, 2048), left)
        except TimeoutError:
            return None
        if raw and family == socket.AF_INET:
            data = data[(data[0] & 0x0F) * 4 :]  # strip the IPv4 header
        if len(data) >= 8:
            rtype, _, _, rid, rseq = struct.unpack("!BBHHH", data[:8])
            # Ping sockets rewrite the identifier, so only raw sockets can match on it.
            if rtype == echo_rep and rseq == seq and (not raw or rid == ident):
                return (time.perf_counter() - start) * 1000
    return None


async def check_ping(m: Snapshot) -> Result:
    host = _host_port(m.target, 0)[0].strip("[]")
    count = max(1, min(int(m.config.get("count", 3)), 10))
    loop = asyncio.get_running_loop()
    infos = await asyncio.wait_for(loop.getaddrinfo(host, None, type=socket.SOCK_DGRAM), m.timeout)
    family, addr = infos[0][0], infos[0][4][0]
    sock, raw = _open_icmp(family)
    sock.setblocking(False)
    wait = max(1.0, min(3.0, m.timeout / count))
    times: list[float] = []
    try:
        for seq in range(1, count + 1):
            rtt = await _ping_once(loop, sock, raw, family, addr, (m.id * 7919) & 0xFFFF, seq, wait)
            if rtt is not None:
                times.append(rtt)
            if seq < count:
                await asyncio.sleep(0.2)
    finally:
        sock.close()
    if not times:
        return Result("down", None, f"no reply from {addr} ({count} sent)")
    avg = sum(times) / len(times)
    warn_ms = m.config.get("warn_ms")
    lost = count - len(times)
    status = "warn" if lost or (warn_ms and avg > float(warn_ms)) else "up"
    loss = f", {lost * 100 // count}% loss" if lost else ""
    return Result(status, round(avg), f"{len(times)}/{count} replies from {addr}, avg {avg:.1f} ms{loss}")


async def check_promql(m: Snapshot) -> Result:
    conn = await asyncio.to_thread(load_conn)
    if not conn:
        return Result("down", None, "Grafana is not connected (Settings → Integrations)")
    above = float(m.config.get("above", 0))
    start = time.perf_counter()
    try:
        series = await prom_query(conn, fill(m.target, m.values or {}))
    except GrafanaError as exc:
        return Result("down", None, str(exc)[:500])
    latency = int((time.perf_counter() - start) * 1000)
    if not series:
        return Result("down", latency, "the query returned no data")
    values = [v for _, v in series]
    low = min(values)
    shown = ", ".join(f"{v:g}" for v in values[:5]) + (f" (+{len(values) - 5} more)" if len(values) > 5 else "")
    if low > above:
        return Result("up", latency, f"{shown} (above {above:g})")
    return Result("down", latency, f"{shown} (needs to be above {above:g})")


async def check_cf_tunnel(m: Snapshot) -> Result:
    conn = await asyncio.to_thread(cf.load_conn)
    if not conn:
        return Result("down", None, "Cloudflare is not connected (Settings → Integrations)")
    start = time.perf_counter()
    try:
        tunnels = await cf.tunnels(conn)
    except cf.CloudflareError as exc:
        return Result("down", None, str(exc)[:500])
    latency = int((time.perf_counter() - start) * 1000)
    target = m.target.strip()
    t = next((t for t in tunnels if target in (t["id"], t["name"])), None)
    if not t:
        return Result("down", latency, f"no tunnel called {target}")
    n = len(t["connections"])
    where = ", ".join(sorted({c["colo"] for c in t["connections"] if c["colo"]})) or "no edge"
    msg = f"{t['status']}, {n} connection{'' if n == 1 else 's'} ({where})"
    status = {"healthy": "up", "degraded": "warn"}.get(t["status"], "down")
    return Result(status, latency, msg)


CHECKS = {
    "http": check_http, "tcp": check_tcp, "tls": check_tls, "domain": check_domain, "ping": check_ping,
    "promql": check_promql, "cf_tunnel": check_cf_tunnel, "push": None,
}


async def check_push(m: Snapshot) -> Result:
    v = m.values or {}
    last = v.get("last_push")
    due = heartbeat.deadline(last, datetime.fromisoformat(v["created_at"]), int(v.get("interval", 60)), m.config.get("grace_seconds"))
    if datetime.now(UTC) >= due:
        return Result("down", None, heartbeat.overdue_message(last))
    return Result(last.get("status", "up"), last.get("latency_ms"), last.get("message") or "checked in")


CHECKS["push"] = check_push


async def run_check(m: Snapshot) -> Result:
    fn = CHECKS.get(m.type)
    if not fn:
        return Result("down", None, f"unknown monitor type {m.type!r}")
    try:
        return await asyncio.wait_for(fn(m), m.timeout + 5)
    except TimeoutError:
        return Result("down", None, "timed out")
    except Exception as exc:  # noqa: BLE001 - every failure is a "down" with a message
        return Result("down", None, f"{exc.__class__.__name__}: {exc}"[:500])


def snapshot(m: Monitor) -> Snapshot:
    values = None
    if m.type == "promql":
        values = service_vars(m.service)
    elif m.type == "push":
        values = {"last_push": m.last_push, "created_at": m.created_at.isoformat(), "interval": m.interval_seconds}
    return Snapshot(m.id, m.type, m.target, m.timeout_seconds, m.expected_status, m.config or {}, values)


HISTORY_DAYS = 31  # 30-day uptime is worked out from monitor_results
DEFAULT_ALERT_AFTER = 2  # consecutive results before a state change is notified


def alert_for(m: Monitor, res: Result, hub_quiet: bool = False) -> Event | None:
    """Update the monitor's alert bookkeeping for a new result; return an event to send.

    A change is notified once the new status has been seen ``alert_after`` times in a row
    (monitor config, default 2), so a single dropped packet doesn't page anyone. ``up`` is
    only announced as a recovery after a down/warn alert. The first state a new monitor
    settles into is recorded silently unless it is a problem.

    While the monitor's service is in maintenance nothing changes and nothing is sent: the
    alert state stays where it was, so a service that is still broken when maintenance ends
    alerts then, and one that came back says nothing. ``hub_quiet`` (a hub-wide maintenance
    window, see app/maintenance.py) does the same for every monitor.
    """
    m.consecutive = (m.consecutive or 0) + 1 if res.status == m.status else 1
    cfg = m.config or {}
    threshold = max(1, int(cfg.get("alert_after", DEFAULT_ALERT_AFTER)))
    if hub_quiet or (m.service and m.service.in_maintenance):
        return None
    if res.status == m.alert_state or m.consecutive < threshold:
        return None
    previous, m.alert_state = m.alert_state, res.status
    if cfg.get("notify") is False or (res.status == "up" and previous in (None, "up")):
        return None
    where = f" ({m.service.name})" if m.service else ""
    titles = {"down": f"{m.name} is down", "warn": f"{m.name}: warning", "up": f"{m.name} recovered"}
    return Event(
        kind=f"monitor.{res.status}",
        title=titles[res.status] + where,
        message=f"{m.type.upper()} {m.target}: {res.message or res.status}",
        severity={"down": "bad", "warn": "warn", "up": "good"}[res.status],
        path=f"/services/{m.service.slug}" if m.service else "/status",
        data={"monitor_id": m.id, "name": m.name, "target": m.target, "status": res.status, "previous": previous,
              "latency_ms": res.latency_ms, "service_id": m.service_id},
    )


def save_result(monitor_id: int, res: Result) -> None:
    from .incidents import on_alert_change

    now = datetime.now(UTC)
    with SessionLocal() as db:
        m = db.get(Monitor, monitor_id)
        if not m:
            return
        before = m.alert_state
        service_id = m.service_id
        hub_quiet, quiet_services = quiet_scope(db)
        event = alert_for(m, res, hub_quiet or (service_id is not None and service_id in quiet_services))
        # Outages and recoveries go on the service's Activity tab. A new monitor settling into
        # "up" is not news.
        if m.alert_state != before and (before is not None or m.alert_state != "up"):
            db.add(AuditLog(action=f"monitor.{m.alert_state}", target=m.name, service_id=m.service_id,
                            detail={"monitor_id": m.id, "previous": before, "message": res.message}))
            if before is not None:
                on_alert_change(db, m, before, res.message)
        m.status, m.last_latency_ms, m.last_message, m.last_checked = res.status, res.latency_ms, res.message, now
        db.add(MonitorResult(monitor_id=monitor_id, checked_at=now, status=res.status, latency_ms=res.latency_ms, message=res.message))
        if random.random() < 0.02:  # occasional pruning keeps the history uptime needs
            db.execute(delete(MonitorResult).where(MonitorResult.checked_at < now - timedelta(days=HISTORY_DAYS)))
        db.commit()
    if event:
        dispatch(event)
        on_monitor_alert(monitor_id, service_id, event)


def end_expired_maintenance() -> None:
    """Switch maintenance off on services whose end time has passed, and say so in Activity."""
    now = datetime.now(UTC)
    with SessionLocal() as db:
        expired = db.scalars(
            select(Service).where(Service.maintenance_since.is_not(None), Service.maintenance_until <= now)
        ).all()
        for s in expired:
            db.add(AuditLog(action="service.maintenance_end", target=s.slug, service_id=s.id,
                            detail={"reason": s.maintenance_reason, "automatic": True}))
            s.maintenance_since = s.maintenance_until = s.maintenance_reason = None
        if expired:
            db.commit()


def _due() -> list[Snapshot]:
    now = datetime.now(UTC)
    with SessionLocal() as db:
        monitors = db.scalars(select(Monitor).where(Monitor.enabled)).all()
        out = []
        for m in monitors:
            interval_passed = m.last_checked is None or m.last_checked + timedelta(seconds=max(m.interval_seconds, 10)) <= now
            if m.type == "push":
                # Check-ins save their own results; the scheduler only marks an overdue one down.
                overdue = now >= heartbeat.deadline(m.last_push, m.created_at, m.interval_seconds, (m.config or {}).get("grace_seconds"))
                if overdue and (interval_passed or m.status != "down"):
                    out.append(snapshot(m))
            elif interval_passed:
                out.append(snapshot(m))
        return out


class MonitorRunner:
    def __init__(self) -> None:
        self._stop = asyncio.Event()
        self._inflight: set[int] = set()
        self._sem = asyncio.Semaphore(20)
        self._task: asyncio.Task | None = None
        self._backup: asyncio.Task | None = None
        self._automations: asyncio.Task | None = None
        self._health: asyncio.Task | None = None
        self._running: set[asyncio.Task] = set()  # strong refs so checks are not garbage-collected

    def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name="monitor-runner")

    async def stop(self) -> None:
        self._stop.set()
        if self._task:
            await self._task

    async def _one(self, m: Snapshot) -> None:
        async with self._sem:
            try:
                res = await run_check(m)
                await asyncio.to_thread(save_result, m.id, res)
            finally:
                self._inflight.discard(m.id)

    async def _loop(self) -> None:
        log.info("monitor runner started")
        while not self._stop.is_set():
            try:
                await asyncio.to_thread(end_expired_maintenance)
                await asyncio.to_thread(end_expired_hub_maintenance)
                await asyncio.to_thread(process_notifications)
                if not (self._health and not self._health.done()):  # app/health.py: slow, beside the checks
                    self._health = asyncio.create_task(health_tick())
                if not (self._backup and not self._backup.done()):  # a backup runs beside the checks
                    self._backup = asyncio.create_task(asyncio.to_thread(run_scheduled_backup_if_due))
                if not (self._automations and not self._automations.done()):
                    self._automations = asyncio.create_task(run_due_automations())
                for m in await asyncio.to_thread(_due):
                    if m.id not in self._inflight:
                        self._inflight.add(m.id)
                        task = asyncio.create_task(self._one(m))
                        self._running.add(task)
                        task.add_done_callback(self._running.discard)
            except Exception:  # noqa: BLE001 - keep the loop alive (e.g. DB restarting)
                log.exception("monitor tick failed")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop.wait(), settings.monitor_tick_seconds)
