"""A tiny stand-in for Cloudflare's API, for the smoke test and screenshots of the Cloudflare
integration. Standard library only. Serves /client/v4/... on port 8787 and only accepts the
token "smoke-cf-token".

  python3 scripts/cloudflare-test/mock_cloudflare.py [port]

GET /_mock/purges lists the purge requests it received.
"""

import json
import re
import sys
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = "smoke-cf-token"
ACCOUNT = "c" * 32
ZONES = [
    {"id": "a" * 32, "name": "example.com", "status": "active", "paused": False, "plan": {"name": "Free Website"},
     "account": {"id": ACCOUNT, "name": "Homelab"}, "name_servers": ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]},
    {"id": "b" * 32, "name": "lab.example.net", "status": "active", "paused": False, "plan": {"name": "Free Website"},
     "account": {"id": ACCOUNT, "name": "Homelab"}, "name_servers": ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"]},
]
HEALTHY, DOWN = "1" * 8 + "-1111-1111-1111-" + "1" * 12, "2" * 8 + "-2222-2222-2222-" + "2" * 12
NOW = datetime.now(UTC)


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


DNS = {
    "a" * 32: [
        {"id": "r1", "type": "A", "name": "home.example.com", "content": "10.0.0.20", "proxied": True, "ttl": 1},
        {"id": "r2", "type": "CNAME", "name": "media.example.com", "content": f"{HEALTHY}.cfargotunnel.com", "proxied": True, "ttl": 1},
        {"id": "r3", "type": "CNAME", "name": "old.example.com", "content": f"{DOWN}.cfargotunnel.com", "proxied": True, "ttl": 1},
        {"id": "r4", "type": "A", "name": "nas.example.com", "content": "10.0.0.5", "proxied": False, "ttl": 300},
        {"id": "r5", "type": "A", "name": "example.com", "content": "93.184.215.14", "proxied": True, "ttl": 1},
        {"id": "r6", "type": "TXT", "name": "example.com", "content": "v=spf1 -all", "proxied": False, "ttl": 300},
    ],
    "b" * 32: [
        {"id": "r7", "type": "A", "name": "grafana.lab.example.net", "content": "100.64.1.9", "proxied": False, "ttl": 300},
    ],
}
SETTINGS = {
    "a" * 32: {"security_level": "medium", "ssl": "strict", "always_use_https": "on", "min_tls_version": "1.2", "development_mode": "off"},
    "b" * 32: {"security_level": "under_attack", "ssl": "full", "always_use_https": "off", "min_tls_version": "1.0",
               "development_mode": "on"},
}
TUNNELS = [
    {"id": HEALTHY, "name": "homelab", "status": "healthy", "created_at": iso(NOW - timedelta(days=90)), "remote_config": True,
     "conns_active_at": iso(NOW - timedelta(hours=5)), "connections": [
         {"colo_name": "sea01", "id": "x1", "client_id": "k1", "origin_ip": "203.0.113.4", "opened_at": iso(NOW - timedelta(hours=5)),
          "client_version": "2026.11.0", "is_pending_reconnect": False},
         {"colo_name": "pdx01", "id": "x2", "client_id": "k1", "origin_ip": "203.0.113.4", "opened_at": iso(NOW - timedelta(hours=5)),
          "client_version": "2026.11.0", "is_pending_reconnect": False}]},
    {"id": DOWN, "name": "old-vps", "status": "down", "created_at": iso(NOW - timedelta(days=400)), "remote_config": False,
     "conns_inactive_at": iso(NOW - timedelta(days=3)), "connections": []},
]
PURGES = []


