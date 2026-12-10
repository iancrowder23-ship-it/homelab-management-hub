"""Outgoing notifications: monitor alerts and security events.

A *channel* is one destination (an ntfy topic, a Discord webhook, an email address...).
Each channel subscribes to event kinds:

  monitor.down   a monitor went down (after its alert threshold)
  monitor.warn   a monitor is in warning (certificate / domain expiring, packet loss)
  monitor.up     a monitor recovered after a down/warn alert
  security       sign-in lockouts, recovery-key views, key rotation, restores, new admins
  proxmox        power actions and backups started from the hub
  grafana        Grafana alerts posted to the hub's webhook, firing and resolved

Delivery runs on a small thread pool so a slow SMTP server or webhook never blocks a
request or the monitor scheduler. Every send records ``last_sent_at`` / ``last_error`` on
the channel so the settings page can show whether it works.
"""

from __future__ import annotations

import json
import logging
import smtplib
import ssl
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.message import EmailMessage

import httpx
from sqlalchemy import select

from .crypto import decrypt_json
from .db import SessionLocal
from .models import AppSetting, NotificationChannel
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
}
DEFAULT_EVENTS = ["monitor.down", "monitor.warn", "monitor.up", "security"]


@dataclass
class Event:
    kind: str  # one of EVENT_KINDS
    title: str
    message: str
    severity: str = "info"  # bad | warn | good | info
    path: str | None = None  # hub path to link to, e.g. /status or /services/<slug>
    data: dict = field(default_factory=dict)


@dataclass
class ChannelType:
    key: str
    name: str
    fields: list[FieldDef]
    description: str = ""

    def meta(self) -> dict:
        from dataclasses import asdict

        return {"key": self.key, "name": self.name, "description": self.description, "fields": [asdict(f) for f in self.fields]}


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
        raise NotifyError(f"HTTP {r.status_code}: {r.text[:200]}")


def send(type_key: str, cfg: dict, event: Event, base_url: str = "") -> None:
    """Deliver one event to one channel. Raises on failure."""
    link = _link(event, base_url)
    text = f"{event.message}\n{link}" if link else event.message
    emoji = {"bad": "🔴", "warn": "🟠", "good": "🟢"}.get(event.severity, "ℹ️")

    if type_key == "email":
        _send_email(cfg, event, text)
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


def channel_config(ch: NotificationChannel) -> dict:
    return {**(ch.config or {}), **(decrypt_json(ch.secret_config_enc, PURPOSE, {}) or {})}


# Failed sends per channel name since the process started, for /api/metrics
# (hub_notifications_failed_total). Prometheus copes with counters that reset on restart.
FAILED: dict[str, int] = {}


def deliver(channel_id: int, event: Event) -> str | None:
    """Send to one channel and record the outcome. Returns the error, if any."""
    with SessionLocal() as db:
        ch = db.get(NotificationChannel, channel_id)
        if not ch:
            return "channel not found"
        type_key, cfg, name = ch.type, channel_config(ch), ch.name
    error = None
    try:
        send(type_key, cfg, event, hub_base_url())
    except Exception as exc:  # noqa: BLE001 - any failure is reported on the channel
        error = f"{exc.__class__.__name__}: {exc}"[:500]
        log.warning("notification to channel %s failed: %s", channel_id, error)
        FAILED[name] = FAILED.get(name, 0) + 1
    with SessionLocal() as db:
        ch = db.get(NotificationChannel, channel_id)
        if ch:
            ch.last_error = error
            if not error:
                ch.last_sent_at = datetime.now(UTC)
            db.commit()
    return error


_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="notify")


def _fan_out(event: Event) -> None:
    with SessionLocal() as db:
        ids = [
            ch.id
            for ch in db.scalars(select(NotificationChannel).where(NotificationChannel.enabled))
            if event.kind in (ch.events or [])
        ]
    for cid in ids:
        deliver(cid, event)


def dispatch(event: Event) -> None:
    """Queue an event for every enabled channel subscribed to its kind. Never raises."""
    try:
        _pool.submit(_fan_out, event)
    except RuntimeError:  # pool shut down during exit
        pass
