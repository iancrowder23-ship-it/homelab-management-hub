"""Command access to Proxmox nodes for recipes (app/recipes.py).

The Proxmox API can't run a command inside a container, so the hub reaches the node over SSH with
its own key. That key is locked down: its authorized_keys line is

    restrict,command="/usr/local/sbin/homelab-hub-helper" ssh-ed25519 AAAA… homelab-hub

so whatever the hub asks for, sshd only ever runs the helper below, which allows a short list of
verbs on one container at a time (run a script inside it, read its config, and two fixed config
changes for Docker and Tailscale), plus a read-only list of the node's pending updates. It can't open
a shell on the node.

The key pair is made on first use and kept in the ``ssh`` integrations row (secret purpose
"integration", so key rotation and hub backups cover it). Each connection pins the node's host
key the first time it connects (trust on first use); "Forget host key" clears the pin.
"""

from __future__ import annotations

import asyncio
import shlex
import warnings
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from urllib.parse import urlparse

from cryptography.utils import CryptographyDeprecationWarning

with warnings.catch_warnings():  # asyncssh still imports DSA support, which the hub never uses
    warnings.simplefilter("ignore", CryptographyDeprecationWarning)
    import asyncssh
from sqlalchemy.orm import Session

from .crypto import decrypt_json, encrypt_json
from .db import SessionLocal
from .models import Integration, ProxmoxConnection

PURPOSE = "ssh"
HELPER_PATH = "/usr/local/sbin/homelab-hub-helper"
HELPER_VERSION = 2
KEY_COMMENT = "homelab-hub"
HOST_ACTIONS = ("docker-ready", "tun-device")

HELPER = r"""#!/bin/bash
# homelab-hub-helper: the only program the Homelab Hub's SSH key may run (see the
# command="..." option on its line in /root/.ssh/authorized_keys). One verb, one guest:
#   ping                       version check
#   apt-list                   the node's pending package updates (read-only, from apt's cache)
#   exec <vmid>                run the script on stdin inside container <vmid>
#   config <vmid>              print the container's config
#   docker-ready <vmid> [apparmor]   nesting (+ keyctl when unprivileged); optional AppArmor unconfined
#   tun-device <vmid>          pass /dev/net/tun through (Tailscale, WireGuard)
# To remove the hub's access: delete its line from authorized_keys and this file.
set -u
VERSION=__VERSION__
read -r verb vmid opt extra <<< "${SSH_ORIGINAL_COMMAND:-}"

fail() { echo "homelab-hub-helper: $*" >&2; exit 64; }
[ -n "${extra:-}" ] && fail "too many arguments"
if [ "${verb:-}" = ping ]; then
  echo "homelab-hub-helper $VERSION"
  pveversion 2>/dev/null || true
  exit 0
fi
if [ "${verb:-}" = apt-list ]; then
  [ -z "${vmid:-}" ] || fail "apt-list takes no arguments"
  apt list --upgradable 2>/dev/null | tail -n +2
  exit 0
fi
case "${vmid:-}" in ''|*[!0-9]*) fail "a numeric guest id is needed" ;; esac
conf="/etc/pve/lxc/$vmid.conf"
[ -f "$conf" ] || fail "container $vmid isn't on this node (VMs use the QEMU guest agent instead)"

# Add a raw lxc.* line to the container's own section (before any [snapshot] sections).
add_line() {
  grep -qxF "$1" "$conf" && return 0
  local tmp
  tmp=$(mktemp)
  awk -v line="$1" 'BEGIN{done=0} /^\[/ && !done {print line; done=1} {print} END{if(!done) print line}' "$conf" > "$tmp"
  cat "$tmp" > "$conf"
  rm -f "$tmp"
  echo "added: $1"
}

case "$verb" in
  exec)
    [ -z "${opt:-}" ] || fail "exec takes no options"
    pct status "$vmid" | grep -q running || fail "container $vmid isn't running"
    tmp=$(mktemp)
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp"
    step=/tmp/.homelab-hub-step-$$.sh
    pct push "$vmid" "$tmp" "$step" --perms 0700 || fail "couldn't copy the script into $vmid"
    pct exec "$vmid" -- /bin/sh -c "if command -v bash >/dev/null 2>&1; then bash $step; else sh $step; fi; rc=\$?; rm -f $step; exit \$rc"
    exit $?
    ;;
  config)
    pct config "$vmid"
    ;;
  docker-ready)
    case "${opt:-}" in ''|apparmor) ;; *) fail "unknown option $opt" ;; esac
    current=$(sed -n 's/^features: //p' "$conf" | head -n1)
    want="nesting=1"
    grep -q '^unprivileged: 1' "$conf" && want="nesting=1,keyctl=1"
    features="$current"
    for kv in ${want//,/ }; do
      features=$(printf '%s' "$features" | tr ',' '\n' | grep -v "^${kv%%=*}=" | paste -sd, -)
      features="${features:+$features,}$kv"
    done
    if [ "$features" != "$current" ]; then
      pct set "$vmid" --features "$features" || exit 1
      echo "features: $features"
    else
      echo "features already set: $current"
    fi
    [ "${opt:-}" = apparmor ] && add_line "lxc.apparmor.profile: unconfined"
    echo "Restart the container for this to take effect."
    ;;
  tun-device)
    [ -z "${opt:-}" ] || fail "tun-device takes no options"
    add_line "lxc.cgroup2.devices.allow: c 10:200 rwm"
    add_line "lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file"
    echo "Restart the container for this to take effect."
    ;;
  *)
    fail "not allowed: ${verb:-nothing}"
    ;;
esac
""".replace("__VERSION__", str(HELPER_VERSION))


