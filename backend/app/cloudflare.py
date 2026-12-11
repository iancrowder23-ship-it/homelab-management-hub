"""Cloudflare: zone status, traffic and security analytics, DNS records, SSL certificates and
Cloudflare Tunnel health, read through Cloudflare's API with an API token.

There is at most one Cloudflare connection (an ``integrations`` row of type ``cloudflare``):

  config  {account_id (optional), zone_ids (empty = every zone the token can read)}
  secret  {token}, encrypted with purpose ``cloudflare`` and only used server-side

The hub only reads, apart from purging a zone's cache (editors, audited, needs the token's
optional "Cache Purge" permission). It never creates tunnels or DNS records: the hub itself
stays local / Tailscale only, it just reports on what is already set up in Cloudflare.

Responses are cached for a minute (analytics for two), which keeps a page full of zones well
under Cloudflare's 1,200 requests per 5 minutes. ``forget()`` clears the cache when the
connection changes. ``CLOUDFLARE_API_URL`` points the hub at another API (the smoke test's mock).
"""

from __future__ import annotations

import asyncio
import ipaddress
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy.orm import Session

from .config import settings
from .crypto import decrypt_json
from .db import SessionLocal
from .models import Integration

PURPOSE = "cloudflare"
KIND = "cloudflare"
CACHE_SECONDS = 60
ANALYTICS_CACHE_SECONDS = 120
RANGES = {"24h": timedelta(hours=24), "7d": timedelta(days=7), "30d": timedelta(days=30)}
SETTINGS_SHOWN = ("security_level", "ssl", "always_use_https", "min_tls_version", "development_mode")


class CloudflareError(Exception):
    pass


@dataclass
class CfConn:
    token: str
    account_id: str | None = None
    zone_ids: list[str] = field(default_factory=list)


# --- loading and saving ------------------------------------------------------------------------


def get_row(db: Session) -> Integration | None:
    return db.query(Integration).filter(Integration.type == KIND).one_or_none()


def conn_from_row(row: Integration) -> CfConn | None:
    secrets = decrypt_json(row.secret_config_enc, PURPOSE, {}) or {}
    if not secrets.get("token"):
        return None
    cfg = row.config or {}
    return CfConn(token=secrets["token"], account_id=cfg.get("account_id") or None, zone_ids=list(cfg.get("zone_ids") or []))


_conn_cache: tuple[float, CfConn | None] | None = None
_cache: dict[tuple, tuple[float, Any]] = {}


def load_conn(fresh: bool = False) -> CfConn | None:
    global _conn_cache
    if not fresh and _conn_cache and time.monotonic() - _conn_cache[0] < 5:
        return _conn_cache[1]
    with SessionLocal() as db:
        row = get_row(db)
        conn = conn_from_row(row) if row else None
    _conn_cache = (time.monotonic(), conn)
    return conn


def forget() -> None:
    global _conn_cache
    _conn_cache = None
    _cache.clear()


# --- the API -----------------------------------------------------------------------------------


def _api() -> str:
    return settings.cloudflare_api_url.rstrip("/")


def _explain(status: int, body: Any) -> str:
    errors = body.get("errors") if isinstance(body, dict) else None
    msg = "; ".join(f"{e.get('message')} ({e.get('code')})" for e in errors or [] if isinstance(e, dict)) or f"HTTP {status}"
    if status in (401, 403) or any(isinstance(e, dict) and e.get("code") in (9109, 10000) for e in errors or []):
        msg += ". Check the token has this permission (Settings → Integrations lists them)"
    return msg


async def _request(conn: CfConn, method: str, path: str, *, params: dict | None = None, json: Any = None) -> dict:
    async with httpx.AsyncClient(timeout=20, headers={"Authorization": f"Bearer {conn.token}"}) as c:
        try:
            r = await c.request(method, _api() + path, params=params, json=json)
        except httpx.HTTPError as exc:
            raise CloudflareError(f"can't reach Cloudflare: {exc.__class__.__name__}: {exc}") from exc
    try:
        body = r.json()
    except ValueError as exc:
        raise CloudflareError(f"Cloudflare answered {r.status_code} without JSON for {path}") from exc
    if r.status_code >= 400 or (isinstance(body, dict) and body.get("success") is False):
        raise CloudflareError(_explain(r.status_code, body))
    return body


