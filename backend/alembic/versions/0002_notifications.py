"""notification channels and monitor alert state

Revision ID: 0002
Revises: 0001
Create Date: 2026-12-10
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "notification_channels",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("type", sa.String(32), nullable=False),
        sa.Column("config", JSONB, nullable=False, server_default="{}"),
        sa.Column("secret_config_enc", sa.Text),
        sa.Column("events", JSONB, nullable=False, server_default="[]"),
        sa.Column("enabled", sa.Boolean, nullable=False, server_default="true"),
        sa.Column("last_sent_at", sa.DateTime(timezone=True)),
        sa.Column("last_error", sa.Text),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.add_column("monitors", sa.Column("consecutive", sa.Integer, nullable=False, server_default="0"))
    op.add_column("monitors", sa.Column("alert_state", sa.String(16)))


def downgrade() -> None:
    op.drop_column("monitors", "alert_state")
    op.drop_column("monitors", "consecutive")
    op.drop_table("notification_channels")
