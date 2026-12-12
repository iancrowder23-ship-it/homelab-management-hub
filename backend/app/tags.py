"""Tags shared by services, docs and vault items.

A doc or vault item tagged ``docker`` shows on every service tagged ``docker``. Tags match
ignoring case and surrounding spaces; each keeps the spelling it was first typed with.
"""

from __future__ import annotations

from fastapi import HTTPException, status

MAX_TAGS = 30
MAX_LEN = 40


def key(tag: str) -> str:
    return tag.strip().lower()


def clean(tags: list[str] | None) -> list[str]:
    """Trimmed, without empties or duplicates (ignoring case), in the order given."""
    out: list[str] = []
    seen: set[str] = set()
    for t in tags or []:
        t = " ".join(str(t).split())
        if not t or key(t) in seen:
            continue
        if len(t) > MAX_LEN:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"tags can be up to {MAX_LEN} characters")
        seen.add(key(t))
        out.append(t)
    if len(out) > MAX_TAGS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"up to {MAX_TAGS} tags")
    return out


def shared(a: list[str] | None, b: list[str] | None) -> list[str]:
    """The tags of ``a`` that ``b`` also has, spelled as in ``a``."""
    keys = {key(t) for t in b or []}
    return [t for t in a or [] if key(t) in keys]
