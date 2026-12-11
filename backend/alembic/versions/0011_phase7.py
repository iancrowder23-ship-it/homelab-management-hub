"""Phase 7: sessions, durable throttling and retries, notification controls, heartbeats,
incidents, guest config history, hardware and wall displays

Revision ID: 0011
Revises: 0010
Create Date: 2026-12-11
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def _now():
    return sa.func.now()


def upgrade() -> None:
    op.add_column("monitors", sa.Column("last_push", JSONB))

    op.add_column("notification_channels",
                  sa.Column("owner_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), index=True))
    op.add_column("notification_channels", sa.Column("service_ids", JSONB, nullable=False, server_default="[]"))
    op.add_column("notification_channels", sa.Column("quiet", JSONB, nullable=False, server_default="{}"))
    op.add_column("notification_channels", sa.Column("digest", JSONB, nullable=False, server_default="{}"))
    op.add_column("notification_deliveries", sa.Column("payload", JSONB))
    op.add_column("notification_deliveries", sa.Column("next_attempt_at", sa.DateTime(timezone=True), index=True))
    op.create_table(
        "notification_queue",
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("channel_id", sa.Integer, sa.ForeignKey("notification_channels.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("payload", JSONB, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
    )

    op.create_table(
        "sessions",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True),
        sa.Column("ip", sa.String(64)),
        sa.Column("user_agent", sa.String(255)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "login_attempts",
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("key", sa.String(160), nullable=False),
        sa.Column("at", sa.DateTime(timezone=True), nullable=False, server_default=_now(), index=True),
    )
    op.create_index("ix_login_attempts_key_at", "login_attempts", ["key", "at"])

    op.create_table(
        "incidents",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="SET NULL"), index=True),
        sa.Column("monitor_id", sa.Integer, sa.ForeignKey("monitors.id", ondelete="SET NULL"), index=True),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="open"),
        sa.Column("severity", sa.String(16), nullable=False, server_default="down"),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False, server_default=_now(), index=True),
        sa.Column("resolved_at", sa.DateTime(timezone=True)),
        sa.Column("cause", sa.Text),
        sa.Column("notes", sa.Text),
        sa.Column("created_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
    )

    op.create_table(
        "guest_configs",
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("connection_id", sa.Integer, sa.ForeignKey("proxmox_connections.id", ondelete="CASCADE"), nullable=False),
        sa.Column("vmid", sa.Integer, nullable=False),
        sa.Column("node", sa.String(128), nullable=False),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("name", sa.String(255), nullable=False, server_default=""),
        sa.Column("config", JSONB, nullable=False, server_default="{}"),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("captured_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
    )
    op.create_index("ix_guest_configs_guest", "guest_configs", ["connection_id", "vmid", "id"])

    op.create_table(
        "assets",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False, server_default="other"),
        sa.Column("status", sa.String(16), nullable=False, server_default="in_use"),
        sa.Column("make", sa.String(128)),
        sa.Column("model", sa.String(128)),
        sa.Column("serial", sa.String(128)),
        sa.Column("location", sa.String(128)),
        sa.Column("parent_id", sa.Integer, sa.ForeignKey("assets.id", ondelete="SET NULL"), index=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="SET NULL"), index=True),
        sa.Column("vendor", sa.String(128)),
        sa.Column("price", sa.String(32)),
        sa.Column("purchased_on", sa.Date),
        sa.Column("warranty_until", sa.Date),
        sa.Column("specs", sa.Text),
        sa.Column("notes", sa.Text),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
    )

    op.create_table(
        "display_devices",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(64), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("created_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=_now()),
        sa.Column("last_seen_at", sa.DateTime(timezone=True)),
        sa.Column("last_ip", sa.String(64)),
    )


def downgrade() -> None:
    for t in ("display_devices", "assets", "guest_configs", "incidents", "login_attempts", "sessions", "notification_queue"):
        op.drop_table(t)
    op.drop_column("notification_deliveries", "next_attempt_at")
    op.drop_column("notification_deliveries", "payload")
    for c in ("digest", "quiet", "service_ids", "owner_id"):
        op.drop_column("notification_channels", c)
    op.drop_column("monitors", "last_push")
