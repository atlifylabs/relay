#!/usr/bin/env bash
# Two-layer egress guard for AWS Lightsail (1 TB/mo included; $0.09/GB overage):
#   1) Peak rate cap (default 50 Mbit/s) via tc so real users get fast media transfers
#      while abusive bursts cannot saturate the link.
#   2) Monthly TX byte accounting via /sys/class/net/<iface>/statistics/tx_bytes.
#      At 900 GB/month (90% of Lightsail's 1 TB quota), automatically stops iroh-relay
#      until the 1st of the next UTC month so AWS never bills overages.

set -euo pipefail

STATE_DIR="/var/lib/iroh-bandwidth-guard"
PEAK_RATE="${PEAK_RATE:-50mbit}"
# 900 GB in decimal bytes (Lightsail 1 TB = 1,000 GB)
MONTHLY_LIMIT_BYTES="${MONTHLY_LIMIT_BYTES:-900000000000}"

mkdir -p "$STATE_DIR"

IFACE="$(ip route show default | awk '/default/ {print $5; exit}')"
if [[ -z "$IFACE" ]]; then
  echo "bandwidth-guard: could not detect default network interface" >&2
  exit 1
fi

apply_tc_cap() {
  tc qdisc replace dev "$IFACE" root tbf rate "$PEAK_RATE" burst 256kbit latency 50ms
}

check_monthly_quota() {
  local current_month tx_now state_file saved_month saved_total saved_last_tx delta new_total
  current_month="$(date -u +%Y-%m)"
  tx_now="$(cat "/sys/class/net/${IFACE}/statistics/tx_bytes")"
  state_file="${STATE_DIR}/tx_state"

  if [[ -f "$state_file" ]]; then
    # shellcheck disable=SC1090
    source "$state_file"
  fi

  saved_month="${MONTH:-}"
  saved_total="${TOTAL_BYTES:-0}"
  saved_last_tx="${LAST_TX_BYTES:-0}"

  if [[ "$saved_month" != "$current_month" ]]; then
    # New UTC billing month: reset counter and ensure relay is running again.
    new_total=0
    if docker ps -a --format '{{.Names}}' | grep -qx 'iroh-relay'; then
      docker start iroh-relay >/dev/null 2>&1 || true
    fi
  else
    if (( tx_now >= saved_last_tx )); then
      delta=$(( tx_now - saved_last_tx ))
    else
      # Counter reset after reboot
      delta="$tx_now"
    fi
    new_total=$(( saved_total + delta ))
  fi

  cat > "$state_file" <<EOF
MONTH=${current_month}
TOTAL_BYTES=${new_total}
LAST_TX_BYTES=${tx_now}
EOF

  local gb_used
  gb_used="$(awk "BEGIN { printf \"%.2f\", ${new_total} / 1000000000 }")"
  echo "bandwidth-guard: month=${current_month} iface=${IFACE} tx=${gb_used}GB limit=$((MONTHLY_LIMIT_BYTES / 1000000000))GB"

  if (( new_total >= MONTHLY_LIMIT_BYTES )); then
    echo "bandwidth-guard: MONTHLY LIMIT REACHED (${gb_used} GB) — stopping iroh-relay to prevent AWS overage!" >&2
    if docker ps --format '{{.Names}}' | grep -qx 'iroh-relay'; then
      docker stop iroh-relay >/dev/null 2>&1 || true
    fi
  fi
}

case "${1:-check}" in
  apply-tc)
    apply_tc_cap
    ;;
  check)
    apply_tc_cap
    check_monthly_quota
    ;;
  status)
    if [[ -f "${STATE_DIR}/tx_state" ]]; then
      cat "${STATE_DIR}/tx_state"
    else
      echo "No state recorded yet."
    fi
    tc qdisc show dev "$IFACE"
    ;;
  *)
    echo "Usage: $0 [apply-tc|check|status]" >&2
    exit 2
    ;;
esac
