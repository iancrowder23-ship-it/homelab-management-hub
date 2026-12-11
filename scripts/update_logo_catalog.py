#!/usr/bin/env python3
"""Refresh backend/app/logo_catalog.json from dashboard-icons' metadata.json.

The hub detects a service's logo offline, against this bundled list of dashboard-icons names,
their aliases and their light/dark variants. Run this now and then to pick up new logos:

    python3 scripts/update_logo_catalog.py
"""

import json
import sys
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

SOURCE = "https://raw.githubusercontent.com/homarr-labs/dashboard-icons/main/metadata.json"
OUT = Path(__file__).resolve().parent.parent / "backend" / "app" / "logo_catalog.json"


def main() -> int:
    src = sys.argv[1] if len(sys.argv) > 1 else SOURCE
    if src.startswith("http"):
        with urllib.request.urlopen(src, timeout=60) as r:  # noqa: S310 (fixed https URL)
            meta = json.load(r)
    else:
        meta = json.loads(Path(src).read_text())
    icons = {}
    for slug, m in sorted(meta.items()):
        colors = m.get("colors") or {}
        aliases = sorted({a.strip() for a in m.get("aliases") or [] if a and a.strip()})
        # [format, variant for light themes (dark-coloured), variant for dark themes (light-coloured), aliases]
        icons[slug] = [m.get("base", "svg"), colors.get("dark") or "", colors.get("light") or "", aliases]
    doc = {
        "source": "https://github.com/homarr-labs/dashboard-icons",
        "updated": datetime.now(UTC).date().isoformat(),
        "icons": icons,
    }
    OUT.write_text(json.dumps(doc, separators=(",", ":"), ensure_ascii=False) + "\n")
    print(f"wrote {len(icons)} icons to {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