def hourly():
    out = []
    for h in range(24, 0, -1):
        req = 800 + (h * 137) % 900
        out.append({"dimensions": {"ts": iso((NOW - timedelta(hours=h)).replace(minute=0, second=0, microsecond=0))},
                    "sum": {"requests": req, "cachedRequests": req // 3, "bytes": req * 42_000, "cachedBytes": req * 15_000,
                            "threats": h % 5, "pageViews": req // 4,
                            "countryMap": [{"clientCountryName": "US", "requests": req * 3 // 4, "threats": h % 5},
                                           {"clientCountryName": "DE", "requests": req // 4, "threats": 0}],
                            "responseStatusMap": [{"edgeResponseStatus": 200, "requests": req - 40},
                                                  {"edgeResponseStatus": 404, "requests": 30},
                                                  {"edgeResponseStatus": 502, "requests": 10}]},
                    "uniq": {"uniques": req // 10}})
    return out


def daily(days):
    return [{**g, "dimensions": {"ts": (NOW - timedelta(days=d)).date().isoformat()}}
            for d, g in zip(range(days - 1, -1, -1), (hourly() * 2)[:days], strict=False)]


def events():
    rows = []
    for i in range(12):
        rows.append({"action": ["block", "managed_challenge", "log"][i % 3], "source": ["firewallManaged", "securitylevel", "waf"][i % 3],
                     "datetime": iso(NOW - timedelta(minutes=17 * i)), "clientIP": f"192.0.2.{i + 10}", "clientCountryName": "CN",
                     "clientRequestHTTPHost": "example.com", "clientRequestPath": "/wp-login.php",
                     "clientRequestHTTPMethodName": "POST", "ruleId": f"rule{i % 3}", "userAgent": "curl/8.0"})
    return rows


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, body, code=200):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def ok(self, result):
        info = {"page": 1, "total_pages": 1, "count": len(result)} if isinstance(result, list) else None
        self.send({"success": True, "errors": [], "messages": [], "result": result, "result_info": info})

    def authed(self):
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.send({"success": False, "errors": [{"code": 1000, "message": "Invalid API Token"}], "result": None}, 401)
            return False
        return True

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/_mock/purges":
            return self.send(PURGES)
        if not self.authed():
            return
        p = path.removeprefix("/client/v4")
        if p == "/user/tokens/verify":
            return self.ok({"id": "t1", "status": "active", "expires_on": iso(NOW + timedelta(days=200))})
        if p == "/zones":
            return self.ok(ZONES)
        if m := re.fullmatch(r"/zones/(\w+)/settings", p):
            return self.ok([{"id": k, "value": v, "editable": True} for k, v in SETTINGS.get(m[1], {}).items()]
                           + [{"id": "brotli", "value": "on"}])
        if m := re.fullmatch(r"/zones/(\w+)/dns_records", p):
            return self.ok(DNS.get(m[1], []))
        if m := re.fullmatch(r"/zones/(\w+)/ssl/certificate_packs", p):
            zone = next(z for z in ZONES if z["id"] == m[1])
            days = 12 if m[1] == "b" * 32 else 71
            return self.ok([{"id": "p1", "type": "universal", "status": "active", "hosts": [zone["name"], f"*.{zone['name']}"],
                             "certificate_authority": "google", "primary_certificate": "c1",
                             "certificates": [{"id": "c1", "issuer": "GoogleTrustServices", "status": "active",
                                               "expires_on": iso(NOW + timedelta(days=days, hours=2))}]}])
        if re.fullmatch(rf"/accounts/{ACCOUNT}/cfd_tunnel", p):
            return self.ok(TUNNELS)
        if re.fullmatch(rf"/accounts/{ACCOUNT}/cfd_tunnel/{HEALTHY}/configurations", p):
            return self.ok({"config": {"ingress": [{"hostname": "media.example.com", "service": "http://10.0.0.30:8096"},
                                                   {"hostname": "home.example.com", "service": "http://10.0.0.20"},
                                                   {"service": "http_status:404"}]}})
        self.send({"success": False, "errors": [{"code": 7003, "message": f"No route for {p}"}], "result": None}, 404)

    def do_POST(self):
        if not self.authed():
            return
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        p = self.path.split("?")[0].removeprefix("/client/v4")
        if m := re.fullmatch(r"/zones/(\w+)/purge_cache", p):
            PURGES.append({"zone": m[1], **body})
            return self.ok({"id": m[1]})
        if p == "/graphql":
            q = body.get("query", "")
            if "firewallEventsAdaptive" in q:
                groups = [{"count": 4, "dimensions": {"action": a, "source": s}}
                          for a, s in (("block", "firewallManaged"), ("managed_challenge", "securitylevel"), ("log", "waf"))]
                zone = {"events": events(), "groups": groups}
            elif "httpRequests1hGroups" in q:
                zone = {"series": hourly()}
            else:
                since = datetime.fromisoformat(body["variables"]["since"]).date()
                zone = {"series": daily((NOW.date() - since).days + 1)}
            return self.send({"data": {"viewer": {"zones": [zone]}}, "errors": None})
        self.send({"success": False, "errors": [{"code": 7003, "message": f"No route for {p}"}]}, 404)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    print(f"mock Cloudflare API on :{port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
