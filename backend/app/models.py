"""Database models. Keep in step with alembic/versions/*."""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base

ROLES = ("viewer", "editor", "admin")


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    display_name: Mapped[str | None] = mapped_column(String(128))
    password_hash: Mapped[str] = mapped_column(String(255))
    # Encrypted with VAULT_KEY. While totp_enabled is false it holds a pending enrolment secret.
    totp_secret_enc: Mapped[str | None] = mapped_column(Text)
    totp_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # Last accepted TOTP time-step, so a code cannot be replayed.
    totp_last_counter: Mapped[int | None] = mapped_column(BigInteger)
    # False = an admin exempted this account: sign-in skips the code step and enrolment.
    # Admins always need 2FA, so it is only ever false for viewers and editors.
    totp_required: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    role: Mapped[str] = mapped_column(String(16), default="viewer", server_default="viewer")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    # Bumped on password change / 2FA reset to invalidate existing sessions.
    session_version: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    preferences: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ServiceGroup(Base):
    __tablename__ = "service_groups"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    icon: Mapped[str | None] = mapped_column(String(255))
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    collapsed: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    columns: Mapped[int] = mapped_column(Integer, default=4, server_default="4")

    services: Mapped[list[Service]] = relationship(back_populates="group", order_by="Service.position")


class ProxmoxConnection(Base):
    __tablename__ = "proxmox_connections"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    base_url: Mapped[str] = mapped_column(String(255))  # https://pve.lan:8006
    auth_mode: Mapped[str] = mapped_column(String(16), default="token")  # token | password
    token_id: Mapped[str | None] = mapped_column(String(255))  # user@realm!tokenname
    username: Mapped[str | None] = mapped_column(String(255))  # user@realm (password mode)
    secret_enc: Mapped[str] = mapped_column(Text)  # token secret or password, encrypted
    verify_tls: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # Command access for recipes (app/recipes.py): SSH to the node, which runs `pct exec`.
    # ssh_host None = the host from base_url. ssh_host_key is pinned on the first successful
    # connection (trust on first use) as "<type> <base64>"; clearing it re-pins.
    ssh_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    ssh_host: Mapped[str | None] = mapped_column(String(255))
    ssh_port: Mapped[int] = mapped_column(Integer, default=22, server_default="22")
    ssh_user: Mapped[str] = mapped_column(String(64), default="root", server_default="root")
    ssh_host_key: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class Service(Base):
    __tablename__ = "services"

    id: Mapped[int] = mapped_column(primary_key=True)
    group_id: Mapped[int | None] = mapped_column(ForeignKey("service_groups.id", ondelete="SET NULL"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    slug: Mapped[str] = mapped_column(String(160), unique=True, index=True)
    icon: Mapped[str | None] = mapped_column(String(512))
    # On: the hub picks the logo itself (app/logos.py) and may update it; off: chosen by hand.
    icon_auto: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    url: Mapped[str | None] = mapped_column(String(1024))
    description: Mapped[str | None] = mapped_column(Text)
    ip: Mapped[str | None] = mapped_column(String(255))
    notes: Mapped[str | None] = mapped_column(Text)
    tags: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    show_on_dashboard: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    # Optional link to the Proxmox guest that runs this service.
    proxmox_connection_id: Mapped[int | None] = mapped_column(
        ForeignKey("proxmox_connections.id", ondelete="SET NULL")
    )
    proxmox_node: Mapped[str | None] = mapped_column(String(128))
    proxmox_kind: Mapped[str | None] = mapped_column(String(8))  # lxc | qemu
    proxmox_vmid: Mapped[int | None] = mapped_column(Integer)
    # Site details (Phase 2). links: [{label, url, icon}], the first is the card's ↗ target and is
    # mirrored into `url`. ports: [{port, protocol, label}]. commands: [{label, command}].
    links: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    host: Mapped[str | None] = mapped_column(String(255))
    ports: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    commands: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    # Maintenance is on while maintenance_since is set; it ends by itself at maintenance_until.
    maintenance_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    maintenance_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    maintenance_reason: Mapped[str | None] = mapped_column(Text)
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    version: Mapped[str | None] = mapped_column(String(64))
    last_updated_on: Mapped[date | None] = mapped_column(Date)
    update_notes: Mapped[str | None] = mapped_column(Text)
    # Grafana dashboard for the Metrics tab (Phase 3): {"dashboard_uid", "dashboard_title",
    # "vars": {"instance": "{{ip}}:9100"}}. Empty when none is linked.
    grafana: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Wake-on-LAN (Phase 5): the machine's MAC address, and where to send the magic packet
    # (a broadcast address such as 192.168.1.255; 255.255.255.255 when empty).
    mac: Mapped[str | None] = mapped_column(String(17))
    wol_broadcast: Mapped[str | None] = mapped_column(String(255))
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    group: Mapped[ServiceGroup | None] = relationship(back_populates="services")
    docs: Mapped[list[Doc]] = relationship(back_populates="service", cascade="all, delete-orphan")
    vault_items: Mapped[list[VaultItem]] = relationship(back_populates="service", cascade="all, delete-orphan")
    widgets: Mapped[list[Widget]] = relationship(back_populates="service", cascade="all, delete-orphan")
    monitors: Mapped[list[Monitor]] = relationship(back_populates="service", cascade="all, delete-orphan")
    owner: Mapped[User | None] = relationship(foreign_keys=[owner_id])
    dependencies: Mapped[list[ServiceDependency]] = relationship(
        foreign_keys="ServiceDependency.service_id", cascade="all, delete-orphan"
    )

    @property
    def in_maintenance(self) -> bool:
        return self.maintenance_since is not None


class ServiceDependency(Base):
    """``service`` runs on / depends on ``depends_on``."""

    __tablename__ = "service_dependencies"

    service_id: Mapped[int] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), primary_key=True)
    depends_on_id: Mapped[int] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), primary_key=True, index=True)
    kind: Mapped[str] = mapped_column(String(16), default="depends_on", server_default="depends_on")  # runs_on | depends_on


