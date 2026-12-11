"""Import from and export to Homepage (gethomepage.dev) config files.

Import takes ``services.yaml``, ``widgets.yaml`` and ``bookmarks.yaml`` (any of them), builds a
*plan* of what would be created, and shows it before anything changes. Applying the same files
creates the plan. Nothing is ever overwritten: a group with the same name is reused, and a
service or bookmark that already exists (same name, ignoring case) is skipped, so importing
twice is harmless.

Homepage widget types are mapped to hub widget types through ``WIDGETS``. A widget the hub has
no type for is listed as unmatched rather than dropped silently. Secret values written as
Homepage substitutions (``{{HOMEPAGE_VAR_...}}`` / ``{{HOMEPAGE_FILE_...}}``) can't be resolved
here, so the widget is created without them and the plan says which ones to fill in.

Export writes the hub's groups, services, header widgets and bookmarks back out in Homepage's
format, without secrets: each secret field becomes a ``{{HOMEPAGE_VAR_...}}`` placeholder.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import yaml
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .crypto import decrypt_json, encrypt_json
from .logos import detect_local
from .models import Bookmark, Monitor, Service, ServiceGroup, Widget
from .widgets.registry import REGISTRY, secret_field_names

WIDGET_PURPOSE = "widget"  # same purpose string as routers/widgets.py
LINK_URL = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://\S+$")
SUBSTITUTION = re.compile(r"\{\{\s*HOMEPAGE_(VAR|FILE)_[A-Za-z0-9_]+\s*\}\}")


class HomepageError(Exception):
    pass


@dataclass(frozen=True)
class WidgetMap:
    hub: str
    # Homepage field -> hub field. url, key, username and password map to themselves unless
    # listed here; any other field not listed is ignored.
    fields: dict[str, str] = field(default_factory=dict)
    note: str | None = None


_SAME = {"url": "url", "key": "key", "username": "username", "password": "password"}

# Homepage service widget type -> hub widget type. Keys are Homepage's ``type`` values.
WIDGETS: dict[str, WidgetMap] = {
    **{t: WidgetMap(t) for t in (
        "sonarr", "radarr", "lidarr", "readarr", "prowlarr", "bazarr", "overseerr", "jellyfin", "emby", "plex",
        "tautulli", "immich", "sabnzbd", "qbittorrent", "pihole", "adguard", "npm", "traefik", "gluetun",
        "healthchecks", "prometheus", "scrutiny", "truenas", "nextcloud", "frigate", "miniflux", "portainer",
        "homeassistant", "unifi",
    )},
    "jellyseerr": WidgetMap("overseerr"),
    "transmission": WidgetMap("transmission", {"rpcUrl": "rpc_path"}),
    "unifi_console": WidgetMap("unifi", {"site": "site"}),
    "uptimekuma": WidgetMap("uptimekuma", {"slug": "slug"}),
    "glances": WidgetMap(
        "glances", {"version": "api_version"}, note="the hub's Glances widget shows the quick-look summary; Homepage's metric option isn't used"
    ),
    "changedetectionio": WidgetMap("changedetection"),
    "proxmoxbackupserver": WidgetMap("pbs", {"username": "token_id", "password": "key"}),
    "paperlessngx": WidgetMap("paperless"),
    "speedtest": WidgetMap("speedtest"),
    "customapi": WidgetMap("custom_api", {"method": "method"}),
    "proxmox": WidgetMap("proxmox", {}, note="uses the hub's own Proxmox connections (Settings → Proxmox), not this widget's login"),
}
# Fields that only exist under a different name in the hub for every widget.
_EXTRA_FIELDS = {"slug", "site"}

# widgets.yaml (Homepage's "information widgets") -> hub header widgets.
SEARCH_ENGINES = {
    "google": "https://www.google.com/search?q=",
    "duckduckgo": "https://duckduckgo.com/?q=",
    "bing": "https://www.bing.com/search?q=",
    "brave": "https://search.brave.com/search?q=",
    "baidu": "https://www.baidu.com/s?wd=",
    "startpage": "https://www.startpage.com/do/search?q=",
}


# --- YAML parsing -------------------------------------------------------------------


def _load(text: str | None, name: str) -> Any:
    if not text or not text.strip():
        return None
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        where = f" (line {mark.line + 1})" if mark else ""
        raise HomepageError(f"{name} isn't valid YAML{where}") from exc
    if data is None:
        return None
    if not isinstance(data, list):
        raise HomepageError(f"{name} should be a list, like Homepage's own file")
    return data


def _single(entry: Any, name: str) -> tuple[str, Any]:
    """Homepage lists are made of one-key mappings: ``- Name: value``."""
    if not isinstance(entry, dict) or len(entry) != 1:
        raise HomepageError(f"{name}: expected entries like '- Name: ...', got {str(entry)[:60]!r}")
    key, value = next(iter(entry.items()))
    return str(key), value


def _is_substitution(v: Any) -> bool:
    return isinstance(v, str) and bool(SUBSTITUTION.search(v))


def _url(v: Any) -> str | None:
    return v.strip() if isinstance(v, str) and LINK_URL.match(v.strip()) else None


def _host(v: Any) -> str | None:
    """A ping target: Homepage accepts a host name or a URL."""
    if not isinstance(v, str) or not v.strip():
        return None
    v = v.strip()
    return urlsplit(v).hostname if "://" in v else v


# --- the plan -----------------------------------------------------------------------


@dataclass
class WidgetPlan:
    homepage_type: str
    hub_type: str | None
    title: str | None = None
    config: dict = field(default_factory=dict)  # secret values included; never sent to the browser
    needs: list[str] = field(default_factory=list)  # secret fields to fill in after importing
    note: str | None = None
    skip: bool = False  # a header widget of this type already exists

    def public(self) -> dict:
        return {"homepage_type": self.homepage_type, "hub_type": self.hub_type, "needs": self.needs,
                "note": self.note, "skip": self.skip}


@dataclass
class ServicePlan:
    group: str
    name: str
    url: str | None
    icon: str | None
    description: str | None
    exists: bool
    widgets: list[WidgetPlan] = field(default_factory=list)
    monitors: list[dict] = field(default_factory=list)  # {type, target, name}
    notes: list[str] = field(default_factory=list)

    def public(self) -> dict:
        return {"group": self.group, "name": self.name, "url": self.url, "icon": self.icon,
                "description": self.description, "exists": self.exists,
                "widgets": [w.public() for w in self.widgets], "monitors": self.monitors, "notes": self.notes}


@dataclass
class Plan:
    groups: list[dict] = field(default_factory=list)  # {name, exists}
    services: list[ServicePlan] = field(default_factory=list)
    header_widgets: list[WidgetPlan] = field(default_factory=list)
    bookmarks: list[dict] = field(default_factory=list)  # {category, name, url, icon, abbr, description, exists}
    warnings: list[str] = field(default_factory=list)

    def public(self) -> dict:
        unmatched = [
            {"where": s.name, "homepage_type": w.homepage_type, "note": w.note}
            for s in self.services if not s.exists for w in s.widgets if w.hub_type is None
        ] + [{"where": "Header", "homepage_type": w.homepage_type, "note": w.note} for w in self.header_widgets if w.hub_type is None]
        new_services = [s for s in self.services if not s.exists]
        return {
            "groups": self.groups,
            "services": [s.public() for s in self.services],
            "header_widgets": [w.public() for w in self.header_widgets],
            "bookmarks": self.bookmarks,
            "unmatched": unmatched,
            "warnings": self.warnings,
            "summary": {
                "groups": sum(1 for g in self.groups if not g["exists"]),
                "services": len(new_services),
                "services_skipped": len(self.services) - len(new_services),
                "widgets": sum(1 for s in new_services for w in s.widgets if w.hub_type)
                + sum(1 for w in self.header_widgets if w.hub_type and not w.skip),
                "monitors": sum(len(s.monitors) for s in new_services),
                "bookmarks": sum(1 for b in self.bookmarks if not b["exists"]),
                "bookmarks_skipped": sum(1 for b in self.bookmarks if b["exists"]),
                "unmatched": len(unmatched),
            },
        }


def _service_widget(raw: Any) -> WidgetPlan:
    if not isinstance(raw, dict) or not raw.get("type"):
        return WidgetPlan(str(raw)[:40], None, note="widget has no type")
    hp_type = str(raw["type"])
    m = WIDGETS.get(hp_type)
    if not m:
        return WidgetPlan(hp_type, None, note="the hub has no widget of this type yet; add a Custom API widget instead")
    defn = REGISTRY[m.hub]
    names = {f.name for f in defn.fields}
    secrets = secret_field_names(m.hub)
    mapping = {**{k: v for k, v in _SAME.items() if v in names}, **{k: k for k in _EXTRA_FIELDS if k in names}, **m.fields}
    config: dict = {}
    needs: list[str] = []
    for hp_field, hub_field in mapping.items():
        if hp_field not in raw or hub_field not in names:
            continue
        v = raw[hp_field]
        if _is_substitution(v):
            if hub_field in secrets:
                needs.append(hub_field)
            continue  # a non-secret substitution (rare) is left for the form's default
        config[hub_field] = v if isinstance(v, (bool, int, float)) else str(v)
    if m.hub == "custom_api":
        config["stats"] = _custom_api_stats(raw.get("mappings"))
        headers = raw.get("headers")
        if isinstance(headers, dict):
            if any(_is_substitution(v) for v in headers.values()):
                needs.append("headers")
            else:
                config["headers"] = {str(k): str(v) for k, v in headers.items()}
    for f in defn.fields:
        if f.secret and f.required and f.name not in config and f.name not in needs:
            needs.append(f.name)
    return WidgetPlan(hp_type, m.hub, config=config, needs=needs, note=m.note)


FORMATS = {"number": "number", "float": "number", "percent": "percent", "bytes": "bytes", "bitrate": "bytes_per_sec",
           "text": "text", "duration": "duration_s"}


def _custom_api_stats(mappings: Any) -> list[dict]:
    out = []
    for mp in mappings if isinstance(mappings, list) else []:
        if not isinstance(mp, dict) or "field" not in mp:
            continue
        f = mp["field"]
        parts: list[str] = []
        while isinstance(f, dict) and len(f) == 1:  # {a: {b: c}} is a.b.c
            k, f = next(iter(f.items()))
            parts.append(str(k))
        parts.append(str(f))
        path = ".".join(parts)
        out.append({"label": str(mp.get("label") or path), "path": path, "fmt": FORMATS.get(str(mp.get("format")), "text")})
    return out


def _header_widget(entry: Any) -> WidgetPlan:
    hp_type, opts = _single(entry, "widgets.yaml")
    opts = opts if isinstance(opts, dict) else {}
    if hp_type == "datetime":
        fmt = opts.get("format") if isinstance(opts.get("format"), dict) else {}
        return WidgetPlan(hp_type, "clock", config={"format24": fmt.get("hour12") is False})
    if hp_type == "greeting":
        text = str(opts.get("text") or "").strip()
        if not text:
            return WidgetPlan(hp_type, None, note="greeting has no text")
        return WidgetPlan(hp_type, "markdown", config={"content": f"## {text}"}, note="imported as a Markdown note")
    if hp_type == "search":
        provider = opts.get("provider")
        provider = provider[0] if isinstance(provider, list) and provider else provider
        engine = opts.get("url") if provider == "custom" else SEARCH_ENGINES.get(str(provider or "duckduckgo"))
        return WidgetPlan(hp_type, "search", config={"engine": engine} if engine else {})
    if hp_type in ("glances", "unifi_console"):
        w = _service_widget({"type": hp_type, **opts})
        return w
    return WidgetPlan(hp_type, None, note="no matching header widget in the hub")


def build_plan(db: Session, services_yaml: str | None, widgets_yaml: str | None, bookmarks_yaml: str | None) -> Plan:
    services = _load(services_yaml, "services.yaml")
    info = _load(widgets_yaml, "widgets.yaml")
    marks = _load(bookmarks_yaml, "bookmarks.yaml")
    if services is None and info is None and marks is None:
        raise HomepageError("paste or upload at least one of services.yaml, widgets.yaml or bookmarks.yaml")

    plan = Plan()
    existing_groups = {g.name.lower() for g in db.scalars(select(ServiceGroup))}
    existing_services = {n.lower() for n in db.scalars(select(Service.name))}
    existing_marks = {(c.lower(), n.lower()) for c, n in db.execute(select(Bookmark.category, Bookmark.name))}
    seen_groups: set[str] = set()
    seen_services: set[str] = set()

    def add_group(name: str) -> None:
        if name.lower() not in seen_groups:
            seen_groups.add(name.lower())
            plan.groups.append({"name": name, "exists": name.lower() in existing_groups})

    def walk_group(name: str, entries: Any) -> None:
        add_group(name)
        for entry in entries if isinstance(entries, list) else []:
            svc_name, body = _single(entry, f"services.yaml › {name}")
            if isinstance(body, list):  # a nested group; the hub's groups are flat
                plan.warnings.append(f"“{svc_name}” inside “{name}” is a nested group; it becomes a group of its own")
                walk_group(svc_name, body)
                continue
            body = body if isinstance(body, dict) else {}
            href = body.get("href")
            sp = ServicePlan(
                group=name, name=svc_name[:128], url=_url(href),
                icon=str(body["icon"])[:512] if body.get("icon") else None,
                description=str(body["description"]) if body.get("description") else None,
                exists=svc_name.lower() in existing_services or svc_name.lower() in seen_services,
            )
            seen_services.add(svc_name.lower())
            if href and not sp.url:
                sp.notes.append(f"href {str(href)[:60]!r} isn't a full URL and was left out")
            raw_widgets = body.get("widgets") if isinstance(body.get("widgets"), list) else []
            if isinstance(body.get("widget"), dict):
                raw_widgets = [body["widget"], *raw_widgets]
            sp.widgets = [_service_widget(w) for w in raw_widgets]
            if site := _url(body.get("siteMonitor")):
                sp.monitors.append({"type": "http", "target": site, "name": "Site monitor"})
            if ping := _host(body.get("ping")):
                sp.monitors.append({"type": "ping", "target": ping, "name": "Ping"})
            if body.get("server") or body.get("container"):
                sp.notes.append("Docker status (server/container) isn't imported")
            plan.services.append(sp)

    for entry in services or []:
        gname, entries = _single(entry, "services.yaml")
        walk_group(gname[:128], entries)

    existing_header = {t for t in db.scalars(select(Widget.type).where(Widget.service_id.is_(None)))}
    for entry in info or []:
        w = _header_widget(entry)
        if w.hub_type and w.hub_type in existing_header:
            w.skip = True
            w.note = "a header widget of this type already exists"
        plan.header_widgets.append(w)

    seen_marks: set[tuple[str, str]] = set()
    for entry in marks or []:
        cat, items = _single(entry, "bookmarks.yaml")
        for item in items if isinstance(items, list) else []:
            name, body = _single(item, f"bookmarks.yaml › {cat}")
            body = body[0] if isinstance(body, list) and body else body
            body = body if isinstance(body, dict) else {}
            url = _url(body.get("href"))
            if not url:
                plan.warnings.append(f"bookmark “{name}” has no full URL and was left out")
                continue
            key = (cat.lower(), name.lower())
            plan.bookmarks.append({
                "category": cat[:128], "name": name[:128], "url": url,
                "icon": str(body["icon"])[:512] if body.get("icon") else None,
                "abbr": str(body["abbr"])[:4] if body.get("abbr") else None,
                "description": str(body["description"]) if body.get("description") else None,
                "exists": key in existing_marks or key in seen_marks,
            })
            seen_marks.add(key)
    return plan


def apply_plan(db: Session, plan: Plan, user_id: int | None, slugify) -> dict:
    """Create everything new in the plan. ``slugify(db, name)`` is the services router's."""
    groups = {g.name.lower(): g for g in db.scalars(select(ServiceGroup))}
    gpos = db.scalar(select(func.max(ServiceGroup.position))) or 0
    for g in plan.groups:
        if g["name"].lower() not in groups:
            gpos += 1
            grp = ServiceGroup(name=g["name"], position=gpos)
            db.add(grp)
            groups[g["name"].lower()] = grp
    db.flush()

    spos: dict[int, int] = {}
    created = {"groups": sum(1 for g in plan.groups if not g["exists"]), "services": 0, "widgets": 0, "monitors": 0, "bookmarks": 0}
    for sp in plan.services:
        if sp.exists:
            continue
        grp = groups[sp.group.lower()]
        if grp.id not in spos:
            spos[grp.id] = db.scalar(select(func.max(Service.position)).where(Service.group_id == grp.id)) or 0
        spos[grp.id] += 1
        s = Service(
            name=sp.name, slug=slugify(db, sp.name), group_id=grp.id, position=spos[grp.id], icon=sp.icon,
            icon_auto=not sp.icon, description=sp.description, url=sp.url, links=[{"label": "Web UI", "url": sp.url, "icon": None}] if sp.url else [],
            created_by=user_id,
        )
        db.add(s)
        db.flush()
        created["services"] += 1
        for pos, w in enumerate(x for x in sp.widgets if x.hub_type):
            db.add(_widget_row(w, s.id, pos))
            created["widgets"] += 1
        if not s.icon:
            s.icon = detect_local(name=sp.name, urls=[sp.url] if sp.url else [], description=sp.description,
                                  widget_types=[w.hub_type for w in sp.widgets if w.hub_type]).icon
        for m in sp.monitors:
            db.add(Monitor(service_id=s.id, name=m["name"], type=m["type"], target=m["target"]))
            created["monitors"] += 1
    hpos = db.scalar(select(func.max(Widget.position)).where(Widget.service_id.is_(None))) or 0
    for w in plan.header_widgets:
        if w.hub_type and not w.skip:
            hpos += 1
            db.add(_widget_row(w, None, hpos))
            created["widgets"] += 1
    bpos = db.scalar(select(func.max(Bookmark.position))) or 0
    for b in plan.bookmarks:
        if not b["exists"]:
            bpos += 1
            db.add(Bookmark(**{k: v for k, v in b.items() if k != "exists"}, position=bpos))
            created["bookmarks"] += 1
    db.commit()
    return created


