"""Outgoing notifications: monitor alerts and security events.

A *channel* is one destination (an ntfy topic, a Discord webhook, an email address...).
Each channel subscribes to event kinds:

  monitor.down   a monitor went down (after its alert threshold)
  monitor.warn   a monitor is in warning (certificate / domain expiring, packet loss)
  monitor.up     a monitor recovered after a down/warn alert
  security       sign-in lockouts, recovery-key views, key rotation, restores, new admins
  proxmox        power actions and backups started from the hub
  grafana        Grafana alerts posted to the hub's webhook, firing and resolved
  incident       an incident opened or resolved (app/incidents.py)
  health         backups missing or failed, disk and pool problems, updates, warranties (app/health.py)

Delivery runs on a small thread pool so a slow SMTP server or webhook never blocks a
request or the monitor scheduler. Every send records ``last_sent_at`` / ``last_error`` on
the channel, and a row in ``notification_deliveries`` (the last 50 per channel), so the
settings page can show whether it works. A failed send is retried three times with back-off;
the retry time and the event are on the delivery row, so a restart picks them up again.

Per channel: ``service_ids`` keeps only events about those services; ``quiet`` hours hold
events (optionally except "down" alerts) and send one summary when they end; ``digest`` holds
everything and sends one summary a day. Held events wait in ``notification_queue``.
Personal channels (``owner_id`` set) only get the kinds their owner's role may see
(ROLE_KINDS), and are the only place "webpush" (the installed app) channels live.

While a hub-wide maintenance window is on, monitor and Grafana alerts are not sent at all
(see app/maintenance.py); security and Proxmox events still are.
"""

from __future__ import annotations

import contextlib
import json
import logging
import re
import smtplib
import ssl
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime, timedelta
from datetime import time as dtime
from email.message import EmailMessage
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from sqlalchemy import delete, select, update

from .crypto import decrypt_json
from .db import SessionLocal
from .models import AppSetting, NotificationChannel, NotificationDelivery, NotificationQueue, User
from .widgets.registry import FieldDef

log = logging.getLogger("hub.notify")

PURPOSE = "notification"
EVENT_KINDS = {
    "monitor.down": "Monitor down",
    "monitor.warn": "Monitor warning",
    "monitor.up": "Monitor recovered",
    "security": "Security events",
    "proxmox": "Proxmox actions",
    "grafana": "Grafana alerts",
    "incident": "Incidents",
    "health": "Backups, disks and updates",
}
DEFAULT_EVENTS = ["monitor.down", "monitor.warn", "monitor.up", "security"]
# What a personal channel may receive, by its owner's role.
ROLE_KINDS = {
    "viewer": {"monitor.down", "monitor.warn", "monitor.up", "incident"},
    "editor": {"monitor.down", "monitor.warn", "monitor.up", "incident", "proxmox", "grafana", "health"},
    "admin": set(EVENT_KINDS),
}


@dataclass
class Event:
    kind: str  # one of EVENT_KINDS
    title: str
    message: str
    severity: str = "info"  # bad | warn | good | info
    path: str | None = None  # hub path to link to, e.g. /status or /services/<slug>
    data: dict = field(default_factory=dict)  # data["service_id"] lets channels filter by service

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> Event:
        return cls(d.get("kind", "info"), d.get("title", ""), d.get("message", ""), d.get("severity", "info"), d.get("path"),
                   d.get("data") or {})


@dataclass
class ChannelType:
    key: str
    name: str
    fields: list[FieldDef]
    description: str = ""
    personal_only: bool = False  # made by a browser for its own user (web push)

    def meta(self) -> dict:
        return {"key": self.key, "name": self.name, "description": self.description, "fields": [asdict(f) for f in self.fields],
                "personal_only": self.personal_only}


