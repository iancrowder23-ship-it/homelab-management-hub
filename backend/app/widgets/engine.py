"""Runs declarative widget definitions against a service's API."""

from __future__ import annotations

import contextlib
import json
from typing import Any
from urllib.parse import quote

import httpx

from .registry import Stat, WidgetDef


class WidgetError(Exception):
    pass


def resolve(data: Any, path: str) -> Any:
    """Walk a dotted path. Numeric segments index lists (negative counts from the end);
    ``*`` maps the rest of the path over every list item / object value and returns a list."""
    parts = [p for p in path.split(".") if p != ""]
    cur = data
    for i, part in enumerate(parts):
        if part == "*":
            items = cur.values() if isinstance(cur, dict) else cur if isinstance(cur, list) else None
            if items is None:
                return None
            rest = ".".join(parts[i + 1 :])
            return [v for v in (resolve(item, rest) for item in items) if v is not None]
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
        if cur is None:
            return None
    return cur


def _coerce(v: str) -> Any:
    low = v.lower()
    if low in ("true", "false"):
        return low == "true"
    try:
        return float(v) if "." in v else int(v)
    except ValueError:
        return v


def _numbers(items: list, field: str) -> list[float]:
    vals = (resolve(i, field) for i in items)
    return [v for v in vals if isinstance(v, int | float) and not isinstance(v, bool)]


def compute(stat: Stat, results: dict) -> Any:
    value = resolve(results, stat.path)
    fn = stat.fn or "value"
    if fn == "value":
        return value
    if fn == "count":
        return len(value) if isinstance(value, list | dict) else None
    if isinstance(value, dict):  # the remaining functions work on object values too
        value = list(value.values())
    if not isinstance(value, list):
        return None
    if fn.startswith("sum:") or fn == "sum":
        return sum(_numbers(value, fn[4:]))
    if fn.startswith("avg:") or fn == "avg":
        nums = _numbers(value, fn[4:])
        return sum(nums) / len(nums) if nums else None
    if fn.startswith("count_where:"):
        field, _, expected = fn[len("count_where:") :].partition("=")
        target = _coerce(expected)
        return sum(1 for i in value if resolve(i, field) == target)
    if fn.startswith("first_where:"):
        # first_where:<field>=<value>:<path in that item>
        cond, _, sub = fn[len("first_where:") :].partition(":")
        field, _, expected = cond.partition("=")
        target = _coerce(expected)
        item = next((i for i in value if resolve(i, field) == target), None)
        return resolve(item, sub) if item is not None else None
    raise WidgetError(f"unknown stat function {fn!r}")


class _Vars(dict):
    def __missing__(self, key: str) -> str:
        raise WidgetError(f"widget setting {key!r} is not set")


def render_path(template: str, values: dict) -> str:
    """Fill ``{name}`` placeholders from the widget config. Values are URL-quoted (slashes
    kept, for path settings like Transmission's RPC path) so they can't add a query string."""
    safe = _Vars({k: quote(str(v)) for k, v in values.items() if v not in (None, "")})
    # Values the auth step computed (e.g. the UniFi path prefix) are trusted, not quoted.
    safe.update({k[1:]: v for k, v in values.items() if k.startswith("_")})
    return template.format_map(safe)