def _widget_row(w: WidgetPlan, service_id: int | None, position: int) -> Widget:
    secret_names = secret_field_names(w.hub_type)
    plain = {k: v for k, v in w.config.items() if k not in secret_names}
    secrets = {k: v for k, v in w.config.items() if k in secret_names and v not in (None, "")}
    return Widget(
        type=w.hub_type, service_id=service_id, area="card" if service_id else "header", config=plain,
        secret_config_enc=encrypt_json(secrets, WIDGET_PURPOSE) if secrets else None, position=position,
    )


# --- export -------------------------------------------------------------------------

# hub widget type -> Homepage type, and hub field -> Homepage field where they differ.
_EXPORT_TYPES: dict[str, tuple[str, dict[str, str]]] = {}
for _hp, _m in WIDGETS.items():
    if _m.hub not in _EXPORT_TYPES or _hp == _m.hub:
        _EXPORT_TYPES[_m.hub] = (_hp, {hub: hp for hp, hub in _m.fields.items()})
_EXPORT_TYPES["unifi"] = ("unifi", {})
_EXPORT_TYPES.pop("proxmox", None)  # needs a Proxmox login in Homepage that the hub doesn't keep


def _env_name(*parts: str) -> str:
    return "HOMEPAGE_VAR_" + "_".join(re.sub(r"[^A-Za-z0-9]+", "_", p).strip("_").upper() for p in parts)


