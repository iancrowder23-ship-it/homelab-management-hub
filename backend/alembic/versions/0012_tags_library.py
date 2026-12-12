"""Docs and vault items get tags; docs no longer need a service; docs can link vault items

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-11
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column("docs", "service_id", existing_type=sa.Integer, nullable=True)
    op.add_column("docs", sa.Column("tags", JSONB, nullable=False, server_default="[]"))
    op.add_column("vault_items", sa.Column("tags", JSONB, nullable=False, server_default="[]"))
    op.create_table(
        "doc_vault_links",
        sa.Column("doc_id", sa.Integer, sa.ForeignKey("docs.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("vault_item_id", sa.Integer, sa.ForeignKey("vault_items.id", ondelete="CASCADE"), primary_key=True, index=True),
    )


def downgrade() -> None:
    op.drop_table("doc_vault_links")
    op.drop_column("vault_items", "tags")
    op.drop_column("docs", "tags")
    op.execute("DELETE FROM docs WHERE service_id IS NULL")
    op.alter_column("docs", "service_id", existing_type=sa.Integer, nullable=False)
