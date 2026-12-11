"""Service logos: work out what a service is and pick its official logo.

Logos come from dashboard-icons (https://github.com/homarr-labs/dashboard-icons), the same set
gethomepage uses. ``logo_catalog.json`` bundles its names, aliases and light/dark variants
(refresh it with ``scripts/update_logo_catalog.py``), so detection works offline.

``detect()`` tries, strongest first:

1. the service's widget types (a "sonarr" widget means Sonarr),
2. the service name, whole and then word by word ("Plex Media Server" → plex),
3. the host names in its links and host field ("jellyfin.home.arpa" → jellyfin),
4. well-known ports (8989 → sonarr),

and, when ``probe`` is set and nothing matched, asks the service itself:

5. the page title / application name of its first link ("<title>Pi-hole</title>"),
6. its own favicon or apple-touch-icon, cached in ``icon_cache`` and served by the hub.

The logo files themselves are fetched by the API and cached in ``icon_cache`` too, so browsers
never need internet access (Tailscale-only phones still see logos).
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import math
import re
import unicodedata
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import IconCache, Service

log = logging.getLogger(__name__)

CATALOG_PATH = Path(__file__).with_name("logo_catalog.json")
CDN_BASES = (
    "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons",
    "https://raw.githubusercontent.com/homarr-labs/dashboard-icons/main",
)
MAX_ICON_BYTES = 512 * 1024
MAX_PAGE_BYTES = 256 * 1024
PROBE_TIMEOUT = 4.0
SITE_PREFIX = "/api/icons/site/"

# Words that name a kind of thing rather than a product: a service called "Media" or "Backup"
# gets no logo from that word alone. Longer names still match as a whole ("Home Assistant").
GENERIC = {
    "admin", "ai", "app", "apps", "backup", "backups", "blog", "books", "camera", "cameras", "chat", "cloud",
    "code", "dashboard", "db", "database", "dev", "dns", "docs", "download", "downloads", "files", "firewall",
    "game", "games", "git", "home", "host", "lab", "homelab", "linux", "local", "mail", "main", "maps", "media",
    "monitor", "monitoring", "movies", "music", "nas", "network", "new", "notes", "old", "panel", "photos",
    "portal", "primary", "prod", "proxy", "router", "search", "secondary", "server", "service", "services",
    "site", "status", "storage", "switch", "test", "the", "tv", "ui", "video", "vm", "vpn", "web", "website",
    "wiki", "windows", "my", "of", "and", "for", "lxc", "ct", "box", "node", "api", "www", "lan", "internal",
    "calendar", "tools", "analytics", "adblocker", "adblock", "printer", "cctv", "nvr", "ups",
    "arpa", "localdomain", "localhost", "com", "net", "org", "io", "tld", "ts", "cluster",
}

# Common short names and nicknames that aren't in dashboard-icons' aliases.
NICKNAMES = {
    "pve": "proxmox", "proxmoxve": "proxmox", "pbs": "proxmox-backup-server", "pmg": "proxmox",
    "npm": "nginx-proxy-manager", "nginxproxy": "nginx-proxy-manager", "ha": "home-assistant",
    "hass": "home-assistant", "homeassistant": "home-assistant", "pihole": "pi-hole", "adguard": "adguard-home",
    "agh": "adguard-home", "omv": "openmediavault", "qbit": "qbittorrent", "qbt": "qbittorrent",
    "sab": "sabnzbd", "vw": "vaultwarden", "bw": "bitwarden", "kuma": "uptime-kuma", "uptimekuma": "uptime-kuma",
    "paperless": "paperless-ngx", "z2m": "zigbee2mqtt", "nodered": "node-red", "openwebui": "open-webui",
    "ipa": "freeipa", "idm": "freeipa", "mesh": "meshcentral", "ombi": "ombi", "truenasscale": "truenas-scale",
    "changedetectionio": "changedetection", "speedtest": "speedtest-tracker", "pf": "pfsense", "opn": "opnsense",
    "unifinetwork": "unifi", "unificontroller": "unifi", "ubiquiti": "unifi", "k8s": "kubernetes",
    "esxi": "vmware-esxi", "idrac": "dell", "ilo": "hp-ilo",
}

# Widget types whose logo isn't simply the type's own name.
WIDGET_LOGOS = {
    "pbs": "proxmox-backup-server", "speedtest": "speedtest-tracker", "portainer_containers": "portainer",
    "homeassistant": "home-assistant", "pihole": "pi-hole", "adguard": "adguard-home",
    "npm": "nginx-proxy-manager", "uptimekuma": "uptime-kuma", "paperless": "paperless-ngx",
    "grafana_panel": "grafana", "promql": "prometheus", "cloudflare_tunnels": "cloudflared",
}
WIDGETS_WITHOUT_LOGO = {"clock", "search", "markdown", "iframe", "custom_api", "monitors"}

# Default ports that only one well-known app uses. Shared ports (80, 443, 3000, 8080…) are left out.
PORT_LOGOS = {
    8989: "sonarr", 7878: "radarr", 8686: "lidarr", 8787: "readarr", 9696: "prowlarr", 6767: "bazarr",
    5055: "overseerr", 32400: "plex", 8181: "tautulli", 2283: "immich", 9091: "transmission",
    8123: "home-assistant", 8384: "syncthing", 9443: "portainer", 3001: "uptime-kuma", 8006: "proxmox",
    8007: "proxmox-backup-server", 9090: "prometheus", 19999: "netdata", 61208: "glances", 8443: "unifi",
    1880: "node-red", 6052: "esphome", 8920: "jellyfin", 8112: "deluge", 5076: "nzbhydra2",
    13378: "audiobookshelf", 5678: "n8n", 8065: "mattermost", 11434: "ollama", 9925: "mealie",
}

GENERIC_TITLES = {"login", "log in", "sign in", "dashboard", "home", "welcome", "index", "loading", "error"}


@dataclass
class Detection:
    icon: str | None = None
    source: str | None = None  # widget | name | host | port | page | favicon
    matched: str | None = None  # the text that matched
    candidates: list[str] = field(default_factory=list)

    def out(self) -> dict:
        return {"icon": self.icon, "source": self.source, "matched": self.matched, "candidates": self.candidates}


# --- the catalog -------------------------------------------------------------------


def compact(text: str) -> str:
    """Lowercase letters and digits only: "Pi-hole" → "pihole"."""
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", text.lower())


def words(text: str) -> list[str]:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    # Split camelCase too ("HomeAssistant" → home assistant).
    text = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", text)
    return [w for w in re.split(r"[^a-z0-9+]+", text.lower()) if w]


@lru_cache(maxsize=1)
def catalog() -> dict[str, list]:
    return json.loads(CATALOG_PATH.read_text())["icons"]


def _shares_name(alias_key: str, slug_key: str) -> bool:
    """True when an alias is a spelling of the logo's name ("TrueNAS" for truenas, "7-zip" for
    7zip) rather than a description of it ("Virtualization Platform" for proxmox, "Media
    Server" for serviio): most of the name must appear in the alias."""
    m = SequenceMatcher(None, alias_key, slug_key).find_longest_match()
    return m.size >= max(3, math.ceil(len(slug_key) * 0.6), math.ceil(len(alias_key) * 0.5))


@lru_cache(maxsize=1)
def _index() -> tuple[dict[str, str], dict[str, str]]:
    """(name key → slug, alias key → slug). Only aliases that spell the logo's own name, and
    point at one logo, are kept: descriptive ones ("Media Server") would mislabel services."""
    names: dict[str, str] = {}
    for slug in catalog():
        names.setdefault(compact(slug), slug)
    alias_hits: dict[str, set[str]] = {}
    for slug, (_, _, _, aliases) in catalog().items():
        for a in aliases:
            key = compact(a)
            if len(key) >= 3 and key not in names and _shares_name(key, compact(slug)):
                alias_hits.setdefault(key, set()).add(slug)
    aliases = {k: next(iter(v)) for k, v in alias_hits.items() if len(v) == 1}
    return names, aliases


def lookup(text: str, allow_generic: bool = False) -> str | None:
    """The logo whose name, nickname or alias is exactly ``text`` (ignoring case and punctuation)."""
    key = compact(text)
    if len(key) < 2 or (not allow_generic and key in GENERIC):
        return None
    nick = NICKNAMES.get(key)
    if nick and nick in catalog():
        return nick
    names, aliases = _index()
    return names.get(key) or aliases.get(key)


def _strip_number(word: str) -> str:
    """"pve1" → "pve", "jellyfin-2" → "jellyfin" (numbered copies of the same app)."""
    return re.sub(r"[-_]?\d+$", "", word)


def match_text(text: str) -> tuple[str, str] | None:
    """Find a logo in free text: the whole string first, then the longest run of words."""
    if not text or not text.strip():
        return None
    hit = lookup(text) or lookup(_strip_number(text.strip()))
    if hit:
        return hit, text.strip()
    ws = words(text)
    for size in range(min(len(ws), 4), 0, -1):
        for i in range(len(ws) - size + 1):
            chunk = ws[i : i + size]
            if size == 1 and (chunk[0] in GENERIC or len(chunk[0]) < 3):
                continue
            joined = "".join(chunk)
            hit = lookup(joined) or lookup(_strip_number(joined))
            if hit:
                return hit, " ".join(chunk)
    return None


def search(q: str, limit: int = 24) -> list[str]:
    """Logo names for the icon picker: exact, then prefix, then substring matches."""
    key = compact(q)
    if not key:
        return []
    names, aliases = _index()
    exact, prefix, inner = [], [], []
    for slug in catalog():
        k = compact(slug)
        if k == key:
            exact.append(slug)
        elif k.startswith(key):
            prefix.append(slug)
        elif key in k:
            inner.append(slug)
    if key in aliases and aliases[key] not in exact:
        exact.append(aliases[key])
    prefix.sort(key=len)
    return (exact + prefix + inner)[:limit]


def file_for(slug: str, theme: str | None = None) -> str | None:
    """The file to serve for a logo name, picking the variant that reads on the theme.

    dashboard-icons' "-light" variants are light-coloured (for dark backgrounds) and "-dark"
    ones dark-coloured. Bare variant names ("proxmox-light") and ".png"/".svg" suffixes work too.
    """
    slug = slug.strip().lower()
    ext = None
    m = re.match(r"^(.+)\.(svg|png|webp)$", slug)
    if m:
        slug, ext = m.group(1), m.group(2)
    cat = catalog()
    # gethomepage's other icon sets (selfh.st "sh-", Simple Icons "si-", Material "mdi-"): use the
    # dashboard-icons logo of the same name when there is one.
    m = re.match(r"^(sh|si|mdi)-(.+)$", slug)
    if m and slug not in cat:
        slug = m.group(2)
        if slug not in cat:
            slug = lookup(slug, allow_generic=True) or slug
    if slug in cat:
        base, for_light, for_dark, _ = cat[slug]
        chosen = (for_dark if theme == "dark" else for_light if theme == "light" else "") or slug
        fmt = ext if ext in ("svg", "png", "webp") and ext == base else base
        return f"{fmt}/{chosen}.{fmt}"
    # A variant name, which isn't a catalog key of its own.
    root = re.sub(r"-(light|dark)$", "", slug)
    if root != slug and root in cat:
        fmt = cat[root][0]
        return f"{fmt}/{slug}.{fmt}"
    return None


# --- detection --------------------------------------------------------------------


def _hosts(urls: list[str], host: str | None) -> list[str]:
    out = []
    for u in urls:
        try:
            h = urlsplit(u if "//" in u else f"//{u}").hostname
        except ValueError:
            h = None
        if h:
            out.append(h)
    if host:
        out.append(host.strip())
    return out


def _host_labels(hostname: str) -> list[str]:
    try:
        ipaddress.ip_address(hostname)
        return []
    except ValueError:
        pass
    return [lab for lab in hostname.lower().split(".") if lab]


def _ports(urls: list[str], ports: list[int]) -> list[int]:
    out = list(ports)
    for u in urls:
        try:
            p = urlsplit(u).port
        except ValueError:
            p = None
        if p:
            out.append(p)
    return out


def detect_local(
    name: str = "",
    urls: list[str] | None = None,
    host: str | None = None,
    ports: list[int] | None = None,
    widget_types: list[str] | None = None,
    description: str | None = None,
) -> Detection:
    """Offline detection: widget types, name, host names, ports, then description."""
    urls = urls or []
    seen: list[str] = []
    first: Detection | None = None

    def note(slug: str, source: str, matched: str) -> None:
        nonlocal first
        if slug not in seen:
            seen.append(slug)
        if first is None:
            first = Detection(slug, source, matched)

    for wt in widget_types or []:
        if wt in WIDGETS_WITHOUT_LOGO:
            continue
        slug = WIDGET_LOGOS.get(wt) or lookup(wt, allow_generic=True)
        if slug and slug in catalog():
            note(slug, "widget", wt)
    hit = match_text(name)
    if hit:
        note(hit[0], "name", hit[1])
    for h in _hosts(urls, host):
        for label in _host_labels(h):
            if label in GENERIC:
                continue
            for cand in (label, _strip_number(label), *label.split("-")):
                if cand and cand not in GENERIC and len(cand) >= 2:
                    slug = lookup(cand)
                    if slug:
                        note(slug, "host", h)
                        break
    for p in _ports(urls, ports or []):
        slug = PORT_LOGOS.get(p)
        if slug and slug in catalog():
            note(slug, "port", str(p))
    # The description is free prose ("…past the edge of the card" isn't Microsoft Edge), so it
    # only counts when it starts with the app's name ("Jellyfin media server").
    if description:
        first_word = words(description)[:1]
        slug = lookup(first_word[0]) if first_word and len(first_word[0]) >= 3 else None
        if slug:
            note(slug, "description", first_word[0])
    result = first or Detection()
    result.candidates = seen[:8]
    return result


class _PageParser(HTMLParser):
    """Collects the title, app-name metas, manifest link and icon links of a page."""

    def __init__(self) -> None:
        super().__init__()
        self.title = ""
        self.names: list[str] = []
        self.icons: list[tuple[int, str]] = []  # (score, href)
        self.manifest: str | None = None
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            key = (a.get("property") or a.get("name") or "").lower()
            if key in ("og:site_name", "application-name", "apple-mobile-web-app-title") and a.get("content"):
                self.names.append(a["content"])
        elif tag == "link" and a.get("href"):
            rel = a.get("rel", "").lower().split()
            href = a["href"]
            if "manifest" in rel:
                self.manifest = href
            if "icon" in rel or "apple-touch-icon" in rel or "apple-touch-icon-precomposed" in rel:
                size = 0
                for s in a.get("sizes", "").lower().split():
                    if "x" in s and s.split("x")[0].isdigit():
                        size = max(size, int(s.split("x")[0]))
                score = size or (180 if "apple-touch-icon" in " ".join(rel) else 32)
                if href.lower().endswith(".svg") or a.get("type") == "image/svg+xml":
                    score = 1000
                if "mask-icon" in rel:
                    score = 0
                self.icons.append((min(score, 1000), href))

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title and len(self.title) < 200:
            self.title += data


def _client() -> httpx.Client:
    # Homelab apps mostly use self-signed certificates; a logo isn't worth failing over.
    return httpx.Client(timeout=PROBE_TIMEOUT, verify=False, follow_redirects=True,  # noqa: S501
                        headers={"User-Agent": "HomelabHub/1.0 (logo lookup)"})


def _read_limited(resp: httpx.Response, limit: int) -> bytes | None:
    data = b""
    for chunk in resp.iter_bytes():
        data += chunk
        if len(data) > limit:
            return None
    return data


def _get(client: httpx.Client, url: str, limit: int) -> tuple[bytes, str, str] | None:
    """(body, content type, final URL) for a 200 response under ``limit`` bytes."""
    try:
        with client.stream("GET", url) as r:
            if r.status_code != 200:
                return None
            body = _read_limited(r, limit)
            if body is None:
                return None
            return body, r.headers.get("content-type", "").split(";")[0].strip().lower(), str(r.url)
    except (httpx.HTTPError, ValueError):
        return None


def _sniff_image(body: bytes, ctype: str) -> str | None:
    head = body[:512].lstrip()
    if head.startswith(b"\x89PNG"):
        return "image/png"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:4] in (b"GIF8",):
        return "image/gif"
    if head[:4] == b"\x00\x00\x01\x00":
        return "image/x-icon"
    if head[:4] == b"RIFF" and body[8:12] == b"WEBP":
        return "image/webp"
    if b"<svg" in body[:2048].lower():
        return "image/svg+xml"
    if ctype.startswith("image/") and ctype != "image/svg+xml":
        return ctype
    return None