def _export_widget(w: Widget, owner: str, fallback_url: str | None) -> dict | None:
    if w.type == "custom_api":
        cfg = w.config or {}
        out: dict = {"type": "customapi", "url": cfg.get("url")}
        if cfg.get("method"):
            out["method"] = cfg["method"]
        stats = cfg.get("stats") or []
        if isinstance(stats, str):
            try:
                stats = json.loads(stats or "[]")
            except ValueError:
                stats = []
        out["mappings"] = [{"field": s.get("path"), "label": s.get("label")} for s in stats if isinstance(s, dict)]
        if "headers" in (decrypt_json(w.secret_config_enc, WIDGET_PURPOSE, {}) or {}):
            out["headers"] = {"Authorization": "{{" + _env_name(owner, "headers") + "}}"}
        return out
    if w.type not in _EXPORT_TYPES:
        return None
    hp_type, rename = _EXPORT_TYPES[w.type]
    out = {"type": hp_type}
    cfg = dict(w.config or {})
    if not cfg.get("url") and fallback_url:
        cfg["url"] = fallback_url  # Homepage needs it; the hub falls back to the service URL
    for k, v in cfg.items():
        if v in (None, "") or k == "insecure":
            continue
        out[rename.get(k, k)] = v
    set_secrets = decrypt_json(w.secret_config_enc, WIDGET_PURPOSE, {}) or {}
    for name in sorted(secret_field_names(w.type)):
        if set_secrets.get(name) not in (None, ""):
            out[rename.get(name, name)] = "{{" + _env_name(owner, name) + "}}"
    return out