class Passkey(Base):
    """A WebAuthn credential: an alternative to the TOTP code at sign-in (TOTP stays required)."""

    __tablename__ = "passkeys"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(64))
    credential_id: Mapped[str] = mapped_column(String(1024), unique=True)  # base64url
    public_key: Mapped[str] = mapped_column(Text)  # base64url COSE key; public, so not encrypted
    sign_count: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    transports: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Automation(Base):
    """A small, audited automation (Phase 5). ``kind``:

    guest_backup     on a schedule, vzdump a Proxmox guest. config {connection_id, node, kind,
                     vmid, storage, mode}; schedule {frequency, hour, weekday, timezone}
    recipe           on a schedule, run a recipe on guests. config {recipe_id, targets: [{connection_id,
                     node, kind, vmid}], tags: [...], snapshot, rollback_on_failure, start_stopped,
                     variables: {...}}; secret {variables} (the recipe's secret variables)
    monitor_webhook  when a monitor alerts (down/warn/recovered), POST JSON to a URL.
                     config {url, service_id?, monitor_id?, events: [...]};
                     secret {headers} (purpose "automation")
    """

    __tablename__ = "automations"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(32))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    schedule: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    secret_config_enc: Mapped[str | None] = mapped_column(Text)
    since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # schedule (re)set at
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_ok: Mapped[bool | None] = mapped_column(Boolean)
    last_message: Mapped[str | None] = mapped_column(Text)
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Recipe(Base):
    """A named list of steps run on a Proxmox guest (app/recipes.py). ``steps`` is a list of
    {name, where: guest|host|restart, run}; ``variables`` a list of {name, label, default, secret,
    help}. ``library_key`` marks a copy of a starter recipe (app/recipe_library.py)."""

    __tablename__ = "recipes"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    applies_to: Mapped[str] = mapped_column(String(8), default="any", server_default="any")  # any | lxc | qemu
    steps: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    variables: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    library_key: Mapped[str | None] = mapped_column(String(64))
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class RecipeRun(Base):
    """One recipe on one guest. Runs started together share ``batch``. ``status`` is queued |
    running | ok | failed | cancelled. ``log`` holds the output (secret values masked), capped."""

    __tablename__ = "recipe_runs"

    id: Mapped[int] = mapped_column(primary_key=True)
    batch: Mapped[str] = mapped_column(String(32), index=True)
    recipe_id: Mapped[int | None] = mapped_column(ForeignKey("recipes.id", ondelete="SET NULL"), index=True)
    recipe_name: Mapped[str] = mapped_column(String(128))
    automation_id: Mapped[int | None] = mapped_column(ForeignKey("automations.id", ondelete="SET NULL"))
    connection_id: Mapped[int] = mapped_column(Integer)
    node: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(8))
    vmid: Mapped[int] = mapped_column(Integer)
    guest_name: Mapped[str] = mapped_column(String(255), default="", server_default="")
    trigger: Mapped[str] = mapped_column(String(16), default="manual", server_default="manual")
    status: Mapped[str] = mapped_column(String(16), default="queued", server_default="queued")
    step: Mapped[int] = mapped_column(Integer, default=0, server_default="0")  # steps finished
    step_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    message: Mapped[str] = mapped_column(Text, default="", server_default="")
    snapshot: Mapped[str | None] = mapped_column(String(64))
    rolled_back: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    log: Mapped[str] = mapped_column(Text, default="", server_default="")
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    __table_args__ = (Index("ix_recipe_runs_guest", "connection_id", "vmid", "id"),)


