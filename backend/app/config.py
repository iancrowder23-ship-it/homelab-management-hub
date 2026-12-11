"""Runtime configuration.

Nothing needs to be set by hand. Secrets come from files the `init` service generates in
SECRETS_DIR (see app/bootstrap.py). Environment variables still override every value,
which is handy for development.
"""

from pathlib import Path
from urllib.parse import quote

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    secrets_dir: str = "/secrets"

    # Built from the db_* values and the generated password unless set explicitly.
    database_url: str | None = None
    db_host: str = "db"
    db_port: int = 5432
    db_user: str = "hub"
    db_name: str = "hub"
    db_password: str | None = None

    # Signs session cookies. Rotate to log everyone out.
    secret_key: str | None = None
    # 32 random bytes, base64. Encrypts vault items, TOTP secrets and integration keys.
    # Shown to the admin as the "recovery key": without it, stored secrets are lost.
    vault_key: str | None = None

    # Cookies are marked Secure automatically on HTTPS requests; force it here if needed.
    cookie_secure: bool = False
    session_hours: int = 12

    # If set, the first-run admin setup form must supply this token.
    setup_token: str | None = None

    # Where the Cloudflare integration sends API calls (tests point it at a mock).
    cloudflare_api_url: str = "https://api.cloudflare.com/client/v4"

    monitor_tick_seconds: int = 5
    log_level: str = "info"

    def _from_file(self, name: str) -> str | None:
        path = Path(self.secrets_dir) / name
        try:
            value = path.read_text().strip()
        except OSError:
            return None
        return value or None

    @model_validator(mode="after")
    def _load_secrets(self) -> "Settings":
        for name in ("db_password", "secret_key", "vault_key"):
            if not getattr(self, name):
                setattr(self, name, self._from_file(name))
        missing = [n for n in ("secret_key", "vault_key") if not getattr(self, n)]
        if not self.database_url and not self.db_password:
            missing.append("db_password")
        if missing:
            raise ValueError(
                f"missing {', '.join(missing)}: no file in {self.secrets_dir} and no environment variable. "
                "The `init` service creates them on first start (docker compose up)."
            )
        if len(self.secret_key) < 32:
            raise ValueError("secret_key must be at least 32 characters")
        if not self.database_url:
            self.database_url = (
                f"postgresql+psycopg://{self.db_user}:{quote(self.db_password, safe='')}"
                f"@{self.db_host}:{self.db_port}/{self.db_name}"
            )
        return self


settings = Settings()
