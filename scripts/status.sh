#!/usr/bin/env bash
# Check live health, TLS cert expiry, Prometheus metrics, and monthly bandwidth quota
# across all nodes listed in state/nodes.env.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ROOT_DIR}/state/nodes.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing ${ENV_FILE}. Run scripts/provision-lightsail.sh first." >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$ENV_FILE"

check_node() {
  local label="$1" host="$2" ip="$3" key="$4"
  echo "============================================================"
  echo "==> ${label} (${host} @ ${ip})"
  echo "============================================================"

  # TLS certificate expiry check
  local end_date days_left
  end_date="$(echo | openssl s_client -servername "$host" -connect "${host}:443" 2>/dev/null | openssl x509 -noout -enddate | cut -d= -f2)"
  days_left="$(( ( $(date -d "$end_date" +%s) - $(date +%s) ) / 86400 ))"
  echo "TLS cert expires: ${end_date} (${days_left} days left)"

  # Remote host & container status
  ssh -i "${ROOT_DIR}/${key}" -o ConnectTimeout=10 "ubuntu@${ip}" '
    set -euo pipefail
    sudo docker ps --filter name=iroh-relay --format "Container: {{.Status}} ({{.Image}})"
    sudo docker stats --no-stream --format "Resources: cpu={{.CPUPerc}} mem={{.MemUsage}}" iroh-relay
    echo -n "Max FDs:   "
    awk "/Max open files/ {print \$4}" /proc/$(pgrep -f "/iroh-relay" | head -n1)/limits 2>/dev/null || echo "unknown"
    echo -n "Sysctl:    "
    sysctl -n net.core.rmem_max net.ipv4.tcp_congestion_control | paste -sd" " -
    echo "--- Bandwidth Guard ---"
    sudo /usr/local/sbin/iroh-bandwidth-guard status
    echo "--- Relay Metrics ---"
    curl -fsSL http://127.0.0.1:9090/metrics | grep -E "^relayserver_(accepts_total|disconnects_total|unique_client_keys_total|bytes_sent_total|bytes_recv_total|bytes_rx_ratelimited_total|qad_incoming_total|qad_incoming_error_total) "
  '
}

check_node "us-west-2" "relay-us-west.atlify.com" "$US_WEST_IP" "$US_WEST_KEY"
check_node "eu-central-1" "relay-eu-central.atlify.com" "$EU_CENTRAL_IP" "$EU_CENTRAL_KEY"