class Bookmark(Base):
    """A quick link that isn't a service (Phase 5), shown under the services and in search.
    Bookmarks are grouped by ``category``; categories are ordered by their first bookmark."""

    __tablename__ = "bookmarks"

    id: Mapped[int] = mapped_column(primary_key=True)
    category: Mapped[str] = mapped_column(String(128), default="Bookmarks", server_default="Bookmarks")
    name: Mapped[str] = mapped_column(String(128))
    url: Mapped[str] = mapped_column(String(1024))
    icon: Mapped[str | None] = mapped_column(String(512))
    abbr: Mapped[str | None] = mapped_column(String(4))
    description: Mapped[str | None] = mapped_column(Text)
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Doc(Base):
    __tablename__ = "docs"

    id: Mapped[int] = mapped_column(primary_key=True)
    # The service the doc was written for; null for a library doc that only reaches services
    # through its tags. A service's Docs tab shows its own docs plus every doc sharing a tag.
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), index=True)
    title: Mapped[str] = mapped_column(String(255))
    content: Mapped[str] = mapped_column(Text, default="", server_default="")
    tags: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    updated_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))

    service: Mapped[Service | None] = relationship(back_populates="docs")


class DocVaultLink(Base):
    """A vault item linked to a doc (the logins a runbook needs). Shown to editors only."""

    __tablename__ = "doc_vault_links"

    doc_id: Mapped[int] = mapped_column(ForeignKey("docs.id", ondelete="CASCADE"), primary_key=True)
    vault_item_id: Mapped[int] = mapped_column(ForeignKey("vault_items.id", ondelete="CASCADE"), primary_key=True, index=True)