TYPES: dict[str, ChannelType] = {
    t.key: t
    for t in [
        ChannelType(
            "ntfy", "ntfy",
            [
                FieldDef("url", "Server URL", kind="url", placeholder="http://ntfy.lan"),
                FieldDef("topic", "Topic", placeholder="homelab"),
                FieldDef("token", "Access token", secret=True, required=False),
            ],
            "Push to your phone through a self-hosted ntfy server.",
        ),
        ChannelType(
            "gotify", "Gotify",
            [FieldDef("url", "Server URL", kind="url", placeholder="http://gotify.lan"), FieldDef("token", "App token", secret=True)],
        ),
        ChannelType(
            "discord", "Discord",
            [FieldDef("webhook_url", "Webhook URL", secret=True, kind="url", help="Channel settings → Integrations → Webhooks")],
        ),
        ChannelType(
            "slack", "Slack / Mattermost",
            [FieldDef("webhook_url", "Incoming webhook URL", secret=True, kind="url")],
            "Any Slack-compatible incoming webhook (Mattermost, Rocket.Chat...).",
        ),
        ChannelType(
            "telegram", "Telegram",
            [FieldDef("bot_token", "Bot token", secret=True, help="From @BotFather"), FieldDef("chat_id", "Chat ID")],
        ),
        ChannelType(
            "webhook", "Webhook (JSON)",
            [
                FieldDef("url", "URL", kind="url"),
                FieldDef("headers", "Headers (JSON)", secret=True, required=False, kind="json", placeholder='{"Authorization": "Bearer ..."}'),
            ],
            'POSTs {"event", "title", "message", "severity", "url", "data", "time"} as JSON. Use it to drive automations '
            "(Home Assistant, n8n, Node-RED...).",
        ),
        ChannelType(
            "email", "Email (SMTP)",
            [
                FieldDef("host", "SMTP host"),
                FieldDef("port", "Port", kind="number", required=False, placeholder="587"),
                FieldDef("security", "Security", required=False, placeholder="starttls", help="starttls, ssl or none"),
                FieldDef("username", "Username", required=False),
                FieldDef("password", "Password", secret=True, required=False),
                FieldDef("from_addr", "From", placeholder="hub@example.com"),
                FieldDef("to_addr", "To", placeholder="you@example.com"),
            ],
        ),
        ChannelType(
            "webpush", "This device (app notifications)",
            [FieldDef("subscription", "Browser subscription", secret=True, kind="json")],
            "Notifications from the installed hub app on this phone or computer. Needs HTTPS (tailscale serve).",
            personal_only=True,
        ),
    ]
}


class NotifyError(Exception):
    pass


def secret_field_names(type_key: str) -> set[str]:
    t = TYPES.get(type_key)
    return {f.name for f in t.fields if f.secret} if t else set()


def hub_base_url() -> str:
    with SessionLocal() as db:
        row = db.get(AppSetting, "notifications")
        return ((row.value or {}).get("base_url") or "").rstrip("/") if row else ""


def _link(event: Event, base: str) -> str | None:
    return f"{base}{event.path}" if base and event.path else None


def _check(r: httpx.Response) -> None:
    if r.status_code >= 400:
        # Error pages are often HTML; keep the words, drop the markup.
        body = " ".join(re.sub(r"<[^>]+>", " ", r.text).split())
        raise NotifyError(f"HTTP {r.status_code}: {body[:200]}")


def send(type_key: str, cfg: dict, event: Event, base_url: str = "") -> None:
    """Deliver one event to one channel. Raises on failure."""
    link = _link(event, base_url)
    text = f"{event.message}\n{link}" if link else event.message
    emoji = {"bad": "🔴", "warn": "🟠", "good": "🟢"}.get(event.severity, "ℹ️")

    if type_key == "email":
        _send_email(cfg, event, text)
        return
    if type_key == "webpush":
        _send_push(cfg, event, link)
        return

    with httpx.Client(timeout=10, follow_redirects=True) as c:
        if type_key == "ntfy":
            headers = {
                "Title": event.title.encode("utf-8").decode("latin-1", "replace"),
                "Priority": {"bad": "high", "warn": "default", "good": "default"}.get(event.severity, "low"),
                "Tags": {"bad": "red_circle", "warn": "warning", "good": "green_circle"}.get(event.severity, "information_source"),
            }
            if link:
                headers["Click"] = link
            if cfg.get("token"):
                headers["Authorization"] = f"Bearer {cfg['token']}"
            _check(c.post(f"{cfg['url'].rstrip('/')}/{cfg['topic']}", content=event.message.encode(), headers=headers))
        elif type_key == "gotify":
            priority = {"bad": 8, "warn": 5, "good": 4}.get(event.severity, 2)
            _check(c.post(f"{cfg['url'].rstrip('/')}/message", params={"token": cfg["token"]},
                          json={"title": event.title, "message": text, "priority": priority}))
        elif type_key == "discord":
            color = {"bad": 0xFF453A, "warn": 0xFF9F0A, "good": 0x30D158}.get(event.severity, 0x0A84FF)
            embed = {"title": event.title, "description": event.message, "color": color}
            if link:
                embed["url"] = link
            _check(c.post(cfg["webhook_url"], json={"embeds": [embed]}))
        elif type_key == "slack":
            _check(c.post(cfg["webhook_url"], json={"text": f"{emoji} *{event.title}*\n{text}"}))
        elif type_key == "telegram":
            _check(c.post(f"https://api.telegram.org/bot{cfg['bot_token']}/sendMessage",
                          json={"chat_id": cfg["chat_id"], "text": f"{emoji} {event.title}\n{text}", "disable_web_page_preview": True}))
        elif type_key == "webhook":
            headers = cfg.get("headers") or {}
            if isinstance(headers, str):
                headers = json.loads(headers or "{}")
            payload = {
                "event": event.kind, "title": event.title, "message": event.message, "severity": event.severity,
                "url": link, "data": event.data, "time": datetime.now(UTC).isoformat(),
            }
            _check(c.post(cfg["url"], json=payload, headers=headers))
        else:
            raise NotifyError(f"unknown channel type {type_key!r}")