async def cf_get(conn: CfConn, path: str, params: dict | None = None, ttl: int = CACHE_SECONDS) -> Any:
    """``result`` of a GET, cached. Lists are fetched page by page (up to 20 pages)."""
    key = ("GET", path, tuple(sorted((params or {}).items())))
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < ttl:
        return hit[1]
    body = await _request(conn, "GET", path, params=params)
    result = body.get("result")
    info = body.get("result_info") or {}
    if isinstance(result, list) and info.get("total_pages", 1) > 1:
        page = 1
        while page < min(int(info["total_pages"]), 20):
            page += 1
            more = await _request(conn, "GET", path, params={**(params or {}), "page": page})
            result.extend(more.get("result") or [])
    _cache[key] = (time.monotonic(), result)
    return result


async def graphql(conn: CfConn, query: str, variables: dict, ttl: int = ANALYTICS_CACHE_SECONDS) -> dict:
    key = ("GQL", query, tuple(sorted(variables.items())))
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < ttl:
        return hit[1]
    body = await _request(conn, "POST", "/graphql", json={"query": query, "variables": variables})
    if body.get("errors"):
        msg = "; ".join(str(e.get("message")) for e in body["errors"])
        if "authz" in msg.lower() or "not authorized" in msg.lower():
            msg += ". The token needs Zone → Analytics → Read"
        raise CloudflareError(msg)
    data = (body.get("data") or {}).get("viewer") or {}
    _cache[key] = (time.monotonic(), data)
    return data


async def safely(coro) -> tuple[Any, str | None]:
    """(result, None) or (None, error message): one missing permission shouldn't blank a page."""
    try:
        return await coro, None
    except CloudflareError as exc:
        return None, str(exc)


# --- zones and settings --------------------------------------------------------------------------


async def all_zones(conn: CfConn) -> list[dict]:
    zones = await cf_get(conn, "/zones", {"per_page": 50})
    return [
        {
            "id": z["id"],
            "name": z["name"],
            "status": z.get("status"),
            "paused": bool(z.get("paused")),
            "plan": (z.get("plan") or {}).get("name"),
            "account_id": (z.get("account") or {}).get("id"),
            "account_name": (z.get("account") or {}).get("name"),
            "name_servers": z.get("name_servers") or [],
        }
        for z in zones or []
    ]


async def zones(conn: CfConn) -> list[dict]:
    """The zones the hub shows: every zone, or the ones picked in Settings."""
    zs = await all_zones(conn)
    if conn.zone_ids:
        zs = [z for z in zs if z["id"] in conn.zone_ids]
    return sorted(zs, key=lambda z: z["name"])


async def zone(conn: CfConn, zone_id: str) -> dict:
    for z in await zones(conn):
        if z["id"] == zone_id:
            return z
    raise CloudflareError("that zone isn't one of the zones the hub shows")


async def zone_settings(conn: CfConn, zone_id: str) -> dict:
    rows = await cf_get(conn, f"/zones/{zone_id}/settings")
    return {r["id"]: r.get("value") for r in rows or [] if r.get("id") in SETTINGS_SHOWN}


async def accounts(conn: CfConn) -> list[str]:
    if conn.account_id:
        return [conn.account_id]
    ids = {z["account_id"] for z in await zones(conn) if z.get("account_id")}
    return sorted(ids)


# --- analytics ------------------------------------------------------------------------------------

HOURLY = """query ($zone: string!, $since: Time!, $until: Time!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    series: httpRequests1hGroups(limit: 1000, filter: {datetime_geq: $since, datetime_lt: $until}, orderBy: [datetime_ASC]) {
      dimensions { ts: datetime }
      sum { requests cachedRequests bytes cachedBytes threats pageViews
            countryMap { clientCountryName requests threats }
            responseStatusMap { edgeResponseStatus requests } }
      uniq { uniques }
    }
  } }
}"""

