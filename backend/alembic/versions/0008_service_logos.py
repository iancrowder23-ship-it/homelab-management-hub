"""Service logos: auto-detected logos and the logo file cache

Revision ID: 0008
Revises: 0007
Create Date: 2026-12-11
"""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("services", sa.Column("icon_auto", sa.Boolean, nullable=False, server_default="true"))
    # Logos that were already set were picked by someone (or a template): keep them.
    op.execute("UPDATE services SET icon_auto = false WHERE icon IS NOT NULL AND icon <> ''")
    op.execute("UPDATE services SET icon = NULL WHERE icon = ''")
    op.create_table(
        "icon_cache",
        sa.Column("key", sa.String(160), primary_key=True),
        sa.Column("content_type", sa.String(64), nullable=False),
        sa.Column("data", sa.LargeBinary, nullable=False),
        sa.Column("source_url", sa.String(1024)),
        sa.Column("fetched_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )


def downgrade() -> None:
    op.drop_table("icon_cache")
    op.drop_column("services", "icon_auto")