class SshError(Exception):
    pass


# --- the hub's key ------------------------------------------------------------------------


def _row(db: Session) -> Integration | None:
    from sqlalchemy import select

    return db.scalar(select(Integration).where(Integration.type == "ssh"))


def hub_key(db: Session) -> tuple[str, str]:
    """(public key line, private key PEM), made on first use. Commits when it makes one."""
    row = _row(db)
    secret = decrypt_json(row.secret_config_enc, PURPOSE, {}) if row else {}
    if row and secret.get("private_key") and row.config.get("public_key"):
        return row.config["public_key"], secret["private_key"]
    key = asyncssh.generate_private_key("ssh-ed25519", comment=KEY_COMMENT)
    public = key.export_public_key().decode().strip()
    private = key.export_private_key().decode()
    if not row:
        row = Integration(type="ssh", config={})
        db.add(row)
    row.config = {"public_key": public}
    row.secret_config_enc = encrypt_json({"private_key": private}, PURPOSE)
    db.commit()
    return public, private


def authorized_line(public_key: str) -> str:
    return f'restrict,command="{HELPER_PATH}" {public_key}'


def install_script(public_key: str) -> str:
    """What the admin pastes into the node's shell (Datacenter › node › Shell). Safe to paste again:
    it replaces the helper and the hub's key line."""
    line = authorized_line(public_key)
    return "\n".join([
        "# Homelab Hub: install the command helper and the hub's locked-down key",
        f"cat > {HELPER_PATH} <<'HOMELAB_HUB_HELPER'",
        HELPER.rstrip("\n"),
        "HOMELAB_HUB_HELPER",
        f"chmod 755 {HELPER_PATH}",
        "mkdir -p /root/.ssh && chmod 700 /root/.ssh && touch /root/.ssh/authorized_keys",
        "chmod 600 /root/.ssh/authorized_keys 2>/dev/null || true  # on Proxmox it links to /etc/pve/priv, which sets its own",
        f"grep -v ' {KEY_COMMENT}$' /root/.ssh/authorized_keys > /tmp/hub-keys; cat /tmp/hub-keys > /root/.ssh/authorized_keys; rm -f /tmp/hub-keys",
        f"echo {shlex.quote(line)} >> /root/.ssh/authorized_keys",
        "echo 'Homelab Hub helper installed.'",
        "",
    ])


def uninstall_script() -> str:
    return "\n".join([
        f"grep -v ' {KEY_COMMENT}$' /root/.ssh/authorized_keys > /tmp/hub-keys; cat /tmp/hub-keys > /root/.ssh/authorized_keys; rm -f /tmp/hub-keys",
        f"rm -f {HELPER_PATH}",
        "",
    ])


# --- connecting ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Target:
    connection_id: int
    host: str
    port: int
    user: str
    host_key: str | None
    private_key: str