DAILY = """query ($zone: string!, $since: Date!, $until: Date!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    series: httpRequests1dGroups(limit: 100, filter: {date_geq: $since, date_leq: $until}, orderBy: [date_ASC]) {
      dimensions { ts: date }
      sum { requests cachedRequests bytes cachedBytes threats pageViews
            countryMap { clientCountryName requests threats }
            responseStatusMap { edgeResponseStatus requests } }
      uniq { uniques }
    }
  } }
}"""


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


async def traffic(conn: CfConn, zone_id: str, range_: str = "24h") -> dict:
    """Totals, a series for the chart, top countries and status classes over the range."""
    now = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
    span = RANGES.get(range_, RANGES["24h"])
    if range_ == "24h":
        variables = {"zone": zone_id, "since": _iso(now - span), "until": _iso(now + timedelta(hours=1))}
        data = await graphql(conn, HOURLY, variables)
    else:
        today = now.date()
        variables = {"zone": zone_id, "since": (today - span + timedelta(days=1)).isoformat(), "until": today.isoformat()}
        data = await graphql(conn, DAILY, variables)
    groups = ((data.get("zones") or [{}])[0] or {}).get("series") or []
    totals = {"requests": 0, "cached_requests": 0, "bytes": 0, "cached_bytes": 0, "threats": 0, "page_views": 0}
    countries: dict[str, dict] = {}
    statuses = {"2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0}
    series = []
    uniques_peak = 0
    for g in groups:
        s = g.get("sum") or {}
        point = {
            "ts": (g.get("dimensions") or {}).get("ts"),
            "requests": s.get("requests") or 0,
            "cached": s.get("cachedRequests") or 0,
            "bytes": s.get("bytes") or 0,
            "threats": s.get("threats") or 0,
        }
        series.append(point)
        totals["requests"] += point["requests"]
        totals["cached_requests"] += point["cached"]
        totals["bytes"] += point["bytes"]
        totals["cached_bytes"] += s.get("cachedBytes") or 0
        totals["threats"] += point["threats"]
        totals["page_views"] += s.get("pageViews") or 0
        uniques_peak = max(uniques_peak, (g.get("uniq") or {}).get("uniques") or 0)
        for c in s.get("countryMap") or []:
            row = countries.setdefault(c.get("clientCountryName") or "??", {"country": c.get("clientCountryName") or "??",
                                                                              "requests": 0, "threats": 0})
            row["requests"] += c.get("requests") or 0
            row["threats"] += c.get("threats") or 0
        for st in s.get("responseStatusMap") or []:
            code = int(st.get("edgeResponseStatus") or 0)
            cls = f"{code // 100}xx"
            if cls in statuses:
                statuses[cls] += st.get("requests") or 0
    req = totals["requests"]
    return {
        "range": range_ if range_ in RANGES else "24h",
        "totals": {
            **totals,
            "cached_pct": round(totals["cached_requests"] / req * 100, 1) if req else None,
            "uniques_peak": uniques_peak,
        },
        "series": series,
        "countries": sorted(countries.values(), key=lambda c: -c["requests"])[:10],
        "statuses": statuses,
    }


EVENTS = """query ($zone: string!, $since: Time!, $until: Time!) {
  viewer { zones(filter: {zoneTag: $zone}) {
    events: firewallEventsAdaptive(limit: 50, filter: {datetime_geq: $since, datetime_lt: $until}, orderBy: [datetime_DESC]) {
      action source datetime clientIP clientCountryName clientRequestHTTPHost clientRequestPath
      clientRequestHTTPMethodName ruleId userAgent
    }
    groups: firewallEventsAdaptiveGroups(limit: 25, filter: {datetime_geq: $since, datetime_lt: $until}, orderBy: [count_DESC]) {
      count dimensions { action source }
    }
  } }
}"""


async def security_events(conn: CfConn, zone_id: str, range_: str = "24h") -> dict:
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    span = RANGES.get(range_, RANGES["24h"])
    data = await graphql(conn, EVENTS, {"zone": zone_id, "since": _iso(now - span), "until": _iso(now)})
    z = (data.get("zones") or [{}])[0] or {}
    events = [
        {
            "at": e.get("datetime"),
            "action": e.get("action"),
            "source": e.get("source"),
            "ip": e.get("clientIP"),
            "country": e.get("clientCountryName"),
            "host": e.get("clientRequestHTTPHost"),
            "path": e.get("clientRequestPath"),
            "method": e.get("clientRequestHTTPMethodName"),
            "rule": e.get("ruleId"),
            "user_agent": e.get("userAgent"),
        }
        for e in z.get("events") or []
    ]
    by_action: dict[str, int] = {}
    by_source: dict[str, int] = {}
    for g in z.get("groups") or []:
        d = g.get("dimensions") or {}
        by_action[d.get("action") or "?"] = by_action.get(d.get("action") or "?", 0) + (g.get("count") or 0)
        by_source[d.get("source") or "?"] = by_source.get(d.get("source") or "?", 0) + (g.get("count") or 0)
    return {"range": range_ if range_ in RANGES else "24h", "total": sum(by_action.values()), "by_action": by_action,
            "by_source": by_source, "events": events}


# --- DNS, certificates, tunnels -------------------------------------------------------------------


async def dns_records(conn: CfConn, zone_id: str) -> list[dict]:
    rows = await cf_get(conn, f"/zones/{zone_id}/dns_records", {"per_page": 1000})
    return [
        {
            "id": r.get("id"),
            "type": r.get("type"),
            "name": r.get("name"),
            "content": r.get("content"),
            "proxied": bool(r.get("proxied")),
            "ttl": r.get("ttl"),
            "comment": r.get("comment"),
        }
        for r in rows or []
    ]


def _days_left(expires: str | None) -> int | None:
    if not expires:
        return None
    try:
        dt = datetime.fromisoformat(expires.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (dt - datetime.now(UTC)).days


async def certificates(conn: CfConn, zone_id: str) -> list[dict]:
    packs = await cf_get(conn, f"/zones/{zone_id}/ssl/certificate_packs", {"status": "all", "per_page": 50})
    out = []
    for p in packs or []:
        certs = p.get("certificates") or []
        primary = next((c for c in certs if c.get("id") == p.get("primary_certificate")), certs[0] if certs else {})
        expires = primary.get("expires_on")
        out.append({
            "id": p.get("id"),
            "type": p.get("type"),
            "status": p.get("status"),
            "hosts": p.get("hosts") or primary.get("hosts") or [],
            "authority": p.get("certificate_authority") or primary.get("issuer"),
            "issuer": primary.get("issuer"),
            "expires_on": expires,
            "days_left": _days_left(expires),
        })
    return sorted(out, key=lambda c: (c["days_left"] is None, c["days_left"] or 0))


async def tunnels(conn: CfConn) -> list[dict]:
    """Every tunnel in the token's accounts, with its connectors and (for tunnels managed in the
    dashboard) the public hostnames it serves."""
    out = []
    for acct in await accounts(conn):
        rows = await cf_get(conn, f"/accounts/{acct}/cfd_tunnel", {"is_deleted": "false", "per_page": 100})
        for t in rows or []:
            routes: list[dict] = []
            if t.get("remote_config"):
                cfg, _ = await safely(cf_get(conn, f"/accounts/{acct}/cfd_tunnel/{t['id']}/configurations"))
                ingress = (((cfg or {}).get("config") or {}).get("ingress")) or []
                routes = [{"hostname": i.get("hostname"), "service": i.get("service"), "path": i.get("path")}
                          for i in ingress if i.get("hostname")]
            conns = t.get("connections") or []
            out.append({
                "id": t["id"],
                "account_id": acct,
                "name": t.get("name"),
                "status": t.get("status") or "unknown",
                "created_at": t.get("created_at"),
                "active_at": t.get("conns_active_at"),
                "inactive_at": t.get("conns_inactive_at"),
                "remote_config": bool(t.get("remote_config")),
                "connections": [
                    {
                        "colo": c.get("colo_name"),
                        "origin_ip": c.get("origin_ip"),
                        "opened_at": c.get("opened_at"),
                        "version": c.get("client_version"),
                        "pending_reconnect": bool(c.get("is_pending_reconnect")),
                    }
                    for c in conns
                ],
                "connectors": len({c.get("client_id") for c in conns if c.get("client_id")}) or (1 if conns else 0),
                "routes": routes,
            })
    return sorted(out, key=lambda t: t["name"] or "")


async def purge(conn: CfConn, zone_id: str, files: list[str] | None) -> None:
    body = {"files": files} if files else {"purge_everything": True}
    await _request(conn, "POST", f"/zones/{zone_id}/purge_cache", json=body)


# --- the connection test ------------------------------------------------------------------------

PERMISSIONS = [
    ("Zone → Zone → Read", "list zones and whether they are paused"),
    ("Zone → Zone Settings → Read", "SSL mode, Under Attack mode, Always Use HTTPS"),
    ("Zone → DNS → Read", "DNS records and the cross-check with your services"),
    ("Zone → SSL and Certificates → Read", "edge certificates and their expiry"),
    ("Zone → Analytics → Read", "traffic, cache and security events"),
    ("Account → Cloudflare Tunnel → Read", "tunnel and connector health"),
    ("Zone → Cache Purge → Purge (optional)", "the Purge cache button"),
]


async def verify_token(conn: CfConn) -> str:
    """User tokens verify at /user/tokens/verify; account-owned tokens at the account's own path."""
    try:
        r = await _request(conn, "GET", "/user/tokens/verify")
    except CloudflareError:
        if not conn.account_id:
            raise
        r = await _request(conn, "GET", f"/accounts/{conn.account_id}/tokens/verify")
    res = r.get("result") or {}
    if res.get("status") not in (None, "active"):
        raise CloudflareError(f"the token is {res.get('status')}")
    return f"active{', expires ' + res['expires_on'][:10] if res.get('expires_on') else ''}"


async def test(conn: CfConn) -> dict[str, dict]:
    forget()
    checks: dict[str, dict] = {}

    async def check(name: str, coro, describe):
        try:
            checks[name] = {"ok": True, "message": describe(await coro)}
        except CloudflareError as exc:
            checks[name] = {"ok": False, "message": str(exc)}

    await check("token", verify_token(conn), lambda s: s)
    zs, err = await safely(zones(conn))
    checks["zones"] = {"ok": bool(zs), "message": err or (f"{len(zs)} zone(s): " + ", ".join(z["name"] for z in zs[:5])
                                                          if zs else "the token can't see any zones")}
    if zs:
        first = zs[0]["id"]
        await asyncio.gather(
            check("zone settings", zone_settings(conn, first), lambda s: f"SSL mode {s.get('ssl', '?')}"),
            check("dns", dns_records(conn, first), lambda r: f"{len(r)} record(s) in {zs[0]['name']}"),
            check("certificates", certificates(conn, first), lambda c: f"{len(c)} certificate pack(s)"),
            check("analytics", traffic(conn, first), lambda t: f"{t['totals']['requests']:,} requests in 24 hours"),
        )
    await check("tunnels", tunnels(conn), lambda t: f"{len(t)} tunnel(s)")
    return checks


# --- the DNS cross-check with the hub's services -----------------------------------------------------


def _private(ip: str) -> bool:
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return a.is_private or a.is_loopback or a.is_link_local or (a.version == 4 and a in ipaddress.ip_network("100.64.0.0/10"))


def _covers(zone_name: str, host: str) -> bool:
    return host == zone_name or host.endswith("." + zone_name)


def _wildcard_match(record: str, host: str) -> bool:
    return record.startswith("*.") and host.endswith(record[1:]) and host.count(".") == record.count(".")


def cross_check(zone_records: list[tuple[dict, list[dict]]], services: list[dict], tunnel_list: list[dict]) -> dict:
    """Pair DNS records with hub services and flag what looks wrong.

    ``services`` are {id, name, slug, icon, ip, hosts}, ``hosts`` being every host name the
    service is known by (its URL, links and host field). Notes are (tone, text): bad, warn or info.
    """
    by_host: dict[str, list[dict]] = {}
    by_ip: dict[str, list[dict]] = {}
    for s in services:
        for h in s["hosts"]:
            by_host.setdefault(h, []).append(s)
        if s.get("ip"):
            by_ip.setdefault(s["ip"], []).append(s)
    tunnels_by_id = {t["id"]: t for t in tunnel_list}
    routes = {r["hostname"]: t for t in tunnel_list for r in t.get("routes") or []}

    rows = []
    seen_hosts: set[str] = set()
    for z, records in zone_records:
        for r in records:
            if r["type"] not in ("A", "AAAA", "CNAME"):
                continue
            name = (r["name"] or "").lower()
            content = (r["content"] or "").lower().rstrip(".")
            seen_hosts.add(name)
            matched = {s["id"]: s for s in by_host.get(name, [])}
            if r["type"] in ("A", "AAAA"):
                matched.update({s["id"]: s for s in by_ip.get(content, [])})
            notes: list[tuple[str, str]] = []
            tunnel = None
            if r["type"] == "CNAME" and content.endswith(".cfargotunnel.com"):
                tunnel = tunnels_by_id.get(content.split(".")[0])
                if tunnel and tunnel["status"] in ("down", "inactive"):
                    notes.append(("bad", f"routes through tunnel {tunnel['name']}, which is {tunnel['status']}"))
                elif tunnel and tunnel["status"] == "degraded":
                    notes.append(("warn", f"routes through tunnel {tunnel['name']}, which is degraded"))
                elif not tunnel and tunnel_list:
                    notes.append(("warn", "points at a tunnel that no longer exists"))
            elif r["type"] in ("A", "AAAA") and _private(content):
                if r["proxied"]:
                    notes.append(("bad", "proxied to a private address: Cloudflare can't reach it"))
                else:
                    notes.append(("info", "private address (only works on your LAN or Tailscale)"))
            if r["type"] in ("A", "AAAA") and not r["proxied"]:
                for s in by_host.get(name, []):
                    if s.get("ip") and s["ip"] != content and _is_ip(s["ip"]):
                        notes.append(("warn", f"{s['name']}'s IP in the hub is {s['ip']}"))
            if name in routes and not tunnel:
                notes.append(("warn", f"tunnel {routes[name]['name']} serves this hostname, but the record doesn't point at it"))
            rows.append({
                "zone": z["name"],
                "zone_id": z["id"],
                **r,
                "tunnel": {"id": tunnel["id"], "name": tunnel["name"], "status": tunnel["status"]} if tunnel else None,
                "services": [{k: s[k] for k in ("id", "name", "slug", "icon")} for s in matched.values()],
                "notes": [{"tone": t, "text": x} for t, x in notes],
            })

    zone_names = [z["name"] for z, _ in zone_records]
    missing = []
    for s in services:
        for h in s["hosts"]:
            if any(_covers(zn, h) for zn in zone_names) and h not in seen_hosts and not any(
                _wildcard_match(n, h) for n in seen_hosts
            ):
                missing.append({"service": {k: s[k] for k in ("id", "name", "slug", "icon")}, "host": h})
    rows.sort(key=lambda r: (r["zone"], r["name"], r["type"]))
    return {
        "records": rows,
        "missing": missing,
        "summary": {
            "records": len(rows),
            "linked": sum(1 for r in rows if r["services"]),
            "problems": sum(1 for r in rows if any(n["tone"] in ("bad", "warn") for n in r["notes"])),
            "missing": len(missing),
        },
    }


def _is_ip(v: str) -> bool:
    try:
        ipaddress.ip_address(v)
        return True
    except ValueError:
        return False