def _dump(data: list, header: str) -> str:
    body = yaml.safe_dump(data, sort_keys=False, allow_unicode=True, default_flow_style=False) if data else "[]\n"
    return header + body


def export_services(db: Session) -> str:
    groups = list(db.scalars(select(ServiceGroup).order_by(ServiceGroup.position, ServiceGroup.id)))
    services = list(db.scalars(select(Service).order_by(Service.position, Service.id)))
    widgets: dict[int, list[Widget]] = {}
    for w in db.scalars(select(Widget).where(Widget.service_id.is_not(None)).order_by(Widget.position, Widget.id)):
        widgets.setdefault(w.service_id, []).append(w)
    monitors: dict[int, list[Monitor]] = {}
    for m in db.scalars(select(Monitor).where(Monitor.service_id.is_not(None)).order_by(Monitor.id)):
        monitors.setdefault(m.service_id, []).append(m)

    def entry(s: Service) -> dict:
        body: dict = {}
        if s.url:
            body["href"] = s.url
        if s.icon:
            body["icon"] = s.icon
        if s.description:
            body["description"] = s.description
        mons = monitors.get(s.id, [])
        if http := next((m for m in mons if m.type == "http"), None):
            body["siteMonitor"] = http.target
        if ping := next((m for m in mons if m.type == "ping"), None):
            body["ping"] = ping.target
        exported = [x for x in (_export_widget(w, s.slug, s.url) for w in widgets.get(s.id, [])) if x]
        if len(exported) == 1:
            body["widget"] = exported[0]
        elif exported:
            body["widgets"] = exported
        return {s.name: body}

    out = [{g.name: [entry(s) for s in services if s.group_id == g.id]} for g in groups]
    ungrouped = [entry(s) for s in services if s.group_id is None]
    if ungrouped:
        out.append({"Ungrouped": ungrouped})
    return _dump(out, "# Exported from Homelab Hub. Secrets are left out: set the HOMEPAGE_VAR_* values\n"
                      "# in Homepage's environment, or fill them in after importing into another hub.\n")


