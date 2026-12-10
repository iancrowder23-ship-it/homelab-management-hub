"""First-start secret generation, run by the `init` service before anything else.

Creates, once, in SECRETS_DIR (a Docker volume shared with `db` and `api`):
  db_password  Postgres password (read by Postgres via POSTGRES_PASSWORD_FILE)
  secret_key   signs session cookies
  vault_key    AES-256 key for everything encrypted at rest (shown as the recovery key)

Existing files are never overwritten. Standard library only: this runs before the
app's own configuration can load.
"""

import base64
import os
import secrets
import sys
from pathlib import Path

GENERATORS = {
    # (generator, file mode). db_password must be readable by the postgres user.
    "db_password": (lambda: secrets.token_hex(24), 0o644),
    "secret_key": (lambda: secrets.token_hex(32), 0o600),
    "vault_key": (lambda: base64.b64encode(secrets.token_bytes(32)).decode(), 0o600),
}


def ensure_secrets(directory: Path) -> list[str]:
    directory.mkdir(parents=True, exist_ok=True)
    created = []
    for name, (generate, mode) in GENERATORS.items():
        path = directory / name
        if path.exists() and path.read_text().strip():
            continue
        tmp = path.with_suffix(".tmp")
        tmp.write_text(generate() + "\n")
        os.chmod(tmp, mode)
        tmp.replace(path)
        created.append(name)
    return created


def main() -> int:
    directory = Path(os.environ.get("SECRETS_DIR", "/secrets"))
    try:
        created = ensure_secrets(directory)
    except OSError as exc:
        print(f"init: cannot write secrets to {directory}: {exc}", file=sys.stderr)
        return 1
    if created:
        print(f"init: generated {', '.join(created)} in {directory}")
    else:
        print("init: secrets already present, nothing to do")
    return 0


if __name__ == "__main__":
    sys.exit(main())
