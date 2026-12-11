"""Container image updates: is a newer image published under the tag a container runs?

Containers come from every Docker and Portainer containers widget. For each container the hub
reads the local image's RepoDigests (the socket proxy needs IMAGES=1) and asks the image's
registry for the digest the tag points to now (a HEAD request, which Docker Hub doesn't count
against its pull limit). Different digest: an update is out. Without image access it compares
the platform manifest's config digest with the container's image id instead (two GETs).

Registry answers are cached for six hours; the last full result is kept in app_settings
("image_updates") so the Updates page opens instantly. Nothing is pulled or restarted: updating
stays a recipe or your own `docker compose pull`.
"""

from __future__ import annotations

import asyncio
import re
import time
from datetime import UTC, datetime

import httpx
from sqlalchemy import select

from .crypto import decrypt_json
from .db import SessionLocal
from .models import AppSetting, Service, Widget
from .widgets.engine import WidgetError, fetch_json
from .widgets.registry import REGISTRY

KEY = "image_updates"
CACHE_SECONDS = 6 * 3600
ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])
_digests: dict[str, tuple[float, str]] = {}
WIDGET_TYPES = ("docker", "portainer_containers")
IMAGE_PATH = {"docker": "/images/{image}/json", "portainer_containers": "/api/endpoints/{endpoint}/docker/images/{image}/json"}


class RegistryError(Exception):
    pass


def parse_ref(image: str) -> tuple[str, str, str] | None:
    """("registry host", "repository", "tag") for an image reference, None if pinned by digest."""
    if "@" in image:
        return None
    name, tag = image, "latest"
    last = image.rsplit("/", 1)[-1]
    if ":" in last:
        name, tag = image.rsplit(":", 1)
    first, _, rest = name.partition("/")
    if rest and ("." in first or ":" in first or first == "localhost"):
        host, repo = first, rest
    else:
        host, repo = "registry-1.docker.io", name
    if host in ("docker.io", "index.docker.io"):
        host = "registry-1.docker.io"
    if host == "registry-1.docker.io" and "/" not in repo:
        repo = f"library/{repo}"
    return host, repo, tag


_CHALLENGE = re.compile(r'(\w+)="([^"]*)"')


async def _token(client: httpx.AsyncClient, challenge: str, repo: str) -> str | None:
    if not challenge.lower().startswith("bearer"):
        return None
    params = dict(_CHALLENGE.findall(challenge))
    realm = params.pop("realm", None)
    if not realm:
        return None
    params.setdefault("scope", f"repository:{repo}:pull")
    r = await client.get(realm, params=params)
    if r.status_code >= 400:
        raise RegistryError(f"registry sign-in failed ({r.status_code})")
    data = r.json()
    return data.get("token") or data.get("access_token")


async def _manifest(client: httpx.AsyncClient, host: str, repo: str, ref: str, method: str) -> httpx.Response:
    url = f"https://{host}/v2/{repo}/manifests/{ref}"
    r = await client.request(method, url, headers={"Accept": ACCEPT})
    if r.status_code == 401:
        token = await _token(client, r.headers.get("www-authenticate", ""), repo)
        if token:
            client.headers["Authorization"] = f"Bearer {token}"
            r = await client.request(method, url, headers={"Accept": ACCEPT})
    if r.status_code == 404:
        raise RegistryError("the registry doesn't know this tag")
    if r.status_code >= 400:
        raise RegistryError(f"registry answered HTTP {r.status_code}")
    return r


async def remote_digest(image: str) -> str:
    ref = parse_ref(image)
    if not ref:
        raise RegistryError("pinned by digest")
    cached = _digests.get(image)
    if cached and time.time() - cached[0] < CACHE_SECONDS:
        return cached[1]
    host, repo, tag = ref
    async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
        r = await _manifest(client, host, repo, tag, "HEAD")
        digest = r.headers.get("docker-content-digest")
        if not digest:  # some registries only send it on GET
            r = await _manifest(client, host, repo, tag, "GET")
            digest = r.headers.get("docker-content-digest")
    if not digest:
        raise RegistryError("the registry didn't say which digest the tag has")
    _digests[image] = (time.time(), digest)
    return digest


