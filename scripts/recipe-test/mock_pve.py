"""A tiny mock of the Proxmox VE API, for testing recipes (and anything else that only needs
guests, power, tasks, snapshots and the QEMU guest agent). Not a real Proxmox.

    python3 mock_pve.py [port]          # default 8006, plain http

Guests: 101 "web" (lxc, tags debian;docker), 102 "db" (lxc, tag debian), 201 "vm" (qemu).
Health views (Phase 7) see one node with a ZFS pool "vault" at 85%, a backup of 101 from yesterday,
one of 102 from 20 days ago, 201 in no backup job, a failed vzdump of 102, the enterprise repository
on without a subscription and one pending package. POST /nodes/pve/lxc adds a stopped container.
Every task finishes at once. The guest agent's exec really runs the command here (in this
container), so VM steps can be tested too. Any auth is accepted.
"""

import json
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

NODE = "pve"
GUESTS = {
    101: {"type": "lxc", "name": "web", "tags": "debian;docker", "status": "running"},
    102: {"type": "lxc", "name": "db", "tags": "debian", "status": "running"},
    201: {"type": "qemu", "name": "vm", "tags": "", "status": "running"},
}
SNAPSHOTS: dict[int, list[dict]] = {k: [] for k in GUESTS}
EXECS: dict[int, dict] = {}
CALLS: list[str] = []  # GET /mock/calls returns these, for tests
LOCK = threading.Lock()
_pid = [1000]


def upid(kind: str, vmid) -> str:
    return f"UPID:{NODE}:0000{int(time.time()) % 10000:04X}:00000001:{int(time.time()):08X}:{kind}:{vmid}:root@pam:"


STARTED = int(time.time())
BACKUPS = [
    {"volid": "local:backup/vzdump-lxc-101.tar.zst", "vmid": 101, "ctime": STARTED - 86400, "size": 1 << 28, "format": "tar.zst"},
    {"volid": "local:backup/vzdump-lxc-102.tar.zst", "vmid": 102, "ctime": STARTED - 20 * 86400, "size": 1 << 27, "format": "tar.zst"},
]
TEMPLATES = [{"volid": "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst", "size": 1 << 27, "format": "tzst"}]
FAILED_UPID = f"UPID:{NODE}:00001234:00000001:{STARTED - 3600:08X}:vzdump:102:root@pam:"
DESCRIPTIONS: dict[int, str] = {}


def resources():
    out = [{"id": f"node/{NODE}", "type": "node", "node": NODE, "status": "online", "cpu": 0.1, "maxcpu": 8,
            "mem": 4 << 30, "maxmem": 32 << 30, "uptime": 1000},
           {"id": f"storage/{NODE}/local", "type": "storage", "storage": "local", "node": NODE, "status": "available",
            "content": "backup,vztmpl,iso", "shared": 0, "disk": 10 << 30, "maxdisk": 100 << 30},
           {"id": f"storage/{NODE}/local-zfs", "type": "storage", "storage": "local-zfs", "node": NODE, "status": "available",
            "content": "rootdir,images", "shared": 0, "disk": 100 << 30, "maxdisk": 1 << 40}]
    for vmid, g in GUESTS.items():
        out.append({"id": f"{g['type']}/{vmid}", "type": g["type"], "node": NODE, "vmid": vmid, "name": g["name"],
                    "status": g["status"], "tags": g["tags"], "cpu": 0.01, "maxcpu": 2, "mem": 256 << 20, "maxmem": 1 << 30,
                    "disk": 1 << 30, "maxdisk": 8 << 30, "uptime": 100 if g["status"] == "running" else 0})
    return out


