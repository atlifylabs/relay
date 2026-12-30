#!/usr/bin/env bash
# Build and deploy the Rust non-root, systemd-sandboxed outbound telemetry pusher
# (zero listening ports, ~3 MB RAM) to a Lightsail relay node.
#
# Usage:
#   ./scripts/deploy-metrics-agent.sh <SSH_HOST> <SSH_KEY_PATH> <REGION> <RELAY_HOSTNAME> [INGEST_URL]

set -euo pipefail

if [[ $# -lt 4 || $# -gt 5 ]]; then
  echo "Usage: $0 <SSH_HOST> <SSH_KEY_PATH> <REGION> <RELAY_HOSTNAME> [INGEST_URL]" >&2
  exit 2
fi

SSH_HOST="$1"
SSH_KEY="$2"
RELAY_REGION="$3"
RELAY_HOSTNAME="$4"
INGEST_URL="${5:-https://status.atlify.com/api/ingest}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
METRICS_ENV="${ROOT_DIR}/state/metrics.env"
AGENT_DIR="${ROOT_DIR}/metrics-agent"
TARGET="x86_64-unknown-linux-gnu"
BIN_PATH="${AGENT_DIR}/target/${TARGET}/release/atlify-metrics-agent"

if [[ ! -f "$METRICS_ENV" ]]; then
  echo "ERROR: Missing ${METRICS_ENV} with ATLIFY_METRICS_TOKEN." >&2
  exit 1
fi

# shellcheck disable=SC1090
source "$METRICS_ENV"
if [[ -z "${ATLIFY_METRICS_TOKEN:-}" ]]; then
  echo "ERROR: ATLIFY_METRICS_TOKEN is empty in ${METRICS_ENV}." >&2
  exit 1
fi

echo "==> Building Rust atlify-metrics-agent (${TARGET})"
(
  cd "$AGENT_DIR"
  RUSTFLAGS="--remap-path-prefix=${HOME}=/build" \
  CFLAGS="-ffile-prefix-map=${HOME}=/build" \
    cargo build --release --target "$TARGET"
)

if strings "$BIN_PATH" | grep -qF "${HOME}"; then
  echo "ERROR: Host home path leaked into compiled binary ${BIN_PATH}" >&2
  exit 1
fi

SSH_OPTS=(
  -i "$SSH_KEY"
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=15
)

TMP_ENV="$(mktemp)"
chmod 600 "$TMP_ENV"
trap 'rm -f "$TMP_ENV"' EXIT

cat > "$TMP_ENV" <<EOF
ATLIFY_METRICS_TOKEN=${ATLIFY_METRICS_TOKEN}
ATLIFY_INGEST_URL=${INGEST_URL}
RELAY_REGION=${RELAY_REGION}
RELAY_HOSTNAME=${RELAY_HOSTNAME}
EOF

echo "==> Deploying Rust sandboxed metrics pusher to ${RELAY_REGION} (${SSH_HOST})"
scp "${SSH_OPTS[@]}" \
  "$BIN_PATH" \
  "$TMP_ENV" \
  "ubuntu@${SSH_HOST}:/tmp/"

TMP_ENV_BASENAME="$(basename "$TMP_ENV")"

ssh "${SSH_OPTS[@]}" "ubuntu@${SSH_HOST}" bash -s "$TMP_ENV_BASENAME" <<'REMOTE'
set -euo pipefail
ENV_TMP="/tmp/$1"

sudo mkdir -p /etc/iroh-relay /usr/local/sbin /var/lib/iroh-bandwidth-guard
sudo systemctl stop atlify-metrics-agent.service 2>/dev/null || true
sudo install -m 0755 /tmp/atlify-metrics-agent /usr/local/sbin/atlify-metrics-agent
sudo install -o root -g root -m 0600 "$ENV_TMP" /etc/iroh-relay/metrics.env
rm -f /tmp/atlify-metrics-agent "$ENV_TMP"

# Ensure non-root pusher can read monthly egress state & history
sudo chmod 0755 /var/lib/iroh-bandwidth-guard
sudo chmod 0644 /var/lib/iroh-bandwidth-guard/* 2>/dev/null || true

sudo tee /etc/systemd/system/atlify-metrics-agent.service >/dev/null <<'UNIT'
[Unit]
Description=Atlify Iroh Relay Outbound Telemetry Pusher
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
Group=ubuntu
EnvironmentFile=/etc/iroh-relay/metrics.env
ExecStart=/usr/local/sbin/atlify-metrics-agent
Restart=always
RestartSec=5
MemoryMax=16M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
ReadOnlyPaths=/var/lib/iroh-bandwidth-guard

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now atlify-metrics-agent.service
sleep 2
sudo systemctl --no-pager -l status atlify-metrics-agent.service | head -n 15
REMOTE

echo "==> Rust pusher deployed on ${RELAY_REGION}"