def _send_email(cfg: dict, event: Event, text: str) -> None:
    msg = EmailMessage()
    msg["Subject"] = f"[Homelab Hub] {event.title}"
    msg["From"] = cfg["from_addr"]
    msg["To"] = cfg["to_addr"]
    msg.set_content(text)
    security = (cfg.get("security") or "starttls").lower()
    port = int(cfg.get("port") or (465 if security == "ssl" else 587 if security == "starttls" else 25))
    ctx = ssl.create_default_context()
    if security == "ssl":
        smtp: smtplib.SMTP = smtplib.SMTP_SSL(cfg["host"], port, timeout=15, context=ctx)
    else:
        smtp = smtplib.SMTP(cfg["host"], port, timeout=15)
    with smtp:
        if security == "starttls":
            smtp.starttls(context=ctx)
        if cfg.get("username"):
            smtp.login(cfg["username"], cfg.get("password") or "")
        smtp.send_message(msg)


def _send_push(cfg: dict, event: Event, link: str | None) -> None:
    from . import webpush

    sub = cfg.get("subscription")
    if isinstance(sub, str):
        sub = json.loads(sub or "{}")
    with SessionLocal() as db:
        key, public = webpush.vapid_keys(db)
    base = hub_base_url()
    subject = base if base.startswith("https://") else "mailto:homelab-hub@example.com"
    message = {"title": event.title, "body": event.message, "url": event.path or "/", "tag": event.kind,
               "severity": event.severity}
    try:
        webpush.send(sub or {}, message, key, public, subject, "high" if event.severity == "bad" else "normal")
    except webpush.PushError as exc:
        raise NotifyError(str(exc)) from exc


def channel_config(ch: NotificationChannel) -> dict:
    return {**(ch.config or {}), **(decrypt_json(ch.secret_config_enc, PURPOSE, {}) or {})}


# Failed sends per channel name since the process started, for /api/metrics
# (hub_notifications_failed_total). Counted once per event, after the last retry. Prometheus
# copes with counters that reset on restart.
FAILED: dict[str, int] = {}

# Seconds to wait before the 2nd, 3rd and 4th attempt. The next attempt's time and the event are
# stored on the delivery row, and process_due() (called by the monitor runner) sends them.
RETRY_DELAYS = (10, 60, 300)
LOG_KEEP = 50  # deliveries kept per channel


def _attempt(channel_id: int, event: Event) -> str | None:
    """Send once and record the outcome on the channel. Returns the error, if any."""
    with SessionLocal() as db:
        ch = db.get(NotificationChannel, channel_id)
        if not ch:
            return "channel not found"
        type_key, cfg = ch.type, channel_config(ch)
    error = None
    try:
        send(type_key, cfg, event, hub_base_url())
    except Exception as exc:  # noqa: BLE001 - any failure is reported on the channel
        error = f"{exc.__class__.__name__}: {exc}"[:500]
        log.warning("notification to channel %s failed: %s", channel_id, error)
    with SessionLocal() as db:
        ch = db.get(NotificationChannel, channel_id)
        if ch:
            ch.last_error = error
            if not error:
                ch.last_sent_at = datetime.now(UTC)
            db.commit()
    return error


