"""Widget types.

Most integrations are *declarative*: which requests to make, how to authenticate,
and which values to pull out of the JSON. Adding a new Homepage-style integration
is usually just another ``WidgetDef`` below; no new code.

Stat paths are dotted: the first segment names a request, the rest walks the JSON
(numeric segments index lists, -1 is the last item), e.g. ``"queue.totalCount"`` or
``"endpoints.0.Name"``. A ``*`` segment maps the rest of the path over every item of a list
or value of an object and yields a list: ``"hb.heartbeatList.*.-1.status"``.

Stat functions (lists; objects are treated as the list of their values):
  value                     the value at the path
  count                     number of items
  sum[:<field>]             sum of <field> (or of the items themselves)
  avg[:<field>]             average, likewise
  count_where:<f>=<v>       items whose <f> equals <v> (true/false/number/string); an empty
                            <f> compares the item itself (``count_where:=1``)
  first_where:<f>=<v>:<p>   <p> inside the first item whose <f> equals <v>

Request paths may contain ``{field}`` placeholders filled from the widget's settings
(``defaults`` supplies values for optional fields). A request can also be
``{"path": ..., "method": "POST", "json": {...}}`` for JSON-RPC style APIs.

Formats (applied in the browser): number, text, bytes, bytes_per_sec, percent (0-100),
ratio (0-1 shown as a percentage), duration_s.

``kind``:
  api       fetched by the backend with the engine in engine.py
  internal  computed by the backend from hub data (Proxmox, monitors)
  frontend  rendered entirely in the browser (clock, search, markdown, iframe)
"""

from dataclasses import asdict, dataclass, field


@dataclass
class FieldDef:
    name: str
    label: str
    secret: bool = False
    required: bool = True
    kind: str = "text"  # text | url | json | stats | textarea | bool | number
    placeholder: str | None = None
    help: str | None = None


@dataclass
class Stat:
    label: str
    path: str
    fn: str = "value"
    fmt: str = "number"


@dataclass
class WidgetDef:
    key: str
    name: str
    category: str
    kind: str = "api"
    description: str = ""
    icon: str | None = None
    fields: list[FieldDef] = field(default_factory=list)
    auth: dict = field(default_factory=lambda: {"type": "none"})
    requests: dict[str, str | dict] = field(default_factory=dict)
    stats: list[Stat] = field(default_factory=list)
    headers: dict[str, str] = field(default_factory=dict)
    defaults: dict[str, str] = field(default_factory=dict)  # values for optional fields used in paths

    def meta(self) -> dict:
        d = asdict(self)
        for internal in ("requests", "auth", "headers", "defaults"):
            d.pop(internal)
        return d


URL = FieldDef("url", "URL", kind="url", required=False, placeholder="defaults to the service URL")
INSECURE = FieldDef("insecure", "Skip TLS verification", kind="bool", required=False)


def api_key(label: str = "API key", **kw) -> FieldDef:
    return FieldDef("key", label, secret=True, **kw)


USERNAME_OPT = FieldDef("username", "Username", required=False)
PASSWORD_OPT = FieldDef("password", "Password", secret=True, required=False)


ARR_AUTH = {"type": "header", "name": "X-Api-Key", "field": "key"}

