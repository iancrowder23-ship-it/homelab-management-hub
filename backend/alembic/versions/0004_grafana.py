"""Grafana and Prometheus: integrations, per-service Grafana dashboard, firing Grafana alerts

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-10
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "integrations",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("type", sa.String(32), nullable=False, unique=True),
        sa.Column("url", sa.String(1024)),
        sa.Column("config", JSONB, nullable=False, server_default="{}"),
        sa.Column("secret_config_enc", sa.Text),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.add_column("services", sa.Column("grafana", JSONB, nullable=False, server_default="{}"))
    op.create_table(
        "grafana_alerts",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("fingerprint", sa.String(128), nullable=False, unique=True),
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE"), index=True),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("summary", sa.Text),
        sa.Column("severity", sa.String(32)),
        sa.Column("labels", JSONB, nullable=False, server_default="{}"),
        sa.Column("url", sa.String(1024)),
        sa.Column("starts_at", sa.DateTime(timezone=True)),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )


def downgrade() -> None:
    op.drop_table("grafana_alerts")
    op.drop_column("services", "grafana")
    op.drop_table("integrations")