def export_widgets(db: Session) -> str:
    out = []
    for w in db.scalars(select(Widget).where(Widget.service_id.is_(None)).order_by(Widget.position, Widget.id)):
        cfg = w.config or {}
        if w.type == "clock":
            out.append({"datetime": {"format": {"timeStyle": "short", "hour12": not cfg.get("format24")}}})
        elif w.type == "search":
            engine = cfg.get("engine")
            provider = next((k for k, v in SEARCH_ENGINES.items() if v == engine), None)
            out.append({"search": {"provider": provider or "custom", **({"url": engine} if engine and not provider else {}),
                                   "target": "_blank"}})
        elif w.type in ("glances", "unifi") and (x := _export_widget(w, f"header {w.type}", None)):
            x.pop("type")
            out.append({"glances" if w.type == "glances" else "unifi_console": x})
    return _dump(out, "# Exported from Homelab Hub: header widgets Homepage also has.\n")


def export_bookmarks(db: Session) -> str:
    cats: dict[str, list] = {}
    for b in db.scalars(select(Bookmark).order_by(Bookmark.position, Bookmark.id)):
        body: dict = {"href": b.url}
        for k in ("abbr", "icon", "description"):
            if getattr(b, k):
                body[k] = getattr(b, k)
        cats.setdefault(b.category, []).append({b.name: [body]})
    return _dump([{c: items} for c, items in cats.items()], "# Exported from Homelab Hub.\n")


EXPORTS = {"services": export_services, "widgets": export_widgets, "bookmarks": export_bookmarks}
