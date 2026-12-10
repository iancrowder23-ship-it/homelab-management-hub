"""Runtime configuration, read from environment variables (see .env.example)."""

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore")

    database_url: str = "postgresql+psycopg://hub:hub@db:5432/hub"

    # Signs session cookies. Rotate to log everyone out.
    secret_key: str
    # 32 random bytes, base64. Encrypts vault items, TOTP secrets and integration keys.
    # Losing it means losing every secret stored in the hub: back it up.
    vault_key: str

    # Set true when served over HTTPS (e.g. `tailscale serve`).
    cookie_secure: bool = False
    session_hours: int = 12

    # If set, the first-run admin setup form must supply this token.
    setup_token: str | None = None

    monitor_tick_seconds: int = 5
    log_level: str = "info"

    @field_validator("secret_key")
    @classmethod
    def _secret_len(cls, v: str) -> str:
        if len(v) < 32:
            raise ValueError("SECRET_KEY must be at least 32 characters")
        return v


settings = Settings()
