"""Starter recipes. Settings › Automations › Recipes shows them; "Add" copies one into the
recipes table, where it can be edited like any other. Changing a starter here doesn't change
copies that were already added.

Guest steps run with bash when the guest has it (sh otherwise), after the prelude in
app/recipes.py, which gives every step ``hub_install <packages>`` (apt, apk or dnf), ``hub_os``
(the ID from /etc/os-release) and the variables HUB_GUEST_NAME, HUB_VMID and HUB_GUEST_KIND.
"""

from __future__ import annotations

UPDATE = """set -e
case "$(hub_os)" in
  alpine) apk update && apk upgrade ;;
  fedora|rocky|almalinux|centos|rhel) dnf -y upgrade ;;
  *)
    apt-get update
    apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade
    apt-get -y autoremove --purge
    apt-get clean
    ;;
esac
if [ -f /var/run/reboot-required ]; then echo "A reboot is recommended."; fi"""

DOCKER = """set -e
if [ "$(hub_os)" = alpine ]; then
  apk add --no-cache docker docker-cli-compose
  rc-update add docker default
  service docker start
else
  hub_install ca-certificates curl
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker 2>/dev/null || true
fi
docker --version
docker compose version"""

DOCKER_CHECK = """set -e
for i in $(seq 1 20); do docker info >/dev/null 2>&1 && break; sleep 1; done
docker run --rm hello-world | grep -m1 "Hello from Docker\""""

TOOLS = """set -e
hub_install curl wget git htop nano vim ca-certificates unzip jq"""

TIMEZONE = """set -e
[ -e "/usr/share/zoneinfo/$TIMEZONE" ] || hub_install tzdata
if command -v timedatectl >/dev/null 2>&1 && timedatectl set-timezone "$TIMEZONE" 2>/dev/null; then :; else
  ln -sf "/usr/share/zoneinfo/$TIMEZONE" /etc/localtime
  echo "$TIMEZONE" > /etc/timezone
fi
date"""

UNATTENDED = """set -e
case "$(hub_os)" in
  debian|ubuntu) ;;
  *) echo "Automatic security updates here are for Debian and Ubuntu only; skipping."; exit 0 ;;
esac
hub_install unattended-upgrades apt-listchanges
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
systemctl enable --now unattended-upgrades 2>/dev/null || true
echo "Security updates will install automatically every day.\""""

SSH_KEY = """set -e
[ -n "$PUBLIC_KEY" ] || { echo "No key given"; exit 1; }
mkdir -p /root/.ssh && chmod 700 /root/.ssh
touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
grep -qxF "$PUBLIC_KEY" /root/.ssh/authorized_keys || echo "$PUBLIC_KEY" >> /root/.ssh/authorized_keys
if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then hub_install openssh-server; fi
if [ "$(hub_os)" = alpine ]; then rc-update add sshd default; service sshd start || true
else systemctl enable --now ssh 2>/dev/null || systemctl enable --now sshd 2>/dev/null || true; fi
echo "Key added for root.\""""

TAILSCALE = """set -e
hub_install curl ca-certificates
command -v tailscale >/dev/null 2>&1 || curl -fsSL https://tailscale.com/install.sh | sh
if [ "$(hub_os)" = alpine ]; then rc-update add tailscale default; service tailscale start || true; fi
tailscale up --authkey="$TS_AUTHKEY" --hostname="${TS_HOSTNAME:-$HUB_GUEST_NAME}" $TS_EXTRA_ARGS
tailscale ip -4"""

NODE_EXPORTER = """set -e
if [ "$(hub_os)" = alpine ]; then
  apk add --no-cache prometheus-node-exporter
  rc-update add node-exporter default; service node-exporter start
else
  hub_install prometheus-node-exporter
  systemctl enable --now prometheus-node-exporter 2>/dev/null || true
fi
ip=$(hostname -I 2>/dev/null | awk '{print $1}')
echo "node_exporter is on ${ip:-this guest}:9100. Add that target to Prometheus.\""""

CLEANUP = """case "$(hub_os)" in
  alpine) apk cache clean 2>/dev/null || true ;;
  fedora|rocky|almalinux|centos|rhel) dnf -y autoremove; dnf clean all ;;
  *) apt-get -y autoremove --purge; apt-get clean ;;
esac
command -v journalctl >/dev/null 2>&1 && journalctl --vacuum-time=14d || true
command -v docker >/dev/null 2>&1 && docker image prune -f || true
df -h /"""


def _run(name: str, script: str) -> dict:
    return {"name": name, "type": "run", "run": script}


