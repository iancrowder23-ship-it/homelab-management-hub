"""Recipes: command automations on Proxmox guests, and command access (SSH) per connection

Revision ID: 0010
Revises: 0009
Create Date: 2026-12-11
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("proxmox_connections", sa.Column("ssh_enabled", sa.Boolean, nullable=False, server_default="false"))
    op.add_column("proxmox_connections", sa.Column("ssh_host", sa.String(255)))
    op.add_column("proxmox_connections", sa.Column("ssh_port", sa.Integer, nullable=False, server_default="22"))
    op.add_column("proxmox_connections", sa.Column("ssh_user", sa.String(64), nullable=False, server_default="root"))
    op.add_column("proxmox_connections", sa.Column("ssh_host_key", sa.Text))
    op.create_table(
        "recipes",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("name", sa.String(128), nullable=False),
        sa.Column("description", sa.Text, nullable=False, server_default=""),
        sa.Column("applies_to", sa.String(8), nullable=False, server_default="any"),
        sa.Column("steps", JSONB, nullable=False, server_default="[]"),
        sa.Column("variables", JSONB, nullable=False, server_default="[]"),
        sa.Column("library_key", sa.String(64)),
        sa.Column("created_by", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_table(
        "recipe_runs",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("batch", sa.String(32), nullable=False, index=True),
        sa.Column("recipe_id", sa.Integer, sa.ForeignKey("recipes.id", ondelete="SET NULL"), index=True),
        sa.Column("recipe_name", sa.String(128), nullable=False),
        sa.Column("automation_id", sa.Integer, sa.ForeignKey("automations.id", ondelete="SET NULL")),
        sa.Column("connection_id", sa.Integer, nullable=False),
        sa.Column("node", sa.String(128), nullable=False),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("vmid", sa.Integer, nullable=False),
        sa.Column("guest_name", sa.String(255), nullable=False, server_default=""),
        sa.Column("trigger", sa.String(16), nullable=False, server_default="manual"),
        sa.Column("status", sa.String(16), nullable=False, server_default="queued"),
        sa.Column("step", sa.Integer, nullable=False, server_default="0"),
        sa.Column("step_count", sa.Integer, nullable=False, server_default="0"),
        sa.Column("message", sa.Text, nullable=False, server_default=""),
        sa.Column("snapshot", sa.String(64)),
        sa.Column("rolled_back", sa.Boolean, nullable=False, server_default="false"),
        sa.Column("log", sa.Text, nullable=False, server_default=""),
        sa.Column("user_id", sa.Integer, sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now(), index=True),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_recipe_runs_guest", "recipe_runs", ["connection_id", "vmid", "id"])


def downgrade() -> None:
    op.drop_index("ix_recipe_runs_guest", table_name="recipe_runs")
    op.drop_table("recipe_runs")
    op.drop_table("recipes")
    for col in ("ssh_host_key", "ssh_user", "ssh_port", "ssh_host", "ssh_enabled"):
        op.drop_column("proxmox_connections", col)
