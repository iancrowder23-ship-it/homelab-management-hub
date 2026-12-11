"""Proxmox health: backup coverage, disks and ZFS pools, node overview and updates, guest config
history, plus the background watcher that turns problems into "health" notifications.

Everything here only reads from Proxmox. The watcher (``tick``, started by the monitor runner
every few seconds, doing each job at its own pace) also:

* records each guest's config when it changes (``guest_configs``, newest 50 per guest),
* runs "recipe on new guest" automations (automations.KINDS, kind ``recipe_on_new``),
* checks container images for updates twice a day (app/image_updates.py),
* warns about hardware warranties that end within 30 days (``assets``).

Alerts are sent once per problem and again only after it was fixed and came back; what has been
sent is kept in app_settings["health_state"]. Settings in app_settings["health"]:
{backup_stale_days (8), pool_warn_percent (80), notify (true)}.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import time
from datetime import date, timedelta

from sqlalchemy import delete, func, select

from .db import SessionLocal
from .models import AppSetting, Asset, GuestConfig
from .notify import Event, dispatch
from .proxmox import ConnInfo, ProxmoxClient, ProxmoxError, load_all_conns

log = logging.getLogger("hub.health")

SETTINGS_KEY, STATE_KEY = "health", "health_state"
DEFAULTS = {"backup_stale_days": 8, "pool_warn_percent": 80, "notify": True}
CONFIG_KEEP = 50
# Config keys that change on their own and aren't worth a history entry.
VOLATILE = {"digest", "lock", "parent"}


def settings() -> dict:
    with SessionLocal() as db:
        row = db.get(AppSetting, SETTINGS_KEY)
        return {**DEFAULTS, **((row.value or {}) if row else {})}


# --- backups ------------------------------------------------------------------------------------


async def backup_coverage(conn: ConnInfo, stale_days: int) -> dict:
    """Every guest with its newest backup on any backup storage, whether a backup job covers it,
    and vzdump tasks that failed in the last week."""
    client = ProxmoxClient(conn)
    errors: list[str] = []
    resources = await client.request("GET", "/cluster/resources") or []
    guests = [r for r in resources if r.get("type") in ("lxc", "qemu") and not r.get("template")]
    storages: dict[str, dict] = {}
    for r in resources:
        if r.get("type") != "storage" or r.get("status") != "available" or "backup" not in (r.get("content") or ""):
            continue
        if r.get("shared") and r["storage"] in storages:
            continue  # shared storage: read it once
        storages[f"{r['storage']}@{r['node']}" if not r.get("shared") else r["storage"]] = r

    async def content(st: dict) -> list[dict]:
        try:
            return await client.request("GET", f"/nodes/{st['node']}/storage/{st['storage']}/content", params={"content": "backup"}) or []
        except (ProxmoxError, OSError) as exc:
            errors.append(f"{st['storage']}: {exc}")
            return []

    async def safe(path: str) -> list | None:
        try:
            return await client.request("GET", path)
        except (ProxmoxError, OSError) as exc:
            errors.append(f"{path}: {exc}")
            return None

    lists, not_backed, jobs, tasks = await asyncio.gather(
        asyncio.gather(*(content(st) for st in storages.values())),
        safe("/cluster/backup-info/not-backed-up"), safe("/cluster/backup"), safe("/cluster/tasks"),
    )
    newest: dict[int, dict] = {}
    for st, items in zip(storages.values(), lists, strict=True):
        for b in items:
            vmid = int(b.get("vmid") or 0)
            if vmid and (vmid not in newest or (b.get("ctime") or 0) > (newest[vmid].get("ctime") or 0)):
                newest[vmid] = {**b, "storage": st["storage"]}
    uncovered = {int(g.get("vmid", 0)) for g in not_backed or []} if not_backed is not None else None
    now = time.time()
    rows = []
    for g in sorted(guests, key=lambda r: r.get("vmid", 0)):
        vmid = int(g["vmid"])
        b = newest.get(vmid)
        age = (now - b["ctime"]) / 86400 if b and b.get("ctime") else None
        in_job = None if uncovered is None else vmid not in uncovered
        state = "never" if b is None else "stale" if age is not None and age > stale_days else "ok"
        if in_job is False and state == "ok":
            state = "no_job"
        rows.append({"vmid": vmid, "name": g.get("name"), "kind": g.get("type"), "node": g.get("node"), "status": g.get("status"),
                     "last_backup": b.get("ctime") if b else None, "age_days": round(age, 1) if age is not None else None,
                     "storage": b.get("storage") if b else None, "size": b.get("size") if b else None,
                     "in_job": in_job, "state": state})
    week = now - 7 * 86400
    failed = [
        {"upid": t.get("upid"), "node": t.get("node"), "vmid": t.get("id"), "status": t.get("status"),
         "starttime": t.get("starttime"), "endtime": t.get("endtime")}
        for t in tasks or []
        if t.get("type") == "vzdump" and t.get("endtime") and (t.get("starttime") or 0) >= week and t.get("status") not in (None, "OK")
    ]
    job_rows = [
        {"id": j.get("id"), "enabled": j.get("enabled", 1) not in (0, "0"), "schedule": j.get("schedule") or j.get("starttime"),
         "storage": j.get("storage"), "all": bool(j.get("all")), "vmid": j.get("vmid"), "mode": j.get("mode"), "comment": j.get("comment")}
        for j in jobs or []
    ]
    return {"connection": {"id": conn.id, "name": conn.name}, "guests": rows, "jobs": job_rows, "failed": failed,
            "storages": [s["storage"] for s in storages.values()], "stale_days": stale_days, "errors": errors}


# --- nodes, disks, updates ----------------------------------------------------------------------


def _pct(used, total) -> float | None:
    return round(100 * used / total, 1) if used is not None and total else None


async def node_disks(conn: ConnInfo, node: str, pool_warn: int) -> dict:
    client = ProxmoxClient(conn)
    errors = []
    try:
        disks = await client.request("GET", f"/nodes/{node}/disks/list") or []
    except (ProxmoxError, OSError) as exc:
        disks, errors = [], [f"disks: {exc}"]
    try:
        pools = await client.request("GET", f"/nodes/{node}/disks/zfs") or []
    except (ProxmoxError, OSError) as exc:
        pools = []
        errors.append(f"ZFS: {exc}")

    async def detail(p: dict) -> dict:
        try:
            d = await client.request("GET", f"/nodes/{node}/disks/zfs/{p['name']}") or {}
        except (ProxmoxError, OSError) as exc:
            d = {"error": str(exc)}
        used = _pct(p.get("alloc"), p.get("size"))
        problems = []
        if (p.get("health") or d.get("state") or "ONLINE") != "ONLINE":
            problems.append(f"pool is {p.get('health') or d.get('state')}")
        if used is not None and used >= pool_warn:
            problems.append(f"{used:.0f}% full (keep ZFS under {pool_warn}%)")
        if d.get("errors") and str(d["errors"]).strip().lower() not in ("no known data errors", ""):
            problems.append(str(d["errors"]).strip())
        return {"name": p.get("name"), "size": p.get("size"), "alloc": p.get("alloc"), "free": p.get("free"), "frag": p.get("frag"),
                "health": p.get("health"), "used_percent": used, "scan": d.get("scan"), "status": d.get("status"),
                "action": d.get("action"), "errors": d.get("errors"), "problems": problems}

    pool_rows = await asyncio.gather(*(detail(p) for p in pools))
    disk_rows = []
    for d in disks:
        health = (d.get("health") or "").upper()
        problems = []
        if health and health not in ("PASSED", "OK", "UNKNOWN"):
            problems.append(f"SMART says {d.get('health')}")
        wear = d.get("wearout")
        wear_left = wear if isinstance(wear, int | float) else None  # Proxmox reports life left, 100 = new
        if wear_left is not None and wear_left <= 10:
            problems.append(f"{wear_left}% life left")
        disk_rows.append({"devpath": d.get("devpath"), "model": d.get("model"), "serial": d.get("serial"), "size": d.get("size"),
                          "type": d.get("type"), "health": d.get("health"), "wearout": wear_left, "used": d.get("used"),
                          "rpm": d.get("rpm"), "problems": problems})
    return {"node": node, "disks": disk_rows, "pools": pool_rows, "errors": errors, "pool_warn_percent": pool_warn}


def _parse_apt_list(text: str) -> list[dict]:
    out = []
    for line in text.splitlines():
        # "pve-manager/stable 8.3.2 amd64 [upgradable from: 8.3.1]"
        parts = line.split()
        if len(parts) < 2 or "/" not in parts[0]:
            continue
        old = line.split("upgradable from:", 1)[1].strip(" ]") if "upgradable from:" in line else None
        out.append({"package": parts[0].split("/", 1)[0], "version": parts[1], "old_version": old})
    return out


async def node_updates(conn: ConnInfo, node: str) -> dict:
    """Pending package updates: from the API (needs Sys.Modify) or, failing that, the hub's helper
    over SSH (its read-only apt-list verb)."""
    client = ProxmoxClient(conn)
    try:
        rows = await client.request("GET", f"/nodes/{node}/apt/update") or []
        return {"source": "api", "error": None,
                "packages": [{"package": r.get("Package"), "version": r.get("Version"), "old_version": r.get("OldVersion"),
                              "title": r.get("Title")} for r in rows]}
    except (ProxmoxError, OSError) as exc:
        api_error = str(exc)
    from . import ssh

    try:
        status, output = await ssh.run(conn.id, "apt-list", timeout=60)
        if status == 0:
            return {"source": "helper", "error": None, "packages": _parse_apt_list(output)}
        error = output.strip()[:300] or f"exit status {status}"
        if "not allowed" in error:
            error = "the node's helper is older than this hub: paste the setup commands from Settings › Proxmox again"
    except ssh.SshError as exc:
        error = str(exc)
    return {"source": None, "packages": [], "error": f"{api_error}. Give the hub's role Sys.Modify, or set up command access. ({error})"}


async def node_overview(conn: ConnInfo, node: str) -> dict:
    client = ProxmoxClient(conn)

    async def safe(path: str):
        try:
            return await client.request("GET", path)
        except (ProxmoxError, OSError) as exc:
            return {"_error": str(exc)}

    st, sub, repos = await asyncio.gather(safe(f"/nodes/{node}/status"), safe(f"/nodes/{node}/subscription"),
                                          safe(f"/nodes/{node}/apt/repositories"))
    warnings = []
    subscribed = isinstance(sub, dict) and sub.get("status") in ("active", "Active")
    standard = (repos or {}).get("standard-repos") or [] if isinstance(repos, dict) and "_error" not in repos else []
    enabled = {r.get("handle") for r in standard if r.get("status") == 1}
    if not subscribed and enabled & {"enterprise", "ceph-quincy-enterprise", "ceph-reef-enterprise", "ceph-squid-enterprise"}:
        warnings.append("The enterprise repository is on without a subscription, so apt update fails with 401. Turn it off in "
                        "both the .list and .sources files and add the no-subscription repository.")
    if not subscribed and not enabled & {"no-subscription", "test"} and standard:
        warnings.append("No Proxmox update repository is enabled for this node.")
    for e in (repos or {}).get("errors") or [] if isinstance(repos, dict) else []:
        warnings.append(f"{e.get('path')}: {e.get('error')}")
    status = st if isinstance(st, dict) and "_error" not in st else {}
    mem, swap, root = status.get("memory") or {}, status.get("swap") or {}, status.get("rootfs") or {}
    cpuinfo = status.get("cpuinfo") or {}
    return {
        "node": node, "error": st.get("_error") if isinstance(st, dict) else None,
        "cpu": status.get("cpu"), "cpus": cpuinfo.get("cpus"), "cpu_model": cpuinfo.get("model"), "sockets": cpuinfo.get("sockets"),
        "loadavg": status.get("loadavg"), "uptime": status.get("uptime"),
        "memory": {"used": mem.get("used"), "total": mem.get("total"), "percent": _pct(mem.get("used"), mem.get("total"))},
        "swap": {"used": swap.get("used"), "total": swap.get("total"), "percent": _pct(swap.get("used"), swap.get("total"))},
        "rootfs": {"used": root.get("used"), "total": root.get("total"), "percent": _pct(root.get("used"), root.get("total"))},
        "kernel": (status.get("current-kernel") or {}).get("release") or status.get("kversion"),
        "pve_version": status.get("pveversion"), "boot_mode": (status.get("boot-info") or {}).get("mode"),
        "subscription": {"status": sub.get("status") if isinstance(sub, dict) else None,
                         "level": sub.get("level") if isinstance(sub, dict) else None},
        "repositories": [{"handle": r.get("handle"), "name": r.get("name"), "enabled": r.get("status") == 1} for r in standard
                         if r.get("status") is not None],
        "warnings": warnings,
    }


# --- guest config history -------------------------------------------------------------------------


def config_digest(cfg: dict) -> str:
    clean = {k: v for k, v in cfg.items() if k not in VOLATILE}
    return hashlib.sha256(json.dumps(clean, sort_keys=True, default=str).encode()).hexdigest()


def record_config(conn_id: int, node: str, kind: str, vmid: int, name: str, cfg: dict) -> bool:
    """Store the config if it differs from the last one kept. True when a row was added."""
    digest = config_digest(cfg)
    with SessionLocal() as db:
        last = db.scalar(select(GuestConfig).where(GuestConfig.connection_id == conn_id, GuestConfig.vmid == vmid)
                         .order_by(GuestConfig.id.desc()).limit(1))
        if last and last.digest == digest:
            return False
        db.add(GuestConfig(connection_id=conn_id, vmid=vmid, node=node, kind=kind, name=name or "",
                           config={k: v for k, v in cfg.items() if k not in VOLATILE}, digest=digest))
        db.flush()
        keep = select(GuestConfig.id).where(GuestConfig.connection_id == conn_id, GuestConfig.vmid == vmid) \
            .order_by(GuestConfig.id.desc()).limit(CONFIG_KEEP)
        db.execute(delete(GuestConfig).where(GuestConfig.connection_id == conn_id, GuestConfig.vmid == vmid,
                                             GuestConfig.id.not_in(keep.scalar_subquery())))
        db.commit()
        return True


async def snapshot_configs(conn: ConnInfo) -> int:
    client = ProxmoxClient(conn)
    resources = await client.request("GET", "/cluster/resources", params={"type": "vm"}) or []
    added = 0
    for g in resources:
        if g.get("type") not in ("lxc", "qemu"):
            continue
        try:
            cfg = await client.request("GET", f"/nodes/{g['node']}/{g['type']}/{g['vmid']}/config") or {}
        except (ProxmoxError, OSError):
            continue
        if await asyncio.to_thread(record_config, conn.id, g["node"], g["type"], int(g["vmid"]), g.get("name") or "", cfg):
            added += 1
    return added


# --- the watcher --------------------------------------------------------------------------------

_last_run: dict[str, float] = {}
EVERY = {"new_guests": 120, "configs": 1800, "backups": 900, "disks": 900, "images": 12 * 3600, "warranty": 24 * 3600}


def _state() -> dict:
    with SessionLocal() as db:
        row = db.get(AppSetting, STATE_KEY)
        return dict(row.value or {}) if row else {}


def _save_state(state: dict) -> None:
    with SessionLocal() as db:
        row = db.get(AppSetting, STATE_KEY)
        if row:
            row.value = state
        else:
            db.add(AppSetting(key=STATE_KEY, value=state))
        db.commit()


def _alert_changes(state: dict, section: str, problems: dict[str, tuple[str, str, str]], path: str) -> None:
    """``problems`` maps a stable key to (title, message, severity). New keys are sent; keys that
    disappear are forgotten, so the problem alerts again if it comes back."""
    sent = set(state.get(section) or [])
    if settings().get("notify", True):
        for key, (title, message, severity) in problems.items():
            if key not in sent:
                dispatch(Event("health", title, message, severity, path, {"key": key}))
    state[section] = sorted(problems)


async def _check_backups(conns: list[ConnInfo], state: dict) -> None:
    stale_days = int(settings()["backup_stale_days"])
    problems: dict[str, tuple[str, str, str]] = {}
    for conn in conns:
        try:
            cov = await backup_coverage(conn, stale_days)
        except (ProxmoxError, OSError):
            continue
        for g in cov["guests"]:
            label = f"{g['name'] or g['vmid']} ({g['vmid']})"
            if g["state"] == "stale":
                problems[f"{conn.id}:{g['vmid']}:stale"] = (f"No recent backup of {label}",
                                                           f"Newest backup is {g['age_days']:.0f} days old.", "warn")
            elif g["state"] == "never" and g["in_job"] is not False:
                problems[f"{conn.id}:{g['vmid']}:never"] = (f"{label} has never been backed up", "No backup on any backup storage.", "warn")
        for t in cov["failed"]:
            problems[f"{conn.id}:task:{t['upid']}"] = (f"Backup failed: guest {t['vmid'] or '?'} on {t['node']}", str(t["status"]), "bad")
    # Failed tasks age out of the list after a week; keep their keys so they don't alert again.
    for key in state.get("backups") or []:
        if ":task:" in key and key not in problems:
            problems[key] = ("", "", "")
    _alert_changes(state, "backups", problems, "/proxmox?view=backups")


async def _check_disks(conns: list[ConnInfo], state: dict) -> None:
    warn = int(settings()["pool_warn_percent"])
    problems: dict[str, tuple[str, str, str]] = {}
    for conn in conns:
        try:
            nodes = [r for r in await ProxmoxClient(conn).request("GET", "/nodes") or [] if r.get("status") == "online"]
        except (ProxmoxError, OSError):
            continue
        for n in nodes:
            d = await node_disks(conn, n["node"], warn)
            for p in d["pools"]:
                for prob in p["problems"]:
                    sev = "warn" if "full" in prob else "bad"
                    problems[f"{conn.id}:{n['node']}:pool:{p['name']}:{prob.split(' ')[0]}"] = (
                        f"ZFS pool {p['name']} on {n['node']}: {prob}", p.get("status") or prob, sev)
            for disk in d["disks"]:
                for prob in disk["problems"]:
                    problems[f"{conn.id}:{n['node']}:disk:{disk['serial'] or disk['devpath']}:{prob.split(' ')[0]}"] = (
                        f"Disk {disk['model'] or disk['devpath']} on {n['node']}: {prob}", f"{disk['devpath']} · serial {disk['serial']}", "bad")
    _alert_changes(state, "disks", problems, "/proxmox?view=nodes")


async def _check_images(state: dict) -> None:
    from .image_updates import check_all

    result = await check_all()
    problems = {}
    for src in result["sources"]:
        for c in src["containers"]:
            if c["status"] == "update":
                where = src["service"]["name"] if src.get("service") else src["title"]
                problems[f"{src['widget_id']}:{c['name']}:{c['image']}"] = (f"Update available: {c['name']}", f"{c['image']} on {where}", "info")
    _alert_changes(state, "images", problems, "/updates")


def _check_warranty(state: dict) -> None:
    today = date.today()
    with SessionLocal() as db:
        rows = list(db.scalars(select(Asset).where(Asset.warranty_until.is_not(None), Asset.status != "retired",
                                                   Asset.warranty_until <= today + timedelta(days=30),
                                                   Asset.warranty_until >= today)))
    problems = {f"{a.id}:{a.warranty_until}": (f"Warranty ends soon: {a.name}", f"Covered until {a.warranty_until:%Y-%m-%d}.", "info")
                for a in rows}
    _alert_changes(state, "warranty", problems, "/hardware")


def _due(job: str) -> bool:
    now = time.monotonic()
    if now - _last_run.get(job, -1e9) >= EVERY[job]:
        _last_run[job] = now
        return True
    return False


async def tick() -> None:
    """One pass of every job that is due. Never raises."""
    jobs = [j for j in EVERY if _due(j)]
    if not jobs:
        return
    try:
        conns = await asyncio.to_thread(load_all_conns)
        state = await asyncio.to_thread(_state)
        before = json.dumps(state, sort_keys=True)
        for job in jobs:
            with contextlib.suppress(Exception):
                if job == "new_guests":
                    from .automations import run_new_guest_automations

                    await run_new_guest_automations()
                elif job == "configs":
                    for c in conns:
                        await snapshot_configs(c)
                elif job == "backups":
                    await _check_backups(conns, state)
                elif job == "disks":
                    await _check_disks(conns, state)
                elif job == "images":
                    if await asyncio.to_thread(_has_container_widgets):
                        await _check_images(state)
                elif job == "warranty":
                    await asyncio.to_thread(_check_warranty, state)
        if json.dumps(state, sort_keys=True) != before:
            await asyncio.to_thread(_save_state, state)
    except Exception:  # noqa: BLE001 - the watcher must never stop the monitor runner
        log.exception("health watcher failed")


def _has_container_widgets() -> bool:
    from .image_updates import WIDGET_TYPES
    from .models import Widget

    with SessionLocal() as db:
        return (db.scalar(select(func.count(Widget.id)).where(Widget.type.in_(WIDGET_TYPES))) or 0) > 0