class DocVersion(Base):
    """A doc as it was before an edit (Phase 5). The newest 50 per doc are kept."""

    __tablename__ = "doc_versions"
    __table_args__ = (Index("ix_doc_versions_doc", "doc_id", "id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    doc_id: Mapped[int] = mapped_column(ForeignKey("docs.id", ondelete="CASCADE"))
    title: Mapped[str] = mapped_column(String(255))
    content: Mapped[str] = mapped_column(Text, default="", server_default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class DocAttachment(Base):
    """A file attached to a doc (compose file, config...), stored in the database."""

    __tablename__ = "doc_attachments"

    id: Mapped[int] = mapped_column(primary_key=True)
    doc_id: Mapped[int] = mapped_column(ForeignKey("docs.id", ondelete="CASCADE"), index=True)
    filename: Mapped[str] = mapped_column(String(255))
    content_type: Mapped[str] = mapped_column(String(128), default="application/octet-stream")
    size: Mapped[int] = mapped_column(Integer)
    data: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))


class VaultItem(Base):
    __tablename__ = "vault_items"

    id: Mapped[int] = mapped_column(primary_key=True)
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), index=True)
    type: Mapped[str] = mapped_column(String(16))  # password | totp | note
    name: Mapped[str] = mapped_column(String(255))
    # Encrypted JSON: {"username": ..., "secret": ..., "url": ..., "notes": ...}
    encrypted_value: Mapped[str] = mapped_column(Text)
    # Like a doc's tags: the item also shows on the Vault tab of every service with one of them.
    tags: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    # Shown (name and username only) on the service's Overview, with a copy button.
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    service: Mapped[Service | None] = relationship(back_populates="vault_items")


class Widget(Base):
    __tablename__ = "widgets"

    id: Mapped[int] = mapped_column(primary_key=True)
    # Null for dashboard-level ("info") widgets.
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), index=True)
    type: Mapped[str] = mapped_column(String(64))  # key from app.widgets.registry
    title: Mapped[str | None] = mapped_column(String(128))
    area: Mapped[str] = mapped_column(String(16), default="card", server_default="card")  # card | header
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Fields the widget type marks as secret (API keys...), encrypted JSON.
    secret_config_enc: Mapped[str | None] = mapped_column(Text)
    position: Mapped[int] = mapped_column(Integer, default=0, server_default="0")

    service: Mapped[Service | None] = relationship(back_populates="widgets")


class Monitor(Base):
    __tablename__ = "monitors"

    id: Mapped[int] = mapped_column(primary_key=True)
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    type: Mapped[str] = mapped_column(String(16))  # http | tcp | tls | domain | ping | promql | cf_tunnel
    target: Mapped[str] = mapped_column(String(1024))
    interval_seconds: Mapped[int] = mapped_column(Integer, default=60, server_default="60")
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=10, server_default="10")
    expected_status: Mapped[int | None] = mapped_column(Integer)
    # Extra per-type options: method, keyword, verify_tls, warn_days...
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    status: Mapped[str] = mapped_column(String(16), default="unknown", server_default="unknown")  # up|down|warn|unknown
    last_checked: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_latency_ms: Mapped[int | None] = mapped_column(Integer)
    last_message: Mapped[str | None] = mapped_column(Text)
    # Alerting: results in a row with the current status, and the status last notified
    # (None until the first state is established). See monitoring.save_result.
    consecutive: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    alert_state: Mapped[str | None] = mapped_column(String(16))
    # Heartbeat ("push") monitors: the last check-in, {at, status, message}. See app/heartbeat.py.
    last_push: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    service: Mapped[Service | None] = relationship(back_populates="monitors")


