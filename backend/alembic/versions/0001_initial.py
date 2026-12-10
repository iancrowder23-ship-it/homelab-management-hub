"""initial schema

Revision ID: 0001
Revises:
Create Date: 2026-12-08
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def _ts(name: str, **kw):
    return sa.Column(name, sa.DateTime(timezone=True), **kw)


def upgrade() -> None:
    op.create_table(
        "users",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("username", sa.String(64), nullable=False),
        sa.Column("display_name", sa.String(128)),
        sa.Column("password_hash", sa.String(255), nullable=False),
        sa.Column("totp_secret_enc", sa.Text),
        sa.Column("totp_enabled", sa.Boolean, nullable=False, server_default="false"),
        sa.Column("totp_last_counter", sa.BigInteger),
        sa.Column("role", sa.String(16), nullable=False, server_default="viewer"),
        sa.Column("is_active", sa.Boolean, nullable=False, server_default="true"),
        sa.Column("session_version", sa.Integer, nullable=False, server_default="1"),
        sa.Column("preferences", JSONB, nullable=False, server_default="{}"),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
        _ts("last_login_at"),
    )
    op.create_index("ix_users_username", "users", ["username"], unique=True)

    op.create_table(
        "service_groups",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("icon", sa.String(255)),
        sa.Column("position", sa.Integer, nullable=False, server_default="0"),
        sa.Column("collapsed", sa.Boolean, nullable=False, server_default="false"),
        sa.Column("columns", sa.Integer, nullable=False, server_default="4"),
    )

    op.create_table(
        "proxmox_connections",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("base_url", sa.String(255), nullable=False),
        sa.Column("auth_mode", sa.String(16), nullable=False),
        sa.Column("token_id", sa.String(255)),
        sa.Column("username", sa.String(255)),
        sa.Column("secret_enc", sa.Text, nullable=False),
        sa.Column("verify_tls", sa.Boolean, nullable=False, server_default="false"),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
        _ts("updated_at", nullable=False, server_default=sa.func.now()),
    )

    op.create_table(
        "services",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("group_id", sa.Integer, sa.ForeignKey("service_groups.id", ondelete="SET NULL")),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("slug", sa.String(160), nullable=False),
        sa.Column("icon", sa.String(512)),
        sa.Column("url", sa.String(1024)),
        sa.Column("description", sa.Text),
        sa.Column("ip", sa.String(255)),
        sa.Column("notes", sa.Text),
        sa.Column("tags", JSONB, nullable=False, server_default="[]"),
        sa.Column("position", sa.Integer, nullable=False, server_default="0"),
        sa.Column("show_on_dashboard", sa.Boolean, nullable=False, server_default="true"),
        sa.Column(
            "proxmox_connection_id", sa.Integer, sa.ForeignKey("proxmox_connections.id", ondelete="SET NULL")
        ),
        sa.Column("proxmox_node", sa.String(128)),
        sa.Column("proxmox_kind", sa.String(8)),
        sa.Column("proxmox_vmid", sa.Integer),
        sa.Column("created_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
        _ts("updated_at", nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_services_slug", "services", ["slug"], unique=True)
    op.create_index("ix_services_group_id", "services", ["group_id"])

    op.create_table(
        "docs",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE"), nullable=False),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("content", sa.Text, nullable=False, server_default=""),
        sa.Column("position", sa.Integer, nullable=False, server_default="0"),
        _ts("updated_at", nullable=False, server_default=sa.func.now()),
        sa.Column("updated_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
    )
    op.create_index("ix_docs_service_id", "docs", ["service_id"])

    op.create_table(
        "vault_items",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE")),
        sa.Column("type", sa.String(16), nullable=False),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("encrypted_value", sa.Text, nullable=False),
        sa.Column("created_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
        _ts("updated_at", nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_vault_items_service_id", "vault_items", ["service_id"])

    op.create_table(
        "widgets",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE")),
        sa.Column("type", sa.String(64), nullable=False),
        sa.Column("title", sa.String(128)),
        sa.Column("area", sa.String(16), nullable=False, server_default="card"),
        sa.Column("config", JSONB, nullable=False, server_default="{}"),
        sa.Column("secret_config_enc", sa.Text),
        sa.Column("position", sa.Integer, nullable=False, server_default="0"),
    )
    op.create_index("ix_widgets_service_id", "widgets", ["service_id"])

    op.create_table(
        "monitors",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE")),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("type", sa.String(16), nullable=False),
        sa.Column("target", sa.String(1024), nullable=False),
        sa.Column("interval_seconds", sa.Integer, nullable=False, server_default="60"),
        sa.Column("timeout_seconds", sa.Integer, nullable=False, server_default="10"),
        sa.Column("expected_status", sa.Integer),
        sa.Column("config", JSONB, nullable=False, server_default="{}"),
        sa.Column("enabled", sa.Boolean, nullable=False, server_default="true"),
        sa.Column("status", sa.String(16), nullable=False, server_default="unknown"),
        _ts("last_checked"),
        sa.Column("last_latency_ms", sa.Integer),
        sa.Column("last_message", sa.Text),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_monitors_service_id", "monitors", ["service_id"])

    op.create_table(
        "monitor_results",
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("monitor_id", sa.Integer, sa.ForeignKey("monitors.id", ondelete="CASCADE"), nullable=False),
        _ts("checked_at", nullable=False, server_default=sa.func.now()),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("latency_ms", sa.Integer),
        sa.Column("message", sa.Text),
    )
    op.create_index("ix_monitor_results_monitor_time", "monitor_results", ["monitor_id", "checked_at"])

    op.create_table(
        "app_settings",
        sa.Column("key", sa.String(64), primary_key=True),
        sa.Column("value", JSONB, nullable=False, server_default="{}"),
    )

    op.create_table(
        "audit_log",
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("action", sa.String(64), nullable=False),
        sa.Column("target", sa.String(255)),
        sa.Column("detail", JSONB, nullable=False, server_default="{}"),
        sa.Column("ip", sa.String(64)),
        _ts("created_at", nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_audit_log_user_id", "audit_log", ["user_id"])
    op.create_index("ix_audit_log_created_at", "audit_log", ["created_at"])


def downgrade() -> None:
    for table in (
        "audit_log",
        "app_settings",
        "monitor_results",
        "monitors",
        "widgets",
        "vault_items",
        "docs",
        "services",
        "proxmox_connections",
        "service_groups",
        "users",
    ):
        op.drop_table(table)
