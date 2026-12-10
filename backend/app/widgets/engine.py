"""Runs declarative widget definitions against a service's API."""

from __future__ import annotations

import json
from typing import Any

import httpx

from .registry import Stat, WidgetDef


class WidgetError(Exception):
    pass


def resolve(data: Any, path: str) -> Any:
    cur = data
    for part in [p for p in path.split(".") if p != ""]:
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


def compute(stat: Stat, results: dict) -> Any:
    value = resolve(results, stat.path)
    fn = stat.fn or "value"
    if fn == "value":
        return value
    if not isinstance(value, list):
        return None
    if fn == "count":
        return len(value)
    if fn.startswith("sum:"):
        field = fn[4:]
        return sum((resolve(i, field) or 0) for i in value if isinstance(resolve(i, field), int | float))
    if fn.startswith("count_where:"):
        field, _, expected = fn[len("count_where:") :].partition("=")
        target = _coerce(expected)
        return sum(1 for i in value if resolve(i, field) == target)
    raise WidgetError(f"unknown stat function {fn!r}")


async def _auth(client: httpx.AsyncClient, defn_auth: dict, base: str, cfg: dict) -> tuple[dict, dict]:
    """Returns (headers, query params) for the configured auth scheme."""
    kind = defn_auth.get("type", "none")
    if kind == "none":
        return {}, {}
    if kind == "header":
        return {defn_auth["name"]: cfg.get(defn_auth["field"], "")}, {}
    if kind == "query":
        return {}, {defn_auth["name"]: cfg.get(defn_auth["field"], "")}
    if kind == "bearer":
        token = cfg.get(defn_auth["field"])
        return ({"Authorization": f"Bearer {token}"} if token else {}), {}
    if kind == "basic":
        client.auth = (cfg.get(defn_auth["user_field"], ""), cfg.get(defn_auth["pass_field"], ""))
        return {}, {}
    if kind == "pihole6":
        r = await client.post(f"{base}/api/auth", json={"password": cfg.get(defn_auth["field"], "")})
        r.raise_for_status()
        sid = resolve(r.json(), "session.sid")
        if not sid:
            raise WidgetError("Pi-hole login failed")
        return {"X-FTL-SID": sid}, {}
    if kind == "npm":
        r = await client.post(
            f"{base}/api/tokens",
            json={"identity": cfg.get(defn_auth["user_field"]), "secret": cfg.get(defn_auth["pass_field"])},
        )
        r.raise_for_status()
        return {"Authorization": f"Bearer {r.json()['token']}"}, {}
    raise WidgetError(f"unknown auth type {kind!r}")


async def run_api_widget(defn: WidgetDef, cfg: dict) -> list[dict]:
    """cfg is the merged plain + decrypted secret config, with url filled in."""
    base = (cfg.get("url") or "").rstrip("/")
    if not base:
        raise WidgetError("no URL configured (set one on the widget or the service)")

    if defn.key == "custom_api":
        requests = {"main": ""}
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
        method = (cfg.get("method") or "GET").upper()
        auth = {"type": "none"}
    else:
        requests, stats, headers, method, auth = defn.requests, defn.stats, dict(defn.headers), "GET", defn.auth

    async with httpx.AsyncClient(timeout=8, verify=not cfg.get("insecure"), follow_redirects=True) as client:
        auth_headers, params = await _auth(client, auth, base, cfg)
        results: dict[str, Any] = {}
        for rid, path in requests.items():
            r = await client.request(method, base + path, headers={**headers, **auth_headers}, params=params)
            if r.status_code in (401, 403):
                raise WidgetError(f"{r.status_code}: check the API key / credentials")
            r.raise_for_status()
            results[rid] = r.json()
        if auth.get("type") == "pihole6":
            # Free the session slot again; Pi-hole limits concurrent sessions.
            try:
                await client.delete(f"{base}/api/auth", headers=auth_headers)
            except httpx.HTTPError:
                pass

    return [{"label": s.label, "value": compute(s, results), "fmt": s.fmt} for s in stats]