async def _auth(client: httpx.AsyncClient, defn_auth: dict, base: str, cfg: dict) -> tuple[dict, dict, dict]:
    """Returns (headers, query params, extra path variables) for the configured auth scheme."""
    kind = defn_auth.get("type", "none")
    if kind == "none":
        return {}, {}, {}
    if kind == "header":
        if defn_auth.get("optional") and not cfg.get(defn_auth["field"]):
            return {}, {}, {}
        value = defn_auth["template"].format_map(_Vars(cfg)) if "template" in defn_auth else cfg.get(defn_auth["field"], "")
        return {defn_auth["name"]: value}, {}, {}
    if kind == "query":
        return {}, {defn_auth["name"]: cfg.get(defn_auth["field"], "")}, {}
    if kind == "bearer":
        token = cfg.get(defn_auth["field"])
        return ({"Authorization": f"Bearer {token}"} if token else {}), {}, {}
    if kind == "basic":
        user = cfg.get(defn_auth["user_field"], "")
        if user or not defn_auth.get("optional"):
            client.auth = (user, cfg.get(defn_auth["pass_field"], ""))
        return {}, {}, {}
    if kind == "pihole6":
        r = await client.post(f"{base}/api/auth", json={"password": cfg.get(defn_auth["field"], "")})
        r.raise_for_status()
        sid = resolve(r.json(), "session.sid")
        if not sid:
            raise WidgetError("Pi-hole login failed")
        return {"X-FTL-SID": sid}, {}, {}
    if kind == "npm":
        r = await client.post(
            f"{base}/api/tokens",
            json={"identity": cfg.get(defn_auth["user_field"]), "secret": cfg.get(defn_auth["pass_field"])},
        )
        r.raise_for_status()
        return {"Authorization": f"Bearer {r.json()['token']}"}, {}, {}
    if kind == "qbittorrent":
        # Cookie login; skipped when the WebUI bypasses auth for the hub's subnet.
        if cfg.get("username"):
            r = await client.post(f"{base}/api/v2/auth/login", data={"username": cfg["username"], "password": cfg.get("password", "")},
                                  headers={"Referer": base})
            if r.status_code >= 400 or "SID" not in client.cookies:
                raise WidgetError("qBittorrent login failed: check username / password")
        return {"Referer": base}, {}, {}
    if kind == "transmission":
        # Transmission answers the first RPC call with 409 and the session id to use.
        if cfg.get("username"):
            client.auth = (cfg["username"], cfg.get("password", ""))
        r = await client.post(f"{base}{cfg.get('rpc_path') or '/transmission/rpc'}", json={"method": "session-get"})
        sid = r.headers.get("X-Transmission-Session-Id")
        if r.status_code in (401, 403):
            raise WidgetError(f"{r.status_code}: check the username / password")
        return ({"X-Transmission-Session-Id": sid} if sid else {}), {}, {}
    if kind == "unifi":
        # UniFi OS consoles (UDM, Cloud Key Gen2+) log in at /api/auth/login and proxy the Network
        # app under /proxy/network; self-hosted controllers use /api/login without a prefix.
        creds = {"username": cfg.get("username", ""), "password": cfg.get("password", ""), "remember": False}
        r = await client.post(f"{base}/api/auth/login", json=creds)
        prefix = "/proxy/network"
        if r.status_code == 404:
            r = await client.post(f"{base}/api/login", json=creds)
            prefix = ""
        if r.status_code >= 400:
            raise WidgetError(f"UniFi login failed ({r.status_code}): use a local account without 2FA")
        headers = {"X-CSRF-Token": r.headers["X-CSRF-Token"]} if "X-CSRF-Token" in r.headers else {}
        return headers, {}, {"_prefix": prefix}
    if kind == "amp":
        r = await client.post(f"{base}/API/Core/Login", headers={"Accept": "application/json"},
                              json={"username": cfg.get("username", ""), "password": cfg.get("password", ""), "token": "", "rememberMe": False})
        data = r.json() if r.status_code < 400 else {}
        if not data.get("success") or not data.get("sessionID"):
            raise WidgetError("AMP login failed: check the username / password (2FA accounts can't be used)")
        return {}, {}, {"_session": data["sessionID"]}
    raise WidgetError(f"unknown auth type {kind!r}")


def _fill_body(body: Any, values: dict) -> Any:
    """JSON request bodies may hold "{_name}" placeholders for values the auth step made (AMP's session)."""
    if isinstance(body, dict):
        return {k: _fill_body(v, values) for k, v in body.items()}
    if isinstance(body, str) and body.startswith("{_") and body.endswith("}"):
        return values.get(body[1:-1], body)
    return body