def _host(name: str, action: str, **options) -> dict:
    return {"name": name, "type": "host", "action": action, "options": options}


def _restart(name: str = "Restart the guest") -> dict:
    return {"name": name, "type": "restart"}


def _var(name: str, label: str, default: str = "", secret: bool = False, help: str = "", required: bool = True) -> dict:
    return {"name": name, "label": label, "default": default, "secret": secret, "help": help, "required": required}


LIBRARY: dict[str, dict] = {
    "new-ct": {
        "name": "New container: update + Docker",
        "description": "Everything a fresh Debian or Ubuntu container usually needs: updates, common tools, your time zone, "
                       "Docker features turned on, Docker and Compose installed and checked.",
        "applies_to": "lxc",
        "steps": [
            _run("Update packages", UPDATE),
            _run("Install common tools", TOOLS),
            _run("Set the time zone", TIMEZONE),
            _host("Turn on Docker features", "docker-ready", apparmor=True),
            _restart(),
            _run("Install Docker and Compose", DOCKER),
            _run("Check Docker works", DOCKER_CHECK),
        ],
        "variables": [_var("TIMEZONE", "Time zone", "America/Boise", help="A tz database name, like Europe/London.")],
    },
    "update": {
        "name": "Update and upgrade",
        "description": "Refresh the package lists and install every update (apt, apk or dnf), then clean up.",
        "applies_to": "any",
        "steps": [_run("Update packages", UPDATE)],
        "variables": [],
    },
    "docker": {
        "name": "Docker host",
        "description": "Turn on nesting and keyctl (and AppArmor unconfined) for the container, restart it, then install Docker "
                       "and Compose and run hello-world. On a VM the container steps are skipped.",
        "applies_to": "any",
        "steps": [
            _host("Turn on Docker features", "docker-ready", apparmor=True),
            _restart(),
            _run("Install Docker and Compose", DOCKER),
            _run("Check Docker works", DOCKER_CHECK),
        ],
        "variables": [],
    },
    "tools": {
        "name": "Common tools",
        "description": "curl, wget, git, htop, nano, vim, unzip and jq.",
        "applies_to": "any",
        "steps": [_run("Install common tools", TOOLS)],
        "variables": [],
    },
    "timezone": {
        "name": "Set the time zone",
        "description": "Set the guest's clock to your time zone.",
        "applies_to": "any",
        "steps": [_run("Set the time zone", TIMEZONE)],
        "variables": [_var("TIMEZONE", "Time zone", "America/Boise", help="A tz database name, like Europe/London.")],
    },
    "unattended": {
        "name": "Automatic security updates",
        "description": "Install unattended-upgrades so Debian and Ubuntu guests patch themselves daily.",
        "applies_to": "any",
        "steps": [_run("Turn on automatic security updates", UNATTENDED)],
        "variables": [],
    },
    "ssh-key": {
        "name": "Add my SSH key",
        "description": "Add a public key to root's authorized_keys and make sure the SSH server runs.",
        "applies_to": "any",
        "steps": [_run("Add the key", SSH_KEY)],
        "variables": [_var("PUBLIC_KEY", "Public key", help="One line, like ssh-ed25519 AAAA… you@laptop")],
    },
    "tailscale": {
        "name": "Join Tailscale",
        "description": "Pass /dev/net/tun into the container, restart it, then install Tailscale and log in with an auth key.",
        "applies_to": "any",
        "steps": [
            _host("Pass through the tun device", "tun-device"),
            _restart(),
            _run("Install Tailscale and connect", TAILSCALE),
        ],
        "variables": [
            _var("TS_AUTHKEY", "Auth key", secret=True, help="From the Tailscale admin console. You can pick one from the vault."),
            _var("TS_HOSTNAME", "Tailscale name", help="Leave empty to use the guest's name.", required=False),
            _var("TS_EXTRA_ARGS", "Extra flags", help="For example --ssh or --advertise-exit-node.", required=False),
        ],
    },
    "node-exporter": {
        "name": "Prometheus node exporter",
        "description": "Install node_exporter on port 9100 so Prometheus can scrape the guest.",
        "applies_to": "any",
        "steps": [_run("Install node_exporter", NODE_EXPORTER)],
        "variables": [],
    },
    "cleanup": {
        "name": "Clean up disk space",
        "description": "Remove unused packages, the package cache, journal logs older than 14 days and dangling Docker images.",
        "applies_to": "any",
        "steps": [_run("Clean up", CLEANUP)],
        "variables": [],
    },
}