def run_exec(pid: int, command: list[str], stdin: str) -> None:
    try:
        p = subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=600)
        EXECS[pid] = {"exited": 1, "exitcode": p.returncode, "out-data": p.stdout, "err-data": p.stderr}
    except Exception as exc:  # noqa: BLE001
        EXECS[pid] = {"exited": 1, "exitcode": 127, "err-data": str(exc)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, data, code=200):
        body = json.dumps({"data": data}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def form(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n).decode() if n else ""
        if self.headers.get("Content-Type", "").startswith("application/json"):
            return json.loads(raw or "{}")
        return {k: (v if len(v) > 1 else v[0]) for k, v in parse_qs(raw, keep_blank_values=True).items()}

    def handle_any(self, method: str):
        u = urlparse(self.path)
        path = unquote(u.path).removeprefix("/api2/json")
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if path == "/mock/calls":
            return self.reply(CALLS)
        body = self.form() if method in ("POST", "PUT") else {}
        with LOCK:
            CALLS.append(f"{method} {path}")
        if path == "/version":
            return self.reply({"version": "8.3.0", "release": "8.3"})
        if path == "/cluster/resources":
            return self.reply(resources())
        if path == f"/nodes/{NODE}/storage":
            return self.reply([{"storage": "local", "content": "backup,vztmpl,iso", "active": 1, "type": "dir"},
                               {"storage": "local-zfs", "content": "rootdir,images", "active": 1, "type": "zfspool",
                                "avail": 500 << 30, "total": 1 << 40}])
        if (c := re.fullmatch(rf"/nodes/{NODE}/storage/([^/]+)/content", path)):
            if c[1] != "local":
                return self.reply([])
            return self.reply(BACKUPS if q.get("content") == "backup" else TEMPLATES if q.get("content") == "vztmpl" else [])
        if path == "/nodes":
            return self.reply([{"node": NODE, "status": "online", "cpu": 0.1, "maxcpu": 8}])
        if path == "/cluster/backup-info/not-backed-up":
            return self.reply([{"vmid": vmid, "name": g["name"], "type": g["type"]} for vmid, g in GUESTS.items() if vmid not in (101, 102)])
        if path == "/cluster/backup":
            return self.reply([{"id": "backup-weekly", "schedule": "sun 01:00", "storage": "local", "vmid": "101,102", "enabled": 1,
                                "mode": "snapshot"}])
        if path == "/cluster/tasks":
            return self.reply([{"upid": FAILED_UPID, "type": "vzdump", "id": "102", "node": NODE, "status": "job errors",
                                "starttime": STARTED - 3600, "endtime": STARTED - 3500, "user": "root@pam"}])
        if path == "/cluster/nextid":
            return self.reply(str(max(GUESTS) + 1 if max(GUESTS) >= 200 else 300))
        if path == f"/nodes/{NODE}/status":
            return self.reply({"cpu": 0.12, "uptime": 86400 * 3, "loadavg": ["0.10", "0.20", "0.30"], "pveversion": "pve-manager/8.3.0/abc",
                               "kversion": "Linux 6.8.12-4-pve", "current-kernel": {"release": "6.8.12-4-pve"},
                               "cpuinfo": {"model": "Intel(R) Core(TM) i7-9700K", "cpus": 8, "sockets": 1},
                               "memory": {"used": 12 << 30, "total": 32 << 30}, "swap": {"used": 0, "total": 8 << 30},
                               "rootfs": {"used": 20 << 30, "total": 100 << 30}, "boot-info": {"mode": "efi"}})
        if path == f"/nodes/{NODE}/subscription":
            return self.reply({"status": "notfound"})
        if path == f"/nodes/{NODE}/apt/repositories":
            return self.reply({"errors": [], "infos": [], "files": [],
                               "standard-repos": [{"handle": "enterprise", "name": "Enterprise", "status": 1},
                                                  {"handle": "no-subscription", "name": "No-Subscription"}]})
        if path == f"/nodes/{NODE}/apt/update":
            return self.reply([{"Package": "pve-manager", "Version": "8.3.2", "OldVersion": "8.3.0", "Title": "Proxmox VE manager"}])
        if path == f"/nodes/{NODE}/disks/list":
            return self.reply([{"devpath": "/dev/sda", "model": "ST2000NM000A", "serial": "ZA1", "size": 2 * 10**12, "health": "PASSED",
                                "type": "hdd", "used": "ZFS", "wearout": "N/A"},
                               {"devpath": "/dev/sdb", "model": "Samsung SSD 870", "serial": "S5Y", "size": 5 * 10**11, "health": "PASSED",
                                "type": "ssd", "used": "LVM", "wearout": 97}])
        if path == f"/nodes/{NODE}/disks/zfs":
            return self.reply([{"name": "vault", "size": 2 * 10**12, "alloc": 17 * 10**11, "free": 3 * 10**11, "frag": 12,
                                "dedup": 1.0, "health": "ONLINE"}])
        if path == f"/nodes/{NODE}/disks/zfs/vault":
            return self.reply({"name": "vault", "state": "ONLINE", "errors": "No known data errors",
                               "scan": "scrub repaired 0B in 01:02:03 with 0 errors", "children": []})
        if path == f"/nodes/{NODE}/network":
            return self.reply([{"iface": "vmbr0", "type": "bridge", "active": 1}])
        if path == f"/nodes/{NODE}/lxc" and method == "POST":
            vmid = int(body.get("vmid"))
            GUESTS[vmid] = {"type": "lxc", "name": body.get("hostname", f"ct{vmid}"), "tags": body.get("tags", ""), "status": "stopped"}
            SNAPSHOTS[vmid] = []
            return self.reply(upid("vzcreate", vmid))
        if re.fullmatch(rf"/nodes/{NODE}/tasks/[^/]+/status", path):
            return self.reply({"status": "stopped", "exitstatus": "OK"})
        m = re.fullmatch(rf"/nodes/{NODE}/(lxc|qemu)/(\d+)(/.*)?", path)
        if not m or int(m[2]) not in GUESTS or GUESTS[int(m[2])]["type"] != m[1]:
            return self.reply(None, 404)
        vmid, rest, g = int(m[2]), m[3] or "", GUESTS[int(m[2])]
        if rest == "/status/current":
            return self.reply({"status": g["status"], "name": g["name"], "cpus": 2, "maxmem": 1 << 30, "mem": 1 << 28,
                               "cpu": 0.01, "disk": 1 << 30, "maxdisk": 8 << 30, "uptime": 100})
        if rest == "/rrddata":
            return self.reply([])
        if rest == "/interfaces":
            return self.reply([{"name": "eth0", "inet": f"10.0.0.{vmid % 256}/24"}])
        if rest == "/config" and method == "PUT":
            if "tags" in body:
                g["tags"] = body["tags"]
            if "description" in body:
                DESCRIPTIONS[vmid] = body["description"]
            for key in str(body.get("delete") or "").split(","):
                if key == "tags":
                    g["tags"] = ""
                elif key == "description":
                    DESCRIPTIONS.pop(vmid, None)
            return self.reply(None)
        if rest == "/config":
            cfg = {"hostname": g["name"], "cores": 2, "memory": 1024, "tags": g["tags"], "digest": "x"}
            if vmid in DESCRIPTIONS:
                cfg["description"] = DESCRIPTIONS[vmid]
            return self.reply(cfg)
        if method == "POST" and (a := re.fullmatch(r"/status/(start|stop|shutdown|reboot)", rest)):
            g["status"] = "running" if a[1] in ("start", "reboot") else "stopped"
            return self.reply(upid(f"vz{a[1]}", vmid))
        if rest == "/snapshot":
            if method == "POST":
                SNAPSHOTS[vmid].append({"name": body.get("snapname"), "description": body.get("description", ""),
                                        "snaptime": int(time.time())})
                return self.reply(upid("vzsnapshot", vmid))
            return self.reply(SNAPSHOTS[vmid] + [{"name": "current"}])
        if (s := re.fullmatch(r"/snapshot/([^/]+)(/rollback)?", rest)):
            if method == "DELETE":
                SNAPSHOTS[vmid] = [x for x in SNAPSHOTS[vmid] if x["name"] != s[1]]
            if s[2] and body.get("start") in ("1", 1):
                g["status"] = "running"
            return self.reply(upid("vzrollback" if s[2] else "vzdelsnapshot", vmid))
        if rest == "/agent/ping":
            return self.reply({})
        if rest == "/agent/exec" and method == "POST":
            cmd = body.get("command")
            cmd = cmd if isinstance(cmd, list) else [cmd]
            _pid[0] += 1
            pid = _pid[0]
            EXECS[pid] = {"exited": 0}
            threading.Thread(target=run_exec, args=(pid, cmd, body.get("input-data", "")), daemon=True).start()
            return self.reply({"pid": pid})
        if rest == "/agent/exec-status":
            return self.reply(EXECS.get(int(q.get("pid", 0)), {"exited": 1, "exitcode": 1}))
        return self.reply(None, 501)

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8006
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