async def config_digests(image: str) -> set[str]:
    """Fallback without image access: the config digests of the tag's amd64/arm64 manifests."""
    ref = parse_ref(image)
    if not ref:
        return set()
    host, repo, tag = ref
    out: set[str] = set()
    async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
        doc = (await _manifest(client, host, repo, tag, "GET")).json()
        manifests = doc.get("manifests")
        if manifests is None:
            if doc.get("config", {}).get("digest"):
                out.add(doc["config"]["digest"])
            return out
        for m in manifests:
            plat = m.get("platform") or {}
            if plat.get("os") == "linux" and plat.get("architecture") in ("amd64", "arm64"):
                sub = (await _manifest(client, host, repo, m["digest"], "GET")).json()
                if sub.get("config", {}).get("digest"):
                    out.add(sub["config"]["digest"])
    return out


def _sources() -> list[dict]:
    with SessionLocal() as db:
        services = {s.id: s for s in db.scalars(select(Service))}
        out = []
        for w in db.scalars(select(Widget).where(Widget.type.in_(WIDGET_TYPES)).order_by(Widget.service_id, Widget.position)):
            cfg = {**(w.config or {}), **(decrypt_json(w.secret_config_enc, "widget", {}) or {})}
            s = services.get(w.service_id) if w.service_id else None
            if not cfg.get("url") and w.type == "portainer_containers" and s:
                cfg["url"] = s.url
            out.append({"widget_id": w.id, "type": w.type, "title": w.title or REGISTRY[w.type].name, "cfg": cfg,
                        "service": {"id": s.id, "name": s.name, "slug": s.slug, "icon": s.icon} if s else None})
        return out


async def _check_container(src: dict, c: dict, image_access: dict) -> dict:
    names = [n.lstrip("/") for n in c.get("Names") or []]
    image = c.get("Image") or ""
    row = {"name": names[0] if names else (c.get("Id") or "")[:12], "image": image, "state": c.get("State"), "status": "unknown",
           "message": None}
    if image.startswith("sha256:") or not parse_ref(image):
        row["status"], row["message"] = "pinned", "runs a pinned or untagged image"
        return row
    defn = REGISTRY[src["type"]]
    local_digests: list[str] | None = None
    if image_access.get("ok", True):
        try:
            info = await fetch_json(defn, {**src["cfg"], "image": c.get("ImageID", "")}, IMAGE_PATH[src["type"]])
            local_digests = [d.split("@", 1)[1] for d in info.get("RepoDigests") or [] if "@" in d]
            image_access["ok"] = True
        except (WidgetError, httpx.HTTPError) as exc:
            image_access["ok"] = False
            image_access["error"] = str(exc)
    try:
        if local_digests is not None:
            if not local_digests:
                row["status"], row["message"] = "local", "built locally, so there's nothing to compare"
                return row
            remote = await remote_digest(image)
            row["status"] = "up_to_date" if remote in local_digests else "update"
        else:
            configs = await config_digests(image)
            row["status"] = "up_to_date" if c.get("ImageID") in configs else "update" if configs else "unknown"
    except (RegistryError, httpx.HTTPError, ValueError) as exc:
        row["message"] = str(exc) or exc.__class__.__name__
    return row


async def check_all() -> dict:
    sources = await asyncio.to_thread(_sources)
    out = []
    for src in sources:
        entry = {k: src[k] for k in ("widget_id", "type", "title", "service")}
        try:
            containers = await fetch_json(REGISTRY[src["type"]], src["cfg"], REGISTRY[src["type"]].requests["containers"])
            wanted = [p.strip().lower() for p in str(src["cfg"].get("filter") or "").split(",") if p.strip()]
            access: dict = {}
            rows = []
            for c in containers if isinstance(containers, list) else []:
                name = ((c.get("Names") or [""])[0] or "").lstrip("/").lower()
                if wanted and not any(p in name for p in wanted):
                    continue
                rows.append(await _check_container(src, c, access))
            rows.sort(key=lambda r: ({"update": 0, "unknown": 1}.get(r["status"], 2), r["name"]))
            entry.update(containers=rows, error=None,
                         note=None if access.get("ok", True) else "No image access (IMAGES=1 on the socket proxy is faster)")
        except Exception as exc:  # noqa: BLE001 - shown next to the source
            entry.update(containers=[], error=str(exc) or exc.__class__.__name__, note=None)
        out.append(entry)
    result = {"checked_at": datetime.now(UTC).isoformat(), "sources": out,
              "updates": sum(1 for s in out for c in s["containers"] if c["status"] == "update")}

    def save():
        with SessionLocal() as db:
            row = db.get(AppSetting, KEY)
            if row:
                row.value = result
            else:
                db.add(AppSetting(key=KEY, value=result))
            db.commit()

    await asyncio.to_thread(save)
    return result


def last_result() -> dict | None:
    with SessionLocal() as db:
        row = db.get(AppSetting, KEY)
        return row.value if row and row.value else None
