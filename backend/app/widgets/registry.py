"""Widget types.

Most integrations are *declarative*: which requests to make, how to authenticate,
and which values to pull out of the JSON. Adding a new Homepage-style integration
is usually just another ``WidgetDef`` below; no new code.

Stat paths are dotted: the first segment names a request, the rest walks the JSON
(numeric segments index lists), e.g. ``"queue.totalCount"`` or ``"endpoints.0.Name"``.

Stat functions:
  value              the value at the path
  count              len() of the list at the path
  sum:<field>        sum of <field> over the list at the path
  count_where:<f>=<v>  number of list items whose <f> equals <v> (true/false/number/string)

Formats (applied in the browser): number, text, bytes, bytes_per_sec, percent, duration_s.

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
    requests: dict[str, str] = field(default_factory=dict)
    stats: list[Stat] = field(default_factory=list)
    headers: dict[str, str] = field(default_factory=dict)

    def meta(self) -> dict:
        d = asdict(self)
        d.pop("requests")
        d.pop("auth")
        d.pop("headers")
        return d


URL = FieldDef("url", "URL", kind="url", required=False, placeholder="defaults to the service URL")
INSECURE = FieldDef("insecure", "Skip TLS verification", kind="bool", required=False)


def api_key(label: str = "API key") -> FieldDef:
    return FieldDef("key", label, secret=True)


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
    # --- infrastructure ----------------------------------------------------------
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
                help='List of {"label", "path", "fn", "fmt"}; paths are dotted into the JSON response, e.g. "data.users.0.name".',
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
