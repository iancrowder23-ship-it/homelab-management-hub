"""services as full sites: links, connection info, maintenance, owner, dependencies, pinned vault items

Revision ID: 0003
Revises: 0002
Create Date: 2026-12-10
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("services", sa.Column("links", JSONB, nullable=False, server_default="[]"))
    op.add_column("services", sa.Column("host", sa.String(255)))
    op.add_column("services", sa.Column("ports", JSONB, nullable=False, server_default="[]"))
    op.add_column("services", sa.Column("commands", JSONB, nullable=False, server_default="[]"))
    op.add_column("services", sa.Column("maintenance_since", sa.DateTime(timezone=True)))
    op.add_column("services", sa.Column("maintenance_until", sa.DateTime(timezone=True)))
    op.add_column("services", sa.Column("maintenance_reason", sa.Text))
    op.add_column("services", sa.Column("owner_id", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")))
    op.add_column("services", sa.Column("version", sa.String(64)))
    op.add_column("services", sa.Column("last_updated_on", sa.Date))
    op.add_column("services", sa.Column("update_notes", sa.Text))
    # The existing URL becomes the first link.
    op.execute(
        "UPDATE services SET links = jsonb_build_array(jsonb_build_object('label', 'Web UI', 'url', url, 'icon', NULL)) "
        "WHERE url IS NOT NULL AND url <> ''"
    )

    op.create_table(
        "service_dependencies",
        sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("depends_on_id", sa.Integer, sa.ForeignKey("services.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("kind", sa.String(16), nullable=False, server_default="depends_on"),
        sa.CheckConstraint("service_id <> depends_on_id", name="ck_service_dependencies_not_self"),
    )
    op.create_index("ix_service_dependencies_depends_on_id", "service_dependencies", ["depends_on_id"])

    op.add_column("vault_items", sa.Column("pinned", sa.Boolean, nullable=False, server_default="false"))

    op.add_column("audit_log", sa.Column("service_id", sa.Integer, sa.ForeignKey("services.id", ondelete="SET NULL")))
    op.create_index("ix_audit_log_service_id", "audit_log", ["service_id"])
    # Attach existing service and vault events to their service so Activity has some history.
    op.execute(
        "UPDATE audit_log a SET service_id = s.id FROM services s "
        "WHERE a.action IN ('service.create', 'service.update') AND a.target = s.slug"
    )
    op.execute(
        "UPDATE audit_log a SET service_id = s.id FROM services s "
        "WHERE a.action LIKE 'vault.%' AND a.target ~ '^[0-9]+/' AND split_part(a.target, '/', 1)::int = s.id"
    )


def downgrade() -> None:
    op.drop_index("ix_audit_log_service_id", "audit_log")
    op.drop_column("audit_log", "service_id")
    op.drop_column("vault_items", "pinned")
    op.drop_index("ix_service_dependencies_depends_on_id", "service_dependencies")
    op.drop_table("service_dependencies")
    for col in ("update_notes", "last_updated_on", "version", "owner_id", "maintenance_reason", "maintenance_until",
                "maintenance_since", "commands", "ports", "host", "links"):
        op.drop_column("services", col)