def probe(db: Session, url: str) -> Detection:
    """Ask the service itself: match its page title, else cache its own favicon."""
    if not re.match(r"^https?://", url or ""):
        return Detection()
    with _client() as client:
        page = _get(client, url, MAX_PAGE_BYTES)
        if not page:
            return Detection()  # unreachable (or not a 200): don't wait on its favicon too
        parser = _PageParser()
        base = url
        if "html" in page[1] or page[0].lstrip()[:1] == b"<":
            base = page[2]
            try:
                parser.feed(page[0].decode("utf-8", "replace"))
            except Exception:  # noqa: BLE001 (broken HTML just means no hints)
                log.debug("could not parse %s", url)
        if parser.manifest:
            man = _get(client, urljoin(base, parser.manifest), 64 * 1024)
            if man:
                try:
                    m = json.loads(man[0])
                    parser.names[:0] = [str(m[k]) for k in ("name", "short_name") if isinstance(m.get(k), str)]
                    for ic in m.get("icons") or []:
                        if isinstance(ic, dict) and ic.get("src"):
                            size = max((int(s.split("x")[0]) for s in str(ic.get("sizes", "")).split()
                                        if "x" in s and s.split("x")[0].isdigit()), default=0)
                            parser.icons.append((min(size, 999), urljoin(man[2], ic["src"])))
                except (ValueError, TypeError):
                    pass
        for text in [*parser.names, parser.title]:
            text = text.strip()
            if not text or text.lower() in GENERIC_TITLES:
                continue
            # "Sonarr", "Pi-hole - pihole.lan", "Login | Jellyfin": try the whole title, then its parts.
            for part in [text, *re.split(r"\s+[-|–—:·•]\s+|\s*[|–—·•]\s*", text)]:
                hit = match_text(part)
                if hit:
                    return Detection(hit[0], "page", text, [hit[0]])
        # No known logo: keep the site's own icon. Prefer SVG, then the largest bitmap.
        candidates = [urljoin(base, h) for _, h in sorted(parser.icons, key=lambda x: -x[0])]
        candidates.append(urljoin(base, "/favicon.ico"))
        for icon_url in candidates[:5]:
            got = _get(client, icon_url, MAX_ICON_BYTES)
            if not got:
                continue
            ctype = _sniff_image(got[0], got[1])
            if not ctype:
                continue
            key = "site:" + hashlib.sha256(got[0]).hexdigest()[:24]
            row = db.get(IconCache, key)
            if not row:
                db.add(IconCache(key=key, content_type=ctype, data=got[0], source_url=icon_url[:1024]))
                db.flush()
            return Detection(SITE_PREFIX + key.split(":", 1)[1], "favicon", icon_url)
    return Detection()