class MonitorResult(Base):
    __tablename__ = "monitor_results"
    __table_args__ = (Index("ix_monitor_results_monitor_time", "monitor_id", "checked_at"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    monitor_id: Mapped[int] = mapped_column(ForeignKey("monitors.id", ondelete="CASCADE"))
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    status: Mapped[str] = mapped_column(String(16))
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    message: Mapped[str | None] = mapped_column(Text)


class NotificationChannel(Base):
    """Where alerts go (ntfy, Discord, email...). See app/notify.py for the types."""

    __tablename__ = "notification_channels"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    type: Mapped[str] = mapped_column(String(32))
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Fields the channel type marks as secret (tokens, webhook URLs, SMTP password), encrypted JSON.
    secret_config_enc: Mapped[str | None] = mapped_column(Text)
    # Event kinds this channel receives, e.g. ["monitor.down", "monitor.up", "security"].
    events: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    # A personal channel (Settings → Account → My notifications) belongs to one user and only
    # gets the events that user may see. Null: a hub channel, managed by admins.
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    # Only events about these services (monitor alerts, incidents); empty = every service.
    service_ids: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    # Quiet hours {enabled, start "22:00", end "07:00", timezone, urgent}: events are held and
    # sent as one summary when they end; with urgent on, "down" alerts still go out at once.
    quiet: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Daily digest {enabled, hour, timezone}: everything is held and sent once a day.
    digest: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    last_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class NotificationQueue(Base):
    """An event held back for a channel's quiet hours or daily digest (app/notify.py)."""

    __tablename__ = "notification_queue"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    channel_id: Mapped[int] = mapped_column(ForeignKey("notification_channels.id", ondelete="CASCADE"), index=True)
    payload: Mapped[dict] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class NotificationDelivery(Base):
    """One event sent (or being retried) to one channel. The last 50 per channel are kept, for
    the delivery log in Settings. ``finished_at`` is null while retries are still pending."""

    __tablename__ = "notification_deliveries"
    __table_args__ = (Index("ix_notification_deliveries_channel", "channel_id", "id"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    channel_id: Mapped[int] = mapped_column(ForeignKey("notification_channels.id", ondelete="CASCADE"))
    event: Mapped[str] = mapped_column(String(32))
    title: Mapped[str] = mapped_column(String(255))
    ok: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    attempts: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    error: Mapped[str | None] = mapped_column(Text)
    # The event, and when to try again while retries are pending, so a restart resumes them.
    payload: Mapped[dict | None] = mapped_column(JSONB)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Integration(Base):
    """An outside system the hub talks to, one row per type (Phase 3):

    grafana       url, config {mode, browser_url, prometheus_url, verify_tls, admin_as_editor,
                  metrics_dashboards}, secret {token}
    hub_metrics   no url; secret {scrape_token, webhook_token}, generated on first use
    cloudflare    no url; config {account_id, zone_ids}, secret {token} (purpose "cloudflare",
                  not "integration"; see app/cloudflare.py)
    ssh           the hub's own SSH key for recipes. config {public_key}, secret {private_key};
                  made on first use (app/ssh.py)
    """

    __tablename__ = "integrations"

    id: Mapped[int] = mapped_column(primary_key=True)
    type: Mapped[str] = mapped_column(String(32), unique=True)
    url: Mapped[str | None] = mapped_column(String(1024))
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    # Encrypted JSON (purpose "integration"; "cloudflare" for the Cloudflare row).
    secret_config_enc: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class GrafanaAlert(Base):
    """A Grafana alert that is firing now, posted to the hub's webhook. Resolved alerts are
    deleted; their history is in the audit log (and so in the service's Activity)."""

    __tablename__ = "grafana_alerts"

    id: Mapped[int] = mapped_column(primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(128), unique=True)
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    summary: Mapped[str | None] = mapped_column(Text)
    severity: Mapped[str | None] = mapped_column(String(32))
    labels: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    url: Mapped[str | None] = mapped_column(String(1024))
    starts_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class IconCache(Base):
    """Logo files the API fetched: dashboard-icons logos ("di:svg/plex.svg") and services' own
    favicons ("site:<sha256 prefix>"), so browsers never need internet access for logos."""

    __tablename__ = "icon_cache"

    key: Mapped[str] = mapped_column(String(160), primary_key=True)
    content_type: Mapped[str] = mapped_column(String(64))
    data: Mapped[bytes] = mapped_column(LargeBinary)
    source_url: Mapped[str | None] = mapped_column(String(1024))
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Background(Base):
    """A background image someone uploaded. "hub" images (added by admins) can be picked by
    everyone; "personal" ones only by the user who uploaded them. The browser downscales and
    analyses the image before upload, so `meta` holds its average brightness, main colour and
    suggested focal point for the smart fit."""

    __tablename__ = "backgrounds"

    id: Mapped[int] = mapped_column(primary_key=True)
    scope: Mapped[str] = mapped_column(String(16))  # hub | personal
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(120))
    content_type: Mapped[str] = mapped_column(String(32))
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    size: Mapped[int] = mapped_column(Integer)
    data: Mapped[bytes] = mapped_column(LargeBinary)
    thumb: Mapped[bytes | None] = mapped_column(LargeBinary)
    thumb_type: Mapped[str | None] = mapped_column(String(32))
    meta: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class AppSetting(Base):
    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")


class AuditLog(Base):
    __tablename__ = "audit_log"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    action: Mapped[str] = mapped_column(String(64))
    target: Mapped[str | None] = mapped_column(String(255))
    # The service this event belongs to, for its Activity tab (null for hub-wide events).
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="SET NULL"), index=True)
    detail: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    ip: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)