def _request_spec(spec: str | dict) -> tuple[str, str, Any]:
    """A request is a path, or {"path", "method", "json"} for POST APIs (JSON-RPC...)."""
    if isinstance(spec, str):
        return "GET", spec, None
    return spec.get("method", "GET"), spec["path"], spec.get("json")


async def run_api_widget(defn: WidgetDef, cfg: dict) -> list[dict]:
    """cfg is the merged plain + decrypted secret config, with url filled in."""
    cfg = {**defn.defaults, **{k: v for k, v in cfg.items() if v not in (None, "")}}
    base = (cfg.get("url") or "").rstrip("/")
    if not base:
        raise WidgetError("no URL configured (set one on the widget or the service)")

    if defn.key == "custom_api":
        requests: dict[str, str | dict] = {"main": {"path": "", "method": (cfg.get("method") or "GET").upper()}}
        raw_stats = cfg.get("stats") or []
        if isinstance(raw_stats, str):
            raw_stats = json.loads(raw_stats or "[]")
        stats = [
            Stat(s.get("label", s.get("path", "")), "main." + s["path"].lstrip("."), s.get("fn", "value"), s.get("fmt", "number"))
            for s in raw_stats
        ]
        headers = cfg.get("headers") or {}
        if isinstance(headers, str):
            headers = json.loads(headers or "{}")
        auth = {"type": "none"}
    else:
        requests, stats, headers, auth = defn.requests, defn.stats, dict(defn.headers), defn.auth

    async with httpx.AsyncClient(timeout=8, verify=not cfg.get("insecure"), follow_redirects=True) as client:
        auth_headers, params, path_vars = await _auth(client, auth, base, cfg)
        results: dict[str, Any] = {}
        for rid, spec in requests.items():
            method, path, body = _request_spec(spec)
            # custom_api's URL is used as given; definitions' paths may contain {placeholders}.
            url = base if defn.key == "custom_api" else base + render_path(path, {**cfg, **path_vars})
            r = await client.request(method, url, headers={**headers, **auth_headers}, params=params, json=_fill_body(body, path_vars))
            if r.status_code in (401, 403):
                raise WidgetError(f"{r.status_code}: check the API key / credentials")
            r.raise_for_status()
            try:
                results[rid] = r.json()
            except ValueError as exc:
                raise WidgetError(f"{path or url} did not return JSON") from exc
        if auth.get("type") == "pihole6":
            # Free the session slot again; Pi-hole limits concurrent sessions.
            with contextlib.suppress(httpx.HTTPError):
                await client.delete(f"{base}/api/auth", headers=auth_headers)

    return [{"label": s.label, "value": compute(s, results), "fmt": s.fmt} for s in stats]


async def fetch_json(defn: WidgetDef, cfg: dict, path: str) -> Any:
    """One authenticated GET against a widget's API, for features that need the raw list rather
    than a few stats: the Docker containers on a service's Infrastructure tab, UniFi clients for
    the network inventory. ``path`` may use the same {placeholders} as request paths."""
    cfg = {**defn.defaults, **{k: v for k, v in cfg.items() if v not in (None, "")}}
    base = (cfg.get("url") or "").rstrip("/")
    if not base:
        raise WidgetError("no URL configured (set one on the widget or the service)")
    async with httpx.AsyncClient(timeout=8, verify=not cfg.get("insecure"), follow_redirects=True) as client:
        auth_headers, params, path_vars = await _auth(client, defn.auth, base, cfg)
        r = await client.get(base + render_path(path, {**cfg, **path_vars}), headers={**defn.headers, **auth_headers}, params=params)
        if r.status_code in (401, 403):
            raise WidgetError(f"{r.status_code}: check the API key / credentials")
        r.raise_for_status()
        try:
            return r.json()
        except ValueError as exc:
            raise WidgetError(f"{path} did not return JSON") from exc
