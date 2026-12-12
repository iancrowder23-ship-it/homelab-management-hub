"""Admins can turn off the 2FA requirement for a viewer or editor account

Revision ID: 0013
Revises: 0012
Create Date: 2026-12-12
"""

import sqlalchemy as sa
from alembic import op

revision = "0013"
down_revision = "0012"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("totp_required", sa.Boolean, nullable=False, server_default="true"))


def downgrade() -> None:
    op.drop_column("users", "totp_required")