class UserSession(Base):
    """One signed-in browser or device. The session cookie carries ``id``; deleting the row signs
    that device out. Rows are removed on sign-out and pruned after they expire."""

    __tablename__ = "sessions"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    ip: Mapped[str | None] = mapped_column(String(64))
    user_agent: Mapped[str | None] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class LoginAttempt(Base):
    """Sign-in and code attempts, for throttling that survives a restart (routers/auth.py)."""

    __tablename__ = "login_attempts"
    __table_args__ = (Index("ix_login_attempts_key_at", "key", "at"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    key: Mapped[str] = mapped_column(String(160))
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)


class Incident(Base):
    """An outage with a note on what happened. Monitors open one when they alert "down" and
    resolve it when they recover; people add the cause and notes, or log one by hand."""

    __tablename__ = "incidents"

    id: Mapped[int] = mapped_column(primary_key=True)
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="SET NULL"), index=True)
    monitor_id: Mapped[int | None] = mapped_column(ForeignKey("monitors.id", ondelete="SET NULL"), index=True)
    title: Mapped[str] = mapped_column(String(255))
    status: Mapped[str] = mapped_column(String(16), default="open", server_default="open")  # open | resolved
    severity: Mapped[str] = mapped_column(String(16), default="down", server_default="down")  # down | warn | info
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cause: Mapped[str | None] = mapped_column(Text)
    notes: Mapped[str | None] = mapped_column(Text)
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class GuestConfig(Base):
    """A Proxmox guest's config as it was at ``captured_at``. A new row is stored only when the
    config changed (``digest``), so the rows are the guest's config history (app/health.py)."""

    __tablename__ = "guest_configs"
    __table_args__ = (Index("ix_guest_configs_guest", "connection_id", "vmid", "id"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    connection_id: Mapped[int] = mapped_column(ForeignKey("proxmox_connections.id", ondelete="CASCADE"))
    vmid: Mapped[int] = mapped_column(Integer)
    node: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(8))
    name: Mapped[str] = mapped_column(String(255), default="", server_default="")
    config: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    digest: Mapped[str] = mapped_column(String(64))
    captured_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Asset(Base):
    """A piece of hardware: a server, a drive in it, a switch, a UPS... (Hardware page).
    ``parent_id`` puts a drive or card inside its machine."""

    __tablename__ = "assets"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(32), default="other", server_default="other")
    status: Mapped[str] = mapped_column(String(16), default="in_use", server_default="in_use")  # in_use | spare | planned | retired
    make: Mapped[str | None] = mapped_column(String(128))
    model: Mapped[str | None] = mapped_column(String(128))
    serial: Mapped[str | None] = mapped_column(String(128))
    location: Mapped[str | None] = mapped_column(String(128))
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("assets.id", ondelete="SET NULL"), index=True)
    service_id: Mapped[int | None] = mapped_column(ForeignKey("services.id", ondelete="SET NULL"), index=True)
    vendor: Mapped[str | None] = mapped_column(String(128))
    price: Mapped[str | None] = mapped_column(String(32))
    purchased_on: Mapped[date | None] = mapped_column(Date)
    warranty_until: Mapped[date | None] = mapped_column(Date)
    specs: Mapped[str | None] = mapped_column(Text)
    notes: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class DisplayDevice(Base):
    """A wall display paired by an admin: it may show the status board and nothing else.
    Only a hash of its token is kept; deleting the row unpairs it."""

    __tablename__ = "display_devices"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_ip: Mapped[str | None] = mapped_column(String(64))
