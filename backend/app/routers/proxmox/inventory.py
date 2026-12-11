"""Proxmox inventory: cluster resources, guest details and addresses, and tasks."""

import asyncio
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.concurrency import run_in_threadpool

from ...deps import require_role
from ...models import User
from ...proxmox import ProxmoxError, cluster_resources, load_all_conns
from .common import UPID_RE, _client, _guest_path, _node, _pve

router = APIRouter()

@router.get("/resources")
async def resources(_: User = Depends(require_role("viewer"))):
    conns = await run_in_threadpool(load_all_conns)
    return {"connections": await asyncio.gather(*(cluster_resources(c) for c in conns))}


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}")
async def guest_detail(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    try:
        current, config, rrd = await asyncio.gather(
            client.request("GET", f"{path}/status/current"),
            client.request("GET", f"{path}/config"),
            client.request("GET", f"{path}/rrddata", params={"timeframe": "hour", "cf": "AVERAGE"}),
        )
    except ProxmoxError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from exc
    return {"status": current, "config": config, "rrd": rrd}


@router.get("/{conn_id}/{node}/{kind}/{vmid:int}/addresses")
async def guest_addresses(conn_id: int, node: str, kind: str, vmid: int, _: User = Depends(require_role("viewer"))):
    """The guest's IP addresses, for "Create service from this guest". Containers report them
    directly; VMs need the QEMU guest agent. Never fails: ``error`` says why there are none."""
    path = _guest_path(node, kind, vmid)
    client = await _client(conn_id)
    out: list[dict] = []
    try:
        if kind == "lxc":
            for i in await client.request("GET", f"{path}/interfaces") or []:
                ips = [a.split("/")[0] for a in (i.get("inet"), i.get("inet6")) if a]
                out.append({"name": i.get("name"), "ips": ips})
        else:
            data = await client.request("GET", f"{path}/agent/network-get-interfaces") or {}
            for i in data.get("result", []):
                ips = [a.get("ip-address") for a in i.get("ip-addresses", []) if a.get("ip-address")]
                out.append({"name": i.get("name"), "ips": ips})
    except (ProxmoxError, OSError) as exc:
        return {"interfaces": [], "error": str(exc)}
    out = [i for i in out if i["name"] != "lo" and i["ips"]]
    for i in out:
        i["ips"] = [ip for ip in i["ips"] if not ip.startswith(("127.", "::1", "fe80:"))]
    return {"interfaces": [i for i in out if i["ips"]], "error": None}


@router.get("/{conn_id}/tasks")
async def cluster_tasks(conn_id: int, limit: int = 50, _: User = Depends(require_role("viewer"))):
    """Recent and running tasks across the cluster, newest first."""
    client = await _client(conn_id)
    tasks = await _pve(client, "GET", "/cluster/tasks") or []
    tasks.sort(key=lambda t: t.get("starttime", 0), reverse=True)
    return tasks[: max(1, min(limit, 500))]


@router.get("/{conn_id}/{node}/tasks/{upid}")
async def task_detail(conn_id: int, node: str, upid: str, _: User = Depends(require_role("viewer"))):
    if not UPID_RE.match(upid):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "bad task id")
    client = await _client(conn_id)
    base = f"/nodes/{_node(node)}/tasks/{quote(upid, safe='')}"
    st, log_lines = await asyncio.gather(_pve(client, "GET", f"{base}/status"), _pve(client, "GET", f"{base}/log", params={"limit": 1000}))
    return {"status": st, "log": [line.get("t", "") for line in log_lines or []]}