def service_hints(s: Service) -> dict:
    return {
        "name": s.name,
        "urls": [link.get("url", "") for link in (s.links or []) if isinstance(link, dict)] or ([s.url] if s.url else []),
        "host": s.host,
        "ports": [p.get("port") for p in (s.ports or []) if isinstance(p, dict) and isinstance(p.get("port"), int)],
        "widget_types": [w.type for w in s.widgets],
        "description": s.description,
    }


def detect_for_service(db: Session, s: Service, allow_probe: bool = False) -> Detection:
    hints = service_hints(s)
    result = detect_local(**hints)
    if not result.icon and allow_probe and hints["urls"]:
        found = probe(db, hints["urls"][0])
        if found.icon:
            found.candidates = found.candidates or result.candidates
            return found
    return result


def fill_missing(db: Session, allow_probe: bool = False, redetect: bool = False) -> dict:
    """Set a logo on every service that is on auto-detect and has none (all auto ones with
    ``redetect``). Services whose logo was chosen by hand are never touched."""
    q = select(Service).where(Service.icon_auto.is_(True))
    if not redetect:
        q = q.where(Service.icon.is_(None))
    changed, unknown = [], []
    for s in db.scalars(q):
        found = detect_for_service(db, s, allow_probe=allow_probe)
        if found.icon:
            if found.icon != s.icon:
                s.icon = found.icon
                changed.append({"id": s.id, "name": s.name, "icon": found.icon, "source": found.source})
        elif not s.icon:
            unknown.append({"id": s.id, "name": s.name})
    db.commit()
    return {"updated": changed, "unknown": unknown}


def fill_missing_on_start() -> None:
    """Give existing services a logo as soon as the hub starts (offline matching only)."""
    from .db import SessionLocal

    try:
        with SessionLocal() as db:
            out = fill_missing(db)
        if out["updated"]:
            log.info("detected logos for %d services", len(out["updated"]))
    except Exception:  # noqa: BLE001 (never block start-up over logos)
        log.exception("logo detection at start-up failed")


# --- serving logo files ---------------------------------------------------------------


def fetch_logo(db: Session, path: str) -> IconCache | None:
    """A dashboard-icons file ("svg/plex.svg"), from the cache or the CDN (then cached)."""
    key = "di:" + path
    row = db.get(IconCache, key)
    if row:
        return row
    with _client() as client:
        for base in CDN_BASES:
            got = _get(client, f"{base}/{path}", MAX_ICON_BYTES)
            if not got:
                continue
            ctype = _sniff_image(got[0], got[1])
            if not ctype:
                continue
            row = IconCache(key=key, content_type=ctype, data=got[0], source_url=f"{base}/{path}")
            db.add(row)
            db.commit()
            return row
    return None
