#!/usr/bin/env bash
# Deploy or update iroh-relay + bandwidth-guard on a Lightsail Ubuntu host over SSH.
#
# Usage:
#   ./scripts/deploy-node.sh <SSH_HOST> <SSH_KEY_PATH> <RELAY_HOSTNAME> <ACME_EMAIL>

set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo "Usage: $0 <SSH_HOST> <SSH_KEY_PATH> <RELAY_HOSTNAME> <ACME_EMAIL>" >&2
  exit 2
fi

SSH_HOST="$1"
SSH_KEY="$2"
RELAY_HOSTNAME="$3"
ACME_EMAIL="$4"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

SSH_OPTS=(
  -i "$SSH_KEY"
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
)

echo "==> Rendering config.toml for ${RELAY_HOSTNAME}"
TOKENS_FILE="${ROOT_DIR}/state/tokens.env"
if [[ ! -f "$TOKENS_FILE" ]]; then
  echo "ERROR: Missing ${TOKENS_FILE}. Refusing to deploy without shared_token auth." >&2
  exit 1
fi
# Build TOML array of all ATLIFY_TOKEN_* values from state/tokens.env
SHARED_TOKENS="$(
  set -a
  # shellcheck disable=SC1090
  source "$TOKENS_FILE"
  set +a
  python3 -c '
import os, json
vals = [v for k, v in sorted(os.environ.items()) if k.startswith("ATLIFY_TOKEN_") and v]
if not vals:
    raise SystemExit("No ATLIFY_TOKEN_* entries found in state/tokens.env")
print(", ".join(json.dumps(v) for v in vals))
'
)"

TMP_CONFIG="$(mktemp)"
chmod 600 "$TMP_CONFIG"
trap 'rm -f "$TMP_CONFIG"' EXIT
sed \
  -e "s|__RELAY_HOSTNAME__|${RELAY_HOSTNAME}|g" \
  -e "s|__ACME_EMAIL__|${ACME_EMAIL}|g" \
  -e "s|__SHARED_TOKENS__|${SHARED_TOKENS}|g" \
  "${ROOT_DIR}/config.toml.tmpl" > "$TMP_CONFIG"

echo "==> Copying files to ubuntu@${SSH_HOST}"
ssh "${SSH_OPTS[@]}" "ubuntu@${SSH_HOST}" "mkdir -p ~/iroh-relay"
scp "${SSH_OPTS[@]}" \
  "${ROOT_DIR}/docker-compose.yml" \
  "${ROOT_DIR}/scripts/bandwidth-guard.sh" \
  "ubuntu@${SSH_HOST}:~/iroh-relay/"
scp "${SSH_OPTS[@]}" \
  "$TMP_CONFIG" \
  "ubuntu@${SSH_HOST}:~/iroh-relay/config.toml"

echo "==> Installing Docker (if missing), configuring firewall & bandwidth guard, and starting iroh-relay"
ssh "${SSH_OPTS[@]}" "ubuntu@${SSH_HOST}" bash -s <<'REMOTE'
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  sudo apt-get update -qq
  sudo apt-get install -y -qq ca-certificates curl iproute2
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker ubuntu
fi

# Ensure iproute2 (tc) is present
if ! command -v tc >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq iproute2
fi

# Kernel network tuning for QUIC Address Discovery (UDP buffers) + BBR for lossy cellular links
sudo tee /etc/sysctl.d/99-iroh-relay.conf >/dev/null <<'SYSCTL'
net.core.rmem_max = 7500000
net.core.wmem_max = 7500000
net.core.somaxconn = 4096
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_keepalive_time = 60
net.ipv4.tcp_keepalive_intvl = 15
net.ipv4.tcp_keepalive_probes = 5
SYSCTL
sudo sysctl --system >/dev/null

# Place config and scripts (0600 on config.toml since it holds shared_token secrets)
sudo mkdir -p /etc/iroh-relay /opt/iroh-relay /usr/local/sbin
sudo cp ~/iroh-relay/docker-compose.yml /opt/iroh-relay/docker-compose.yml
sudo install -m 0600 ~/iroh-relay/config.toml /etc/iroh-relay/config.toml
rm -f ~/iroh-relay/config.toml
sudo install -m 0755 ~/iroh-relay/bandwidth-guard.sh /usr/local/sbin/iroh-bandwidth-guard

# Install systemd timer for the monthly egress guard (runs every 5 minutes + on boot)
sudo tee /etc/systemd/system/iroh-bandwidth-guard.service >/dev/null <<'UNIT'
[Unit]
Description=Iroh Relay Outbound Bandwidth & Monthly Quota Guard
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/iroh-bandwidth-guard check
UNIT

sudo tee /etc/systemd/system/iroh-bandwidth-guard.timer >/dev/null <<'TIMER'
[Unit]
Description=Run Iroh Relay Bandwidth Guard every 5 minutes

[Timer]
OnBootSec=30s
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
TIMER

sudo systemctl daemon-reload
sudo systemctl enable --now iroh-bandwidth-guard.timer
sudo /usr/local/sbin/iroh-bandwidth-guard check

# Disable unused default Ubuntu cloud daemons (~110 MB RAM saved on 512 MB Lightsail)
for u in \
  multipathd.socket multipathd.service \
  fwupd-refresh.timer fwupd.service \
  ModemManager.service udisks2.service \
  snap.amazon-ssm-agent.amazon-ssm-agent.service \
  snapd.snap-repair.timer snapd.socket snapd.service snapd.seeded.service; do
  sudo systemctl disable --now "$u" 2>/dev/null || true
done
sudo systemctl stop polkit.service 2>/dev/null || true
sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/99-low-mem.conf >/dev/null <<'JCONF'
[Journal]
SystemMaxUse=64M
RuntimeMaxUse=16M
JCONF
sudo systemctl restart systemd-journald

# Enable swap (512 MB Lightsail safety cushion for Docker pulls)
if ! swapon --show | grep -q '/swapfile'; then
  sudo fallocate -l 1G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# Start / recreate iroh-relay so updated config.toml always takes effect
cd /opt/iroh-relay
sudo docker compose pull
sudo docker compose up -d --force-recreate
sudo docker ps --filter name=iroh-relay
REMOTE

echo "==> Deployment complete for ${RELAY_HOSTNAME} (${SSH_HOST})"
