"""The hub's "look": theme, accent, palette, font, text size, density, corners, card layout and
clock format. The appearance setting holds the hub's defaults; each user may override any of
them in users.preferences["look"] (None = use the hub's choice). Mirrors frontend/src/lib/look.ts."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

HEX = r"^#[0-9a-fA-F]{6}$"

LOOK_DEFAULTS = {
    "theme": "auto",
    "accent": "#0a84ff",
    "accent_dark": "",  # "" = the same accent in both themes
    "palette": "default",
    "font": "inter",
    "text_size": "m",
    "card_style": "comfortable",
    "corners": "rounded",
    "card_layout": "card",
    "time_format": "auto",
}


class LookIn(BaseModel):
    """Every key optional. In preferences, None means "use the hub's default"."""

    model_config = ConfigDict(extra="forbid")

    theme: Literal["auto", "light", "dark"] | None = None
    accent: str | None = Field(default=None, pattern=HEX)
    accent_dark: str | None = Field(default=None, pattern=r"^(#[0-9a-fA-F]{6})?$")
    palette: Literal["default", "nord", "catppuccin", "solarized", "contrast"] | None = None
    font: Literal["inter", "system", "geist", "plex", "atkinson"] | None = None
    text_size: Literal["s", "m", "l", "xl"] | None = None
    card_style: Literal["compact", "comfortable", "spacious"] | None = None
    corners: Literal["rounded", "soft", "sharp"] | None = None
    card_layout: Literal["card", "tile"] | None = None
    time_format: Literal["auto", "12", "24"] | None = None
