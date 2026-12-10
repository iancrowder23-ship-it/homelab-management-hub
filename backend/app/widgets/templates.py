"""Service templates: "Add service → from template".

A template fills in a new service's icon, a widget of the right type, an HTTP monitor on the
app's usual port and a starter runbook. Adding one is a ``ServiceTemplate`` line below; the
widget key must exist in ``registry.REGISTRY`` (checked at import).

``port`` is the app's usual web port, used for the first link and the monitor when the user
only gives a host. ``health_path`` is appended to the monitor URL (a path that answers 200
without signing in).
"""

from dataclasses import asdict, dataclass

from .registry import REGISTRY


@dataclass
class ServiceTemplate:
    key: str
    name: str
    category: str
    icon: str
    port: int
    widget: str | None = None
    scheme: str = "http"
    health_path: str = "/"
    description: str = ""
    tags: tuple[str, ...] = ()
    update_notes: str = ""

    def meta(self) -> dict:
        d = asdict(self)
        d["tags"] = list(self.tags)
        return d


DOCKER_UPDATE = "docker compose pull && docker compose up -d"

TEMPLATES: list[ServiceTemplate] = [
    # Media management (the *arrs answer /ping without an API key).
    ServiceTemplate("sonarr", "Sonarr", "media", "sonarr", 8989, "sonarr", health_path="/ping",
                    description="TV series manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("radarr", "Radarr", "media", "radarr", 7878, "radarr", health_path="/ping",
                    description="Movie manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("lidarr", "Lidarr", "media", "lidarr", 8686, "lidarr", health_path="/ping",
                    description="Music manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("readarr", "Readarr", "media", "readarr", 8787, "readarr", health_path="/ping",
                    description="Book manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("prowlarr", "Prowlarr", "media", "prowlarr", 9696, "prowlarr", health_path="/ping",
                    description="Indexer manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("bazarr", "Bazarr", "media", "bazarr", 6767, "bazarr",
                    description="Subtitle manager", tags=("media", "arr"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("jellyseerr", "Jellyseerr", "media", "jellyseerr", 5055, "overseerr", health_path="/api/v1/status",
                    description="Media requests", tags=("media",), update_notes=DOCKER_UPDATE),
    # Media servers.
    ServiceTemplate("jellyfin", "Jellyfin", "media", "jellyfin", 8096, "jellyfin", health_path="/health",
                    description="Media server", tags=("media",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("plex", "Plex", "media", "plex", 32400, "plex", health_path="/identity",
                    description="Media server", tags=("media",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("emby", "Emby", "media", "emby", 8096, "emby", health_path="/emby/System/Ping",
                    description="Media server", tags=("media",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("tautulli", "Tautulli", "media", "tautulli", 8181, "tautulli", health_path="/status",
                    description="Plex statistics", tags=("media",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("immich", "Immich", "media", "immich", 2283, "immich", health_path="/api/server/ping",
                    description="Photo library", tags=("media", "photos"), update_notes=DOCKER_UPDATE),
    # Downloads.
    ServiceTemplate("sabnzbd", "SABnzbd", "downloads", "sabnzbd", 8080, "sabnzbd",
                    description="Usenet downloader", tags=("downloads",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("qbittorrent", "qBittorrent", "downloads", "qbittorrent", 8080, "qbittorrent",
                    description="Torrent client", tags=("downloads",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("transmission", "Transmission", "downloads", "transmission", 9091, "transmission",
                    description="Torrent client", tags=("downloads",), update_notes=DOCKER_UPDATE),
    # Network.
    ServiceTemplate("pihole", "Pi-hole", "network", "pi-hole", 80, "pihole", health_path="/admin/",
                    description="DNS ad blocker", tags=("network", "dns"),
                    update_notes="pihole -up (bare metal) or pull the new image (Docker)"),
    ServiceTemplate("adguard", "AdGuard Home", "network", "adguard-home", 3000, "adguard",
                    description="DNS ad blocker", tags=("network", "dns"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("npm", "Nginx Proxy Manager", "network", "nginx-proxy-manager", 81, "npm",
                    description="Reverse proxy", tags=("network", "proxy"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("traefik", "Traefik", "network", "traefik", 8080, "traefik", health_path="/ping",
                    description="Reverse proxy", tags=("network", "proxy"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("unifi", "UniFi Network", "network", "unifi", 8443, "unifi", scheme="https",
                    description="Network controller", tags=("network",)),
    # Home and productivity.
    ServiceTemplate("homeassistant", "Home Assistant", "home", "home-assistant", 8123, "homeassistant",
                    description="Home automation", tags=("home",),
                    update_notes="Settings → System → Updates (HA OS), or pull the new image (Docker)"),
    ServiceTemplate("frigate", "Frigate", "home", "frigate", 5000, "frigate", health_path="/api/version",
                    description="NVR", tags=("home", "cameras"), update_notes=DOCKER_UPDATE),
    ServiceTemplate("nextcloud", "Nextcloud", "productivity", "nextcloud", 80, "nextcloud", health_path="/status.php",
                    description="Files and calendar", tags=("files",)),
    ServiceTemplate("paperless", "Paperless-ngx", "productivity", "paperless-ngx", 8000, "paperless",
                    description="Document archive", tags=("documents",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("syncthing", "Syncthing", "productivity", "syncthing", 8384, "syncthing", health_path="/rest/noauth/health",
                    description="File sync", tags=("files",)),
    # Infrastructure.
    ServiceTemplate("portainer", "Portainer", "infrastructure", "portainer", 9443, "portainer", scheme="https",
                    health_path="/api/system/status", description="Docker management", tags=("docker",)),
    ServiceTemplate("uptimekuma", "Uptime Kuma", "infrastructure", "uptime-kuma", 3001, "uptimekuma",
                    description="Status monitoring", tags=("monitoring",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("pbs", "Proxmox Backup Server", "infrastructure", "proxmox", 8007, "pbs", scheme="https",
                    description="Backups", tags=("backup",), update_notes="apt update && apt full-upgrade"),
    ServiceTemplate("truenas", "TrueNAS", "infrastructure", "truenas", 443, "truenas", scheme="https",
                    description="NAS", tags=("storage",), update_notes="System → Update"),
    ServiceTemplate("grafana", "Grafana", "infrastructure", "grafana", 3000, None, health_path="/api/health",
                    description="Dashboards", tags=("monitoring",), update_notes=DOCKER_UPDATE),
    ServiceTemplate("prometheus", "Prometheus", "infrastructure", "prometheus", 9090, "prometheus", health_path="/-/healthy",
                    description="Metrics", tags=("monitoring",), update_notes=DOCKER_UPDATE),
]

TEMPLATE_MAP: dict[str, ServiceTemplate] = {t.key: t for t in TEMPLATES}

for _t in TEMPLATES:  # a typo here should fail at startup, not when someone picks the template
    assert _t.widget is None or _t.widget in REGISTRY, f"template {_t.key}: unknown widget {_t.widget!r}"


def runbook(t: ServiceTemplate, name: str) -> str:
    """Starter runbook doc for a service made from a template."""
    update = t.update_notes or "_How do you update it?_"
    return (
        f"# {name}\n\n{t.description or t.name}.\n\n"
        "## Where it runs\n\n- Host / guest:\n- Config and data:\n- Compose file / install method:\n\n"
        f"## Updating\n\n{update}\n\n"
        "## Backups\n\n- What is backed up, where, and how to restore it.\n\n"
        "## Troubleshooting\n\n- Logs:\n- Common problems:\n"
    )
