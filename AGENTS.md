# Rules for agents working on Homelab Hub

These are standing requirements. Read README.md for setup and docs/ARCHITECTURE.md for how everything works; keep ARCHITECTURE.md accurate when you change behaviour, and add user-visible changes (and any upgrade steps) to CHANGELOG.md.

## Workflow
- The owner allows agents to commit and push directly to `main`; no pull request or extra confirmation is needed. Every push to `main` publishes new `latest` images, so make sure the frontend typecheck passes and the docs are up to date before pushing.
- Planned work lives in docs/ROADMAP.md. Follow its phase order, ask the owner about any open decision that isn't marked **Decided**, and tick items off as they ship.

## Product
- Runs in Docker Compose inside a Proxmox LXC. `docker-compose.yml` must work on its own with `docker compose up -d` (prebuilt GHCR images, no `.env`, no source checkout). `docker-compose.build.yml` builds from source; CI (`.github/workflows/ci.yml`) must stay green.
- Strictly local / Tailscale access. Never add public exposure, tunnels or third-party auth.
- Multi-user, and every account must use TOTP 2FA (Google / Microsoft Authenticator compatible). The one exception: an admin may turn the requirement off for a single viewer or editor account (`users.totp_required`). Admin accounts can never be exempt.
- Built-in encrypted vault for passwords, TOTP seeds and notes.
- Homepage-style dashboard, fully customisable in the UI (not only config files).
- Proxmox day-to-day control: resources, start/stop, console. Skip clustering and advanced storage.
- Each service is a "site": metadata, docs, vault, widgets, monitors.
- Homepage's common widgets as built-ins, plus easy custom widgets.
- Clean modern macOS look with liquid-glass accents.
- Mobile: status and quick links only; full control is desktop-first.
- Postgres.

## Engineering
- Prefer clear, maintainable code over cleverness.
- Nothing may require manual configuration before first start: generated secrets live in the `secrets` volume (`app/bootstrap.py`); everything else is set up in the browser.
- Any secret stored in the database goes through `app/crypto.py` with its own purpose string.
  Never return secret values from list endpoints; reveals are explicit and audited.
- Role checks use `require_role("viewer"|"editor"|"admin")` from `app/deps.py`.
- State-changing frontend calls go through `src/lib/api.ts` (it sends the CSRF header).
- Schema changes: update `models.py` and add an Alembic migration in the same change.
- New integrations: add a `WidgetDef` in `app/widgets/registry.py` before writing custom code.