def _record(channel_id: int, event: Event, delivery_id: int | None, attempts: int, error: str | None, final: bool) -> int | None:
    """Create or update the delivery log row; prune the channel's log to LOG_KEEP rows. While
    retries are due the row keeps the event and the next attempt's time."""
    with SessionLocal() as db:
        if not db.get(NotificationChannel, channel_id):
            return None
        row = db.get(NotificationDelivery, delivery_id) if delivery_id else None
        if not row:
            row = NotificationDelivery(channel_id=channel_id, event=event.kind[:32], title=event.title[:255])
            db.add(row)
        row.attempts, row.error, row.ok = attempts, error, error is None
        if final:
            row.finished_at = datetime.now(UTC)
            row.payload, row.next_attempt_at = None, None
        else:
            row.payload = event.to_dict()
            row.next_attempt_at = datetime.now(UTC) + timedelta(seconds=RETRY_DELAYS[min(attempts, len(RETRY_DELAYS)) - 1])
        db.flush()
        keep = select(NotificationDelivery.id).where(NotificationDelivery.channel_id == channel_id) \
            .order_by(NotificationDelivery.id.desc()).limit(LOG_KEEP)
        db.execute(delete(NotificationDelivery).where(NotificationDelivery.channel_id == channel_id,
                                                      NotificationDelivery.id.not_in(keep.scalar_subquery())))
        db.commit()
        return row.id


def _failed_for_good(channel_id: int) -> None:
    with SessionLocal() as db:
        ch = db.get(NotificationChannel, channel_id)
        if ch:
            FAILED[ch.name] = FAILED.get(ch.name, 0) + 1


def deliver(channel_id: int, event: Event, retry: bool = True) -> str | None:
    """Send to one channel now and log it. A failure is retried later (see RETRY_DELAYS) unless
    ``retry`` is false. Returns the first attempt's error, if any."""
    error = _attempt(channel_id, event)
    if error == "channel not found":
        return error
    final = error is None or not retry
    _record(channel_id, event, None, 1, error, final)
    if error and final:
        _failed_for_good(channel_id)
    return error


def _retry(delivery_id: int) -> None:
    with SessionLocal() as db:
        row = db.get(NotificationDelivery, delivery_id)
        if not row or row.finished_at or not row.payload:
            return
        channel_id, event, attempt = row.channel_id, Event.from_dict(row.payload), row.attempts + 1
    error = _attempt(channel_id, event)
    if error == "channel not found":
        return
    final = error is None or attempt > len(RETRY_DELAYS)
    if _record(channel_id, event, delivery_id, attempt, error, final) is None:
        return
    if error and final:
        _failed_for_good(channel_id)


_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="notify")


# --- routing: filters, quiet hours and digests ----------------------------------------------