def target_for(conn_id: int) -> Target:
    with SessionLocal() as db:
        c = db.get(ProxmoxConnection, conn_id)
        if not c:
            raise SshError("Proxmox connection not found")
        if not c.ssh_enabled:
            raise SshError(f"Command access isn't set up for {c.name}. Set it up in Settings › Proxmox.")
        _, private = hub_key(db)
        return Target(c.id, c.ssh_host or urlparse(c.base_url).hostname or "", c.ssh_port or 22, c.ssh_user or "root",
                      c.ssh_host_key, private)


def _pin(conn_id: int, key_line: str) -> None:
    with SessionLocal() as db:
        c = db.get(ProxmoxConnection, conn_id)
        if c and not c.ssh_host_key:
            c.ssh_host_key = key_line
            db.commit()


def fingerprint(key_line: str | None) -> str | None:
    if not key_line:
        return None
    try:
        return asyncssh.import_public_key(key_line).get_fingerprint("sha256")
    except (asyncssh.KeyImportError, ValueError):
        return None


async def _connect(t: Target) -> asyncssh.SSHClientConnection:
    key = asyncssh.import_private_key(t.private_key)
    known = ([asyncssh.import_public_key(t.host_key)], [], []) if t.host_key else None
    try:
        conn = await asyncio.wait_for(
            asyncssh.connect(t.host, port=t.port, username=t.user, client_keys=[key], known_hosts=known,
                             agent_path=None, config=None, preferred_auth="publickey"),
            timeout=15,
        )
    except asyncssh.HostKeyNotVerifiable as exc:
        raise SshError("The node's host key changed since the hub first connected. If you reinstalled the node, "
                       "use Forget host key in Settings › Proxmox and test again.") from exc
    except asyncssh.PermissionDenied as exc:
        raise SshError(f"The node refused the hub's key for {t.user}. Paste the setup commands into the node's shell.") from exc
    except (OSError, TimeoutError, asyncssh.Error) as exc:
        raise SshError(f"Couldn't reach {t.host}:{t.port} over SSH: {exc or exc.__class__.__name__}") from exc
    if not t.host_key:
        server_key = conn.get_server_host_key()
        if server_key:
            await asyncio.to_thread(_pin, t.connection_id, server_key.export_public_key().decode().strip())
    return conn


async def run(conn_id: int, command: str, stdin: str = "", on_output: Callable[[str], Awaitable[None] | None] | None = None,
              cancel: asyncio.Event | None = None, timeout: float = 3600) -> tuple[int, str]:
    """Run one helper verb. Output (stdout and stderr together) goes to ``on_output`` as it arrives.
    Returns (exit status, all output). Cancelling closes the connection, which ends the command."""
    t = await asyncio.to_thread(target_for, conn_id)
    conn = await _connect(t)
    out: list[str] = []
    try:
        async with conn:
            proc = await conn.create_process(command, stderr=asyncssh.STDOUT, encoding="utf-8", errors="replace")
            if stdin:
                proc.stdin.write(stdin)
            proc.stdin.write_eof()

            async def pump():
                while True:
                    chunk = await proc.stdout.read(4096)
                    if not chunk:
                        break
                    out.append(chunk)
                    if on_output:
                        r = on_output(chunk)
                        if asyncio.iscoroutine(r):
                            await r

            reader = asyncio.create_task(pump())
            waiters = [reader] + ([asyncio.create_task(cancel.wait())] if cancel else [])
            done, pending = await asyncio.wait(waiters, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
            if reader not in done:
                proc.terminate()
                proc.close()
                return (130 if cancel and cancel.is_set() else 124), "".join(out)
            await proc.wait()
            return (proc.exit_status if proc.exit_status is not None else -1), "".join(out)
    except asyncssh.Error as exc:
        raise SshError(str(exc) or exc.__class__.__name__) from exc


async def ping(conn_id: int) -> dict:
    """Checks the key, the pinned host key and the helper's version."""
    status, output = await run(conn_id, "ping", timeout=20)
    first = output.strip().splitlines()[0] if output.strip() else ""
    version = int(first.rsplit(" ", 1)[-1]) if first.startswith("homelab-hub-helper ") and first.rsplit(" ", 1)[-1].isdigit() else None
    if status != 0 or version is None:
        raise SshError("The node accepted the key but the helper didn't answer. Paste the setup commands again. " + output.strip()[:300])
    lines = output.strip().splitlines()
    return {"helper_version": version, "helper_current": version >= HELPER_VERSION, "pve": lines[1] if len(lines) > 1 else None}