DEFS: list[WidgetDef] = [
    # --- media management ----------------------------------------------------
    WidgetDef(
        "sonarr", "Sonarr", "media", icon="sonarr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"wanted": "/api/v3/wanted/missing?pageSize=1", "queue": "/api/v3/queue/status", "series": "/api/v3/series"},
        stats=[Stat("Wanted", "wanted.totalRecords"), Stat("Queued", "queue.totalCount"), Stat("Series", "series", "count")],
    ),
    WidgetDef(
        "radarr", "Radarr", "media", icon="radarr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"queue": "/api/v3/queue/status", "movies": "/api/v3/movie"},
        stats=[
            Stat("Missing", "movies", "count_where:hasFile=false"),
            Stat("Queued", "queue.totalCount"),
            Stat("Movies", "movies", "count"),
        ],
    ),
    WidgetDef(
        "lidarr", "Lidarr", "media", icon="lidarr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"wanted": "/api/v1/wanted/missing?pageSize=1", "queue": "/api/v1/queue/status", "artists": "/api/v1/artist"},
        stats=[Stat("Wanted", "wanted.totalRecords"), Stat("Queued", "queue.totalCount"), Stat("Artists", "artists", "count")],
    ),
    WidgetDef(
        "readarr", "Readarr", "media", icon="readarr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"wanted": "/api/v1/wanted/missing?pageSize=1", "queue": "/api/v1/queue/status", "books": "/api/v1/book"},
        stats=[Stat("Wanted", "wanted.totalRecords"), Stat("Queued", "queue.totalCount"), Stat("Books", "books", "count")],
    ),
    WidgetDef(
        "prowlarr", "Prowlarr", "media", icon="prowlarr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"indexers": "/api/v1/indexer", "stats": "/api/v1/indexerstats"},
        stats=[
            Stat("Enabled", "indexers", "count_where:enable=true"),
            Stat("Grabs", "stats.indexers", "sum:numberOfGrabs"),
            Stat("Queries", "stats.indexers", "sum:numberOfQueries"),
        ],
    ),
    WidgetDef(
        "bazarr", "Bazarr", "media", icon="bazarr",
        fields=[URL, api_key(), INSECURE], auth={"type": "header", "name": "X-API-KEY", "field": "key"},
        requests={"badges": "/api/badges"},
        stats=[Stat("Missing episodes", "badges.episodes"), Stat("Missing movies", "badges.movies")],
    ),
    WidgetDef(
        "overseerr", "Overseerr / Jellyseerr", "media", icon="jellyseerr",
        fields=[URL, api_key(), INSECURE], auth=ARR_AUTH,
        requests={"count": "/api/v1/request/count"},
        stats=[
            Stat("Pending", "count.pending"),
            Stat("Approved", "count.approved"),
            Stat("Available", "count.available"),
        ],
    ),
    # --- media servers -------------------------------------------------------
    WidgetDef(
        "jellyfin", "Jellyfin", "media", icon="jellyfin",
        fields=[URL, api_key(), INSECURE], auth={"type": "header", "name": "X-Emby-Token", "field": "key"},
        requests={"counts": "/Items/Counts", "sessions": "/Sessions?activeWithinSeconds=600"},
        stats=[
            Stat("Movies", "counts.MovieCount"),
            Stat("Series", "counts.SeriesCount"),
            Stat("Episodes", "counts.EpisodeCount"),
            Stat("Playing", "sessions", "count_where:IsActive=true"),
        ],
    ),
    WidgetDef(
        "emby", "Emby", "media", icon="emby",
        fields=[URL, api_key(), INSECURE], auth={"type": "header", "name": "X-Emby-Token", "field": "key"},
        requests={"counts": "/emby/Items/Counts", "sessions": "/emby/Sessions"},
        stats=[Stat("Movies", "counts.MovieCount"), Stat("Series", "counts.SeriesCount"), Stat("Sessions", "sessions", "count")],
    ),
    WidgetDef(
        "plex", "Plex", "media", icon="plex",
        fields=[URL, FieldDef("key", "X-Plex-Token", secret=True), INSECURE],
        auth={"type": "query", "name": "X-Plex-Token", "field": "key"},
        headers={"Accept": "application/json"},
        requests={"sessions": "/status/sessions", "libraries": "/library/sections"},
        stats=[Stat("Streams", "sessions.MediaContainer.size"), Stat("Libraries", "libraries.MediaContainer.size")],
    ),
    WidgetDef(
        "tautulli", "Tautulli", "media", icon="tautulli",
        fields=[URL, api_key(), INSECURE], auth={"type": "query", "name": "apikey", "field": "key"},
        requests={"activity": "/api/v2?cmd=get_activity"},
        stats=[
            Stat("Streams", "activity.response.data.stream_count"),
            Stat("Transcodes", "activity.response.data.stream_count_transcode"),
            Stat("Bandwidth", "activity.response.data.total_bandwidth", fmt="number"),
        ],
    ),
    WidgetDef(
        "immich", "Immich", "media", icon="immich",
        fields=[URL, api_key(), INSECURE], auth={"type": "header", "name": "x-api-key", "field": "key"},
        requests={"stats": "/api/server/statistics"},
        stats=[Stat("Photos", "stats.photos"), Stat("Videos", "stats.videos"), Stat("Storage", "stats.usage", fmt="bytes")],
    ),
    # --- downloads -------------------------------------------------------------
    WidgetDef(
        "sabnzbd", "SABnzbd", "downloads", icon="sabnzbd",
        fields=[URL, api_key(), INSECURE], auth={"type": "query", "name": "apikey", "field": "key"},
        requests={"queue": "/api?mode=queue&output=json"},
        stats=[
            Stat("Speed", "queue.queue.speed", fmt="text"),
            Stat("Queue", "queue.queue.noofslots"),
            Stat("Time left", "queue.queue.timeleft", fmt="text"),
        ],
    ),
    WidgetDef(
        "qbittorrent", "qBittorrent", "downloads", icon="qbittorrent",
        fields=[URL, FieldDef("username", "Username", required=False, help="Leave blank if the WebUI bypasses auth for the hub's subnet"),
                PASSWORD_OPT, INSECURE],
        auth={"type": "qbittorrent"},
        requests={"transfer": "/api/v2/transfer/info", "torrents": "/api/v2/torrents/info"},
        stats=[
            Stat("Down", "transfer.dl_info_speed", fmt="bytes_per_sec"),
            Stat("Up", "transfer.up_info_speed", fmt="bytes_per_sec"),
            Stat("Downloading", "torrents", "count_where:state=downloading"),
            Stat("Torrents", "torrents", "count"),
        ],
    ),
    WidgetDef(
        "transmission", "Transmission", "downloads", icon="transmission",
        fields=[URL, USERNAME_OPT, PASSWORD_OPT, FieldDef("rpc_path", "RPC path", required=False, placeholder="/transmission/rpc"), INSECURE],
        auth={"type": "transmission"}, defaults={"rpc_path": "/transmission/rpc"},
        requests={"stats": {"path": "{rpc_path}", "method": "POST", "json": {"method": "session-stats"}}},
        stats=[
            Stat("Down", "stats.arguments.downloadSpeed", fmt="bytes_per_sec"),
            Stat("Up", "stats.arguments.uploadSpeed", fmt="bytes_per_sec"),
            Stat("Active", "stats.arguments.activeTorrentCount"),
            Stat("Torrents", "stats.arguments.torrentCount"),
        ],
    ),
    # --- network ---------------------------------------------------------------
    WidgetDef(
        "pihole", "Pi-hole (v6)", "network", icon="pi-hole",
        fields=[URL, FieldDef("key", "App password", secret=True, help="Settings → Web interface/API → App password"), INSECURE],
        auth={"type": "pihole6", "field": "key"},
        requests={"summary": "/api/stats/summary"},
        stats=[
            Stat("Queries", "summary.queries.total"),
            Stat("Blocked", "summary.queries.blocked"),
            Stat("Blocked %", "summary.queries.percent_blocked", fmt="percent"),
            Stat("Gravity", "summary.gravity.domains_being_blocked"),
        ],
    ),
    WidgetDef(
        "adguard", "AdGuard Home", "network", icon="adguard-home",
        fields=[URL, FieldDef("username", "Username"), FieldDef("password", "Password", secret=True), INSECURE],
        auth={"type": "basic", "user_field": "username", "pass_field": "password"},
        requests={"stats": "/control/stats"},
        stats=[
            Stat("Queries", "stats.num_dns_queries"),
            Stat("Blocked", "stats.num_blocked_filtering"),
            Stat("Latency ms", "stats.avg_processing_time"),
        ],
    ),
    WidgetDef(
        "npm", "Nginx Proxy Manager", "network", icon="nginx-proxy-manager",
        fields=[URL, FieldDef("username", "Email"), FieldDef("password", "Password", secret=True), INSECURE],
        auth={"type": "npm", "user_field": "username", "pass_field": "password"},
        requests={"proxies": "/api/nginx/proxy-hosts", "certs": "/api/nginx/certificates"},
        stats=[
            Stat("Proxy hosts", "proxies", "count"),
            Stat("Enabled", "proxies", "count_where:enabled=true"),
            Stat("Certificates", "certs", "count"),
        ],
    ),
    WidgetDef(
        "unifi", "UniFi Network", "network", icon="unifi",
        description="UniFi OS consoles and self-hosted controllers.",
        fields=[URL, FieldDef("username", "Username", help="A local UniFi account (no 2FA), read-only is enough"),
                FieldDef("password", "Password", secret=True), FieldDef("site", "Site", required=False, placeholder="default"), INSECURE],
        auth={"type": "unifi"}, defaults={"site": "default"},
        requests={"health": "{prefix}/api/s/{site}/stat/health"},
        stats=[
            Stat("Wi-Fi clients", "health.data", "first_where:subsystem=wlan:num_user"),
            Stat("Wired clients", "health.data", "first_where:subsystem=lan:num_user"),
            Stat("APs", "health.data", "first_where:subsystem=wlan:num_ap"),
            Stat("WAN", "health.data", "first_where:subsystem=wan:status", fmt="text"),
        ],
    ),
    WidgetDef(
        "traefik", "Traefik", "network", icon="traefik",
        fields=[URL, USERNAME_OPT, PASSWORD_OPT, INSECURE],
        auth={"type": "basic", "user_field": "username", "pass_field": "password", "optional": True},
        requests={"overview": "/api/overview"},
        stats=[
            Stat("Routers", "overview.http.routers.total"),
            Stat("Services", "overview.http.services.total"),
            Stat("Errors", "overview.http.routers.errors"),
        ],
    ),
    WidgetDef(
        "gluetun", "Gluetun", "network", icon="gluetun",
        description="VPN public IP from the Gluetun control server (port 8000).",
        fields=[URL, api_key("API key", required=False, help="If the control server requires one"), INSECURE],
        auth={"type": "header", "name": "X-API-Key", "field": "key", "optional": True},
        requests={"ip": "/v1/publicip/ip"},
        stats=[Stat("Public IP", "ip.public_ip", fmt="text"), Stat("Country", "ip.country", fmt="text")],
    ),
    # --- monitoring --------------------------------------------------------------
    WidgetDef(
        "uptimekuma", "Uptime Kuma", "monitoring", icon="uptime-kuma",
        description="Reads a public status page.",
        fields=[URL, FieldDef("slug", "Status page slug", placeholder="default"), INSECURE],
        requests={"hb": "/api/status-page/heartbeat/{slug}"},
        stats=[
            Stat("Up", "hb.heartbeatList.*.-1.status", "count_where:=1"),
            Stat("Down", "hb.heartbeatList.*.-1.status", "count_where:=0"),
            Stat("Uptime 24h", "hb.uptimeList", "avg", fmt="ratio"),
        ],
    ),
    WidgetDef(
        "healthchecks", "Healthchecks", "monitoring", icon="healthchecks",
        fields=[URL, api_key("API key (read-only works)"), INSECURE],
        auth={"type": "header", "name": "X-Api-Key", "field": "key"},
        requests={"checks": "/api/v3/checks/"},
        stats=[
            Stat("Up", "checks.checks", "count_where:status=up"),
            Stat("Down", "checks.checks", "count_where:status=down"),
            Stat("Late", "checks.checks", "count_where:status=grace"),
        ],
    ),
    WidgetDef(
        "prometheus", "Prometheus", "monitoring", icon="prometheus",
        fields=[URL, INSECURE],
        requests={"targets": "/api/v1/targets?state=active"},
        stats=[
            Stat("Targets", "targets.data.activeTargets", "count"),
            Stat("Up", "targets.data.activeTargets", "count_where:health=up"),
            Stat("Down", "targets.data.activeTargets", "count_where:health=down"),
        ],
    ),
    WidgetDef(
        "glances", "Glances", "monitoring", icon="glances",
        fields=[URL, FieldDef("api_version", "API version", required=False, placeholder="4", help="3 for Glances 3.x"),
                USERNAME_OPT, PASSWORD_OPT, INSECURE],
        auth={"type": "basic", "user_field": "username", "pass_field": "password", "optional": True},
        defaults={"api_version": "4"},
        requests={"quick": "/api/{api_version}/quicklook"},
        stats=[
            Stat("CPU", "quick.cpu", fmt="percent"),
            Stat("RAM", "quick.mem", fmt="percent"),
            Stat("Swap", "quick.swap", fmt="percent"),
        ],
    ),
    WidgetDef(
        "scrutiny", "Scrutiny", "monitoring", icon="scrutiny",
        fields=[URL, INSECURE],
        requests={"summary": "/api/summary"},
        stats=[
            Stat("Drives", "summary.data.summary", "count"),
            Stat("Passed", "summary.data.summary.*.device.device_status", "count_where:=0"),
            Stat("Failed", "summary.data.summary.*.device.device_status", "count_where:=1"),
        ],
    ),
    WidgetDef(
        "changedetection", "Changedetection.io", "monitoring", icon="changedetection",
        fields=[URL, api_key(help="Settings → API"), INSECURE],
        auth={"type": "header", "name": "x-api-key", "field": "key"},
        requests={"watches": "/api/v1/watch"},
        stats=[Stat("Watches", "watches", "count"), Stat("Unviewed", "watches.*.viewed", "count_where:=false")],
    ),
    # --- storage & files ---------------------------------------------------------
    WidgetDef(
        "pbs", "Proxmox Backup Server", "storage", icon="proxmox",
        fields=[URL, FieldDef("token_id", "Token ID", placeholder="hub@pbs!widget"), api_key("Token secret"), INSECURE],
        auth={"type": "header", "name": "Authorization", "field": "key", "template": "PBSAPIToken={token_id}:{key}"},
        requests={"usage": "/api2/json/status/datastore-usage"},
        stats=[
            Stat("Datastores", "usage.data", "count"),
            Stat("Used", "usage.data", "sum:used", fmt="bytes"),
            Stat("Free", "usage.data", "sum:avail", fmt="bytes"),
        ],
    ),
    WidgetDef(
        "truenas", "TrueNAS", "storage", icon="truenas",
        fields=[URL, api_key(), INSECURE],
        auth={"type": "bearer", "field": "key"},
        requests={"info": "/api/v2.0/system/info", "pools": "/api/v2.0/pool", "alerts": "/api/v2.0/alert/list"},
        stats=[
            Stat("Pools", "pools", "count"),
            Stat("Healthy", "pools", "count_where:healthy=true"),
            Stat("Alerts", "alerts", "count_where:dismissed=false"),
            Stat("Uptime", "info.uptime_seconds", fmt="duration_s"),
        ],
    ),
    WidgetDef(
        "nextcloud", "Nextcloud", "storage", icon="nextcloud",
        fields=[URL, FieldDef("key", "Serverinfo token", secret=True, help="occ config:app:set serverinfo token --value <token>"), INSECURE],
        auth={"type": "header", "name": "NC-Token", "field": "key"},
        headers={"OCS-APIRequest": "true", "Accept": "application/json"},
        requests={"info": "/ocs/v2.php/apps/serverinfo/api/v1/info?format=json"},
        stats=[
            Stat("Active 24h", "info.ocs.data.activeUsers.last24hours"),
            Stat("Users", "info.ocs.data.nextcloud.storage.num_users"),
            Stat("Files", "info.ocs.data.nextcloud.storage.num_files"),
            Stat("Free", "info.ocs.data.nextcloud.system.freespace", fmt="bytes"),
        ],
    ),
    WidgetDef(
        "syncthing", "Syncthing", "storage", icon="syncthing",
        fields=[URL, api_key(help="Actions → Settings → API key"), INSECURE],
        auth={"type": "header", "name": "X-API-Key", "field": "key"},
        requests={"conns": "/rest/system/connections", "folders": "/rest/config/folders", "status": "/rest/system/status"},
        stats=[
            Stat("Devices online", "conns.connections.*.connected", "count_where:=true"),
            Stat("Folders", "folders", "count"),
            Stat("Uptime", "status.uptime", fmt="duration_s"),
        ],
    ),
    WidgetDef(
        "paperless", "Paperless-ngx", "storage", icon="paperless-ngx",
        fields=[URL, api_key("API token", help="Profile → API auth token"), INSECURE],
        auth={"type": "header", "name": "Authorization", "field": "key", "template": "Token {key}"},
        requests={"stats": "/api/statistics/"},
        stats=[Stat("Documents", "stats.documents_total"), Stat("Inbox", "stats.documents_inbox")],
    ),
    # --- home & media extras --------------------------------------------------------
    WidgetDef(
        "frigate", "Frigate", "infrastructure", icon="frigate",
        description="Use the unauthenticated internal port (5000) or put credentials in a custom API widget.",
        fields=[URL, INSECURE],
        requests={"stats": "/api/stats"},
        stats=[
            Stat("Cameras", "stats.cameras", "count"),
            Stat("Detect FPS", "stats.detection_fps"),
            Stat("Uptime", "stats.service.uptime", fmt="duration_s"),
        ],
    ),
    WidgetDef(
        "miniflux", "Miniflux", "info", icon="miniflux",
        fields=[URL, api_key("API token"), INSECURE],
        auth={"type": "header", "name": "X-Auth-Token", "field": "key"},
        requests={"counters": "/v1/feeds/counters", "feeds": "/v1/feeds"},
        stats=[Stat("Unread", "counters.unreads", "sum"), Stat("Feeds", "feeds", "count")],
    ),
    WidgetDef(
        "metube", "MeTube", "downloads", icon="metube",
        description="Queued, waiting and finished YouTube downloads.",
        fields=[URL, INSECURE],
        requests={"history": "/history"},
        stats=[
            Stat("Downloading", "history.queue", "count"),
            Stat("Waiting", "history.pending", "count"),
            Stat("Done", "history.done", "count"),
            Stat("Failed", "history.done", "count_where:status=error"),
        ],
    ),
    WidgetDef(
        "flaresolverr", "FlareSolverr", "media", icon="flaresolverr",
        description="Whether FlareSolverr is up, and its version.",
        fields=[URL, INSECURE],
        requests={"index": "/", "health": "/health"},
        stats=[Stat("Status", "health.status", fmt="text"), Stat("Version", "index.version", fmt="text")],
    ),
    WidgetDef(
        "vaultwarden", "Vaultwarden", "info", icon="vaultwarden",
        description="Health only: Vaultwarden's /alive also checks its database. It has no stats API without an admin token.",
        fields=[URL, INSECURE],
        requests={"alive": "/alive"},
        stats=[Stat("Alive since", "alive", fmt="text")],
    ),
    WidgetDef(
        "mailcow", "Mailcow", "info", icon="mailcow",
        description="Domains, mailboxes and messages. Make a read-only API key in Mailcow (System → Configuration → Access → API).",
        fields=[URL, api_key("API key (read-only)"), INSECURE],
        auth={"type": "header", "name": "X-API-Key", "field": "key"},
        requests={"domains": "/api/v1/get/domain/all"},
        stats=[
            Stat("Domains", "domains", "count"),
            Stat("Mailboxes", "domains", "sum:mboxes_in_domain"),
            Stat("Messages", "domains", "sum:msgs_total"),
        ],
    ),
    WidgetDef(
        "wallos", "Wallos", "info", icon="wallos",
        description="Active subscriptions and the next one to renew. The API key is in Wallos's Profile page.",
        fields=[URL, api_key(), INSECURE],
        auth={"type": "query", "name": "api_key", "field": "key"},
        requests={"subs": "/api/subscriptions/get_subscriptions.php?state=0&sort=next_payment"},
        stats=[
            Stat("Active", "subs.subscriptions", "count"),
            Stat("Next renewal", "subs.subscriptions.0.name", fmt="text"),
            Stat("On", "subs.subscriptions.0.next_payment", fmt="text"),
        ],
    ),
    WidgetDef(
        "actual", "Actual Budget", "info", icon="actual-budget",
        description="Health only: Actual's server has no stats API of its own.",
        fields=[URL, INSECURE],
        requests={"health": "/health"},
        stats=[Stat("Server", "health.status", fmt="text")],
    ),
    WidgetDef(
        "amp", "AMP (game servers)", "infrastructure", icon="amp",
        description="CubeCoders AMP 2.4 or newer: point it at an instance (a Minecraft or Arma server) or at the controller. "
                    "Use an AMP user without 2FA; a read-only role is enough.",
        fields=[URL, FieldDef("username", "Username"), FieldDef("password", "Password", secret=True), INSECURE],
        auth={"type": "amp"}, headers={"Accept": "application/json"},
        requests={"status": {"path": "/API/Core/GetStatus", "method": "POST", "json": {"SESSIONID": "{_session}"}}},
        stats=[
            Stat("Players", "status.Metrics.Active Users.RawValue"),
            Stat("Max players", "status.Metrics.Active Users.MaxValue"),
            Stat("CPU", "status.Metrics.CPU Usage.Percent", fmt="percent"),
            Stat("Uptime", "status.Uptime", fmt="text"),
        ],
    ),
    # --- infrastructure ----------------------------------------------------------
    WidgetDef(
        "docker", "Docker containers", "infrastructure", icon="docker",
        description="Containers on a Docker host, through a socket proxy (for example tecnativa/docker-socket-proxy "
                    "with CONTAINERS=1) or the Docker API over TLS. The hub never mounts its own socket. Linked to a "
                    "service, its containers are also listed on the Infrastructure tab.",
        fields=[FieldDef("url", "Docker API URL", kind="url", placeholder="http://docker-host:2375"),
                FieldDef("filter", "Only containers named", required=False, placeholder="sonarr, radarr (blank = all)",
                         help="Comma-separated parts of container names; used by the site's container list"),
                INSECURE],
        requests={"containers": "/containers/json?all=1"},
        stats=[
            Stat("Running", "containers", "count_where:State=running"),
            Stat("Stopped", "containers", "count_where:State=exited"),
            Stat("Total", "containers", "count"),
        ],
    ),
    WidgetDef(
        "portainer_containers", "Portainer containers", "infrastructure", icon="portainer",
        description="Containers in one Portainer environment. Linked to a service, they are also listed on its "
                    "Infrastructure tab.",
        fields=[URL, api_key("Access token"), FieldDef("endpoint", "Environment ID", required=False, placeholder="1"),
                FieldDef("filter", "Only containers named", required=False, placeholder="sonarr, radarr (blank = all)"),
                INSECURE],
        auth={"type": "header", "name": "X-API-Key", "field": "key"}, defaults={"endpoint": "1"},
        requests={"containers": "/api/endpoints/{endpoint}/docker/containers/json?all=1"},
        stats=[
            Stat("Running", "containers", "count_where:State=running"),
            Stat("Stopped", "containers", "count_where:State=exited"),
            Stat("Total", "containers", "count"),
        ],
    ),
    WidgetDef(
        "portainer", "Portainer", "infrastructure", icon="portainer",
        description="Shows the first Portainer environment.",
        fields=[URL, api_key("Access token"), INSECURE],
        auth={"type": "header", "name": "X-API-Key", "field": "key"},
        requests={"endpoints": "/api/endpoints"},
        stats=[
            Stat("Running", "endpoints.0.Snapshots.0.RunningContainerCount"),
            Stat("Stopped", "endpoints.0.Snapshots.0.StoppedContainerCount"),
            Stat("Stacks", "endpoints.0.Snapshots.0.StackCount"),
        ],
    ),
    WidgetDef(
        "homeassistant", "Home Assistant", "infrastructure", icon="home-assistant",
        fields=[URL, FieldDef("key", "Long-lived access token", secret=True), INSECURE],
        auth={"type": "bearer", "field": "key"},
        requests={"states": "/api/states"},
        stats=[Stat("Entities", "states", "count"), Stat("Lights on", "states", "count_where:state=on")],
    ),
    WidgetDef(
        "speedtest", "Speedtest Tracker", "network", icon="speedtest-tracker",
        fields=[URL, FieldDef("key", "API token", secret=True, required=False), INSECURE],
        auth={"type": "bearer", "field": "key"},
        requests={"latest": "/api/v1/results/latest"},
        stats=[
            Stat("Down", "latest.data.download_bits_human", fmt="text"),
            Stat("Up", "latest.data.upload_bits_human", fmt="text"),
            Stat("Ping ms", "latest.data.ping"),
        ],
    ),
    # --- generic -----------------------------------------------------------------
    WidgetDef(
        "custom_api", "Custom API", "custom",
        description="Call any JSON endpoint and pick values out of the response.",
        fields=[
            FieldDef("url", "Endpoint URL", kind="url", placeholder="http://10.0.0.5:8080/api/status"),
            FieldDef("method", "Method", required=False, placeholder="GET"),
            FieldDef("headers", "Headers (JSON)", secret=True, required=False, kind="json", placeholder='{"Authorization": "Bearer ..."}'),
            FieldDef(
                "stats", "Values", kind="stats",
                help='List of {"label", "path", "fn", "fmt"}. Paths are dotted into the JSON response ("data.users.0.name", '
                     '-1 = last item, * = every item). fn: value, count, sum, avg, count_where:field=value, '
                     'first_where:field=value:path. fmt: number, text, bytes, bytes_per_sec, percent, ratio, duration_s.',
            ),
            INSECURE,
        ],
    ),
    WidgetDef(
        "proxmox", "Proxmox summary", "infrastructure", kind="internal", icon="proxmox",
        description="Guests running, CPU and memory across your Proxmox connections.",
        fields=[FieldDef("connection_id", "Connection (blank = all)", kind="number", required=False)],
    ),
    WidgetDef(
        "monitors", "Monitor summary", "infrastructure", kind="internal",
        description="Up / down / warning counts from the hub's monitors.",
    ),
    # --- Grafana and Prometheus (Phase 3) -------------------------------------------
    WidgetDef(
        "promql", "PromQL value", "metrics", kind="internal", icon="prometheus",
        description="Small numbers from Prometheus, e.g. CPU 12%. Queries go to Prometheus (or through Grafana) "
                    "with the Grafana connection in Settings → Integrations.",
        fields=[
            FieldDef("label", "Label", placeholder="CPU"),
            FieldDef(
                "query", "PromQL query", kind="textarea",
                placeholder='100 - avg(rate(node_cpu_seconds_total{mode="idle",instance="{{ip}}:9100"}[5m]))*100',
                help="An instant query. {{ip}}, {{host}}, {{slug}}, {{name}}, {{vmid}} and {{node}} are filled from the service. "
                     "Several series are added up.",
            ),
            FieldDef("fmt", "Format", required=False, placeholder="number",
                     help="number, percent, bytes, bytes_per_sec, duration_s or text"),
            FieldDef(
                "more", "More values", kind="json", required=False,
                placeholder='[{"label": "RAM", "query": "…", "fmt": "percent"}]',
                help="Optional extra values on the same widget, each {label, query, fmt}.",
            ),
        ],
    ),
    WidgetDef(
        "grafana_panel", "Grafana panel", "metrics", kind="frontend", icon="grafana",
        description="One panel from a Grafana dashboard, picked from your dashboards.",
        fields=[
            FieldDef("dashboard_uid", "Dashboard"),
            FieldDef("panel_id", "Panel", kind="number"),
            FieldDef("range", "Time range", required=False, placeholder="6h"),
            FieldDef("vars", "Dashboard variables", kind="json", required=False),
            FieldDef("height", "Height (px)", kind="number", required=False),
        ],
    ),
    # --- Cloudflare (Settings → Integrations) ---------------------------------------------
    WidgetDef(
        "cloudflare", "Cloudflare traffic", "network", kind="internal", icon="cloudflare",
        description="Requests, cache hit rate, bandwidth and threats over the last 24 hours, from the Cloudflare "
                    "connection in Settings → Integrations.",
        fields=[FieldDef("zone", "Zone (blank = all zones)", required=False, placeholder="example.com")],
    ),
    WidgetDef(
        "cloudflare_tunnels", "Cloudflare Tunnels", "network", kind="internal", icon="cloudflare",
        description="Healthy, degraded and down tunnels, from the Cloudflare connection in Settings → Integrations.",
        fields=[FieldDef("tunnel", "Tunnel name (blank = all tunnels)", required=False)],
    ),
    WidgetDef("clock", "Clock & greeting", "info", kind="frontend",
              fields=[FieldDef("format24", "24-hour clock", kind="bool", required=False)]),
    WidgetDef("search", "Web search", "info", kind="frontend",
              fields=[FieldDef("engine", "Search URL", required=False, placeholder="https://duckduckgo.com/?q=")]),
    WidgetDef("markdown", "Markdown note", "info", kind="frontend",
              fields=[FieldDef("content", "Content", kind="textarea")]),
    WidgetDef("iframe", "Embedded page", "info", kind="frontend",
              fields=[FieldDef("src", "URL", kind="url"), FieldDef("height", "Height (px)", kind="number", required=False)]),
]

REGISTRY: dict[str, WidgetDef] = {d.key: d for d in DEFS}


def secret_field_names(key: str) -> set[str]:
    d = REGISTRY.get(key)
    return {f.name for f in d.fields if f.secret} if d else set()