def _zone(name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo(name or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


def _hm(v: str | None, default: str) -> dtime:
    try:
        h, m = (v or default).split(":")
        return dtime(int(h) % 24, int(m) % 60)
    except ValueError:
        h, m = default.split(":")
        return dtime(int(h), int(m))


def in_quiet_hours(quiet: dict | None, now: datetime | None = None) -> bool:
    q = quiet or {}
    if not q.get("enabled"):
        return False
    local = (now or datetime.now(UTC)).astimezone(_zone(q.get("timezone"))).time()
    start, end = _hm(q.get("start"), "22:00"), _hm(q.get("end"), "07:00")
    if start == end:
        return True
    return start <= local < end if start < end else (local >= start or local < end)


def allowed_kinds(ch: NotificationChannel, owner: User | None) -> set[str]:
    kinds = set(ch.events or [])
    if ch.owner_id:
        kinds &= ROLE_KINDS.get(owner.role if owner and owner.is_active else "", set())
    return kinds


def wants(ch: NotificationChannel, owner: User | None, event: Event) -> bool:
    if event.kind not in allowed_kinds(ch, owner):
        return False
    sid = (event.data or {}).get("service_id")
    return not (ch.service_ids and sid is not None and int(sid) not in {int(x) for x in ch.service_ids})


def _held(ch: NotificationChannel, event: Event, now: datetime) -> bool:
    if (ch.digest or {}).get("enabled"):
        return True
    if in_quiet_hours(ch.quiet, now):
        return not ((ch.quiet or {}).get("urgent", True) and event.kind == "monitor.down")
    return False


def _fan_out(event: Event) -> None:
    now = datetime.now(UTC)
    send_now: list[int] = []
    with SessionLocal() as db:
        owners = {u.id: u for u in db.scalars(select(User))}
        for ch in db.scalars(select(NotificationChannel).where(NotificationChannel.enabled)):
            if not wants(ch, owners.get(ch.owner_id) if ch.owner_id else None, event):
                continue
            if _held(ch, event, now):
                db.add(NotificationQueue(channel_id=ch.id, payload=event.to_dict()))
            else:
                send_now.append(ch.id)
        db.commit()
    for cid in send_now:
        deliver(cid, event)


def dispatch(event: Event) -> None:
    """Queue an event for every enabled channel subscribed to its kind. Never raises."""
    with contextlib.suppress(RuntimeError):  # pool shut down during exit
        _pool.submit(_fan_out, event)


def summary(events: list[Event], why: str) -> Event:
    worst = "bad" if any(e.severity == "bad" for e in events) else "warn" if any(e.severity == "warn" for e in events) else "info"
    lines = [f"• {e.title}" for e in events[:40]]
    if len(events) > 40:
        lines.append(f"…and {len(events) - 40} more")
    n = len(events)
    return Event("digest", f"{n} notification{'s' if n != 1 else ''} {why}", "\n".join(lines), worst, "/status",
                 {"count": n})


def _digest_due(ch: NotificationChannel, now: datetime) -> bool:
    d = ch.digest or {}
    local = now.astimezone(_zone(d.get("timezone")))
    hour = int(d.get("hour", 8)) % 24
    slot = local.replace(hour=hour, minute=0, second=0, microsecond=0)
    if local < slot:
        slot -= timedelta(days=1)
    last = d.get("last_sent")
    return not last or datetime.fromisoformat(last) < slot


def _flush_held(now: datetime) -> list[tuple[int, Event]]:
    """Channels whose held events are due: quiet hours over, or the digest hour reached."""
    out: list[tuple[int, Event]] = []
    with SessionLocal() as db:
        held_ids = set(db.scalars(select(NotificationQueue.channel_id).distinct()))
        for ch in db.scalars(select(NotificationChannel).where(NotificationChannel.id.in_(held_ids))):
            digest = (ch.digest or {}).get("enabled")
            if digest:
                if not _digest_due(ch, now):
                    continue
                why = "today"
            elif in_quiet_hours(ch.quiet, now):
                continue
            else:
                why = "during quiet hours"
            rows = list(db.scalars(select(NotificationQueue).where(NotificationQueue.channel_id == ch.id).order_by(NotificationQueue.id)))
            events = [Event.from_dict(r.payload) for r in rows]
            db.execute(delete(NotificationQueue).where(NotificationQueue.id.in_([r.id for r in rows])))
            if digest:
                ch.digest = {**(ch.digest or {}), "last_sent": now.isoformat()}
            if ch.enabled and events:
                out.append((ch.id, events[0] if len(events) == 1 else summary(events, why)))
        # A digest with nothing held still moves its slot, so an event right after the hour
        # waits for the next day instead of going out alone.
        for ch in db.scalars(select(NotificationChannel).where(NotificationChannel.id.not_in(held_ids))):
            if (ch.digest or {}).get("enabled") and _digest_due(ch, now):
                ch.digest = {**(ch.digest or {}), "last_sent": now.isoformat()}
        db.commit()
    return out


def process_due() -> None:
    """Called every monitor tick (in a thread): due retries, then held events that are due."""
    now = datetime.now(UTC)
    with SessionLocal() as db:
        # Claim them (next_attempt_at -> null) before handing them to the pool; _record sets the next one.
        due = list(db.scalars(update(NotificationDelivery).where(
            NotificationDelivery.finished_at.is_(None), NotificationDelivery.next_attempt_at.is_not(None),
            NotificationDelivery.next_attempt_at <= now).values(next_attempt_at=None).returning(NotificationDelivery.id)))
        db.commit()
    for delivery_id in due:
        with contextlib.suppress(RuntimeError):
            _pool.submit(_retry, delivery_id)
    for channel_id, event in _flush_held(now):
        with contextlib.suppress(RuntimeError):
            _pool.submit(deliver, channel_id, event)


def recover_on_start() -> None:
    """Retries that were claimed when the API stopped are due again; rows from before retries
    were stored (no event kept) can't be retried and are closed."""
    now = datetime.now(UTC)
    with SessionLocal() as db:
        db.execute(update(NotificationDelivery).where(NotificationDelivery.finished_at.is_(None), NotificationDelivery.payload.is_not(None),
                                                      NotificationDelivery.next_attempt_at.is_(None)).values(next_attempt_at=now))
        db.execute(update(NotificationDelivery).where(NotificationDelivery.finished_at.is_(None), NotificationDelivery.payload.is_(None))
                   .values(finished_at=now))
        db.commit()
