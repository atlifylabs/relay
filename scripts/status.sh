#!/usr/bin/env bash
# Live fleet dashboard for all atlify-iroh Lightsail relays:
#   - Monthly host TX vs. 900 GB soft cutoff / 1,024 GB Lightsail quota + EOM projection
#   - AWS Lightsail billed NetworkOut & NetworkIn (month-to-date + last 24h)
#   - Live iroh-relay Prometheus counters (active clients, bytes relayed, rate-limits, QAD)
#   - TLS cert expiry, container resources, open-file limit, sysctl, and daily history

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

aws_metric_sum() {
  local region="$1" instance="$2" metric="$3" start="$4" end="$5" period="$6"
  if ! command -v aws >/dev/null 2>&1; then
    echo "-1"
    return
  fi
  aws lightsail get-instance-metric-data \
    --region "$region" \
    --instance-name "$instance" \
    --metric-name "$metric" \
    --period "$period" \
    --start-time "$start" \
    --end-time "$end" \
    --unit Bytes \
    --statistics Sum \
    --query 'sum(metricData[].sum)' \
    --output text 2>/dev/null || echo "-1"
}

check_node() {
  local region="$1" host="$2" ip="$3" key="$4"
  local instance="atlify-iroh-${region}"
  local now_utc month_start day_ago
  now_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  month_start="$(date -u +%Y-%m-01T00:00:00Z)"
  day_ago="$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)"

  echo "========================================================================"
  echo "  ${region}  |  https://${host}  (${ip})"
  echo "========================================================================"

  # 1. TLS certificate expiry
  local end_date days_left
  end_date="$(echo | openssl s_client -servername "$host" -connect "${host}:443" 2>/dev/null | openssl x509 -noout -enddate | cut -d= -f2)"
  days_left="$(( ( $(date -d "$end_date" +%s) - $(date +%s) ) / 86400 ))"
  echo "TLS cert:    expires ${end_date} (${days_left} days left)"

  # 2. AWS Lightsail billed network metrics (MTD + 24h)
  local aws_mtd_out aws_mtd_in aws_24h_out
  aws_mtd_out="$(aws_metric_sum "$region" "$instance" NetworkOut "$month_start" "$now_utc" 21600)"
  aws_mtd_in="$(aws_metric_sum "$region" "$instance" NetworkIn "$month_start" "$now_utc" 21600)"
  aws_24h_out="$(aws_metric_sum "$region" "$instance" NetworkOut "$day_ago" "$now_utc" 3600)"

  # 3. Remote host, bandwidth-guard state, Prometheus metrics, and recent daily history
  local remote_data
  remote_data="$(ssh -i "${ROOT_DIR}/${key}" -o ConnectTimeout=10 "ubuntu@${ip}" '
    set -euo pipefail
    echo "CONTAINER=$(sudo docker ps --filter name=iroh-relay --format "{{.Status}}" || echo stopped)"
    echo "RESOURCES=$(sudo docker stats --no-stream --format "cpu={{.CPUPerc}} mem={{.MemUsage}}" iroh-relay 2>/dev/null || echo n/a)"
    echo "MAX_FDS=$(awk "/Max open files/ {print \$4}" /proc/$(pgrep -f "/iroh-relay" | head -n1)/limits 2>/dev/null || echo unknown)"
    echo "SYSCTL=$(sysctl -n net.core.rmem_max net.ipv4.tcp_congestion_control | paste -sd" " -)"
    if [[ -f /var/lib/iroh-bandwidth-guard/tx_state ]]; then
      cat /var/lib/iroh-bandwidth-guard/tx_state
    fi
    curl -fsS --max-time 3 http://127.0.0.1:9090/metrics 2>/dev/null | awk "/^relayserver_(accepts_total|disconnects_total|unique_client_keys_total|bytes_sent_total|bytes_recv_total|bytes_rx_ratelimited_total|conns_rx_ratelimited_total|qad_incoming_total|qad_incoming_error_total) / {print \$1\"=\"\$2}" || true
    echo "---HISTORY---"
    tail -n 7 /var/lib/iroh-bandwidth-guard/history.csv 2>/dev/null || true
  ')"

  python3 - "$aws_mtd_out" "$aws_mtd_in" "$aws_24h_out" "$remote_data" <<'PY'
import sys, datetime

aws_mtd_out, aws_mtd_in, aws_24h_out, raw = sys.argv[1:5]
kv = {}
history = []
in_hist = False
for line in raw.splitlines():
    if line == "---HISTORY---":
        in_hist = True
        continue
    if in_hist:
        if line.strip():
            history.append(line.strip())
    elif "=" in line:
        k, v = line.split("=", 1)
        kv[k.strip()] = v.strip()

def fmt_bytes(b):
    try:
        b = float(b)
    except Exception:
        return "n/a"
    if b < 0:
        return "n/a"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(b) < 1000.0 or unit == "TB":
            return f"{b:.2f} {unit}"
        b /= 1000.0

tx_bytes = float(kv.get("TOTAL_BYTES", 0))
limit_soft = 900e9
limit_aws = 1024e9
pct_soft = (tx_bytes / limit_soft) * 100.0
pct_aws = (tx_bytes / limit_aws) * 100.0

now = datetime.datetime.now(datetime.timezone.utc)
days_elapsed = max((now - now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)).total_seconds() / 86400.0, 0.05)
proj_bytes = (tx_bytes / days_elapsed) * 30.0

accepts = int(float(kv.get("relayserver_accepts_total", 0)))
disconnects = int(float(kv.get("relayserver_disconnects_total", 0)))
active = max(accepts - disconnects, 0)

print(f"Container:   {kv.get('CONTAINER', 'unknown')}  |  {kv.get('RESOURCES', 'n/a')}  |  FDs={kv.get('MAX_FDS', '?')}  |  sysctl={kv.get('SYSCTL', '?')}")
print(f"Host MTD TX: {fmt_bytes(tx_bytes)} / 900.00 GB cutoff ({pct_soft:.2f}%)  |  {pct_aws:.2f}% of 1 TB Lightsail quota  |  est 30d: {fmt_bytes(proj_bytes)}")
print(f"AWS Metrics: MTD Out={fmt_bytes(aws_mtd_out)}  |  MTD In={fmt_bytes(aws_mtd_in)}  |  Last 24h Out={fmt_bytes(aws_24h_out)}")
print(f"Relay live:  active={active} (accepts={accepts}, unique_keys={kv.get('relayserver_unique_client_keys_total', '0')})  |  relayed sent={fmt_bytes(kv.get('relayserver_bytes_sent_total', 0))} recv={fmt_bytes(kv.get('relayserver_bytes_recv_total', 0))}")
print(f"Limits/QAD:  ratelimited_bytes={fmt_bytes(kv.get('relayserver_bytes_rx_ratelimited_total', 0))}  |  qad_in={kv.get('relayserver_qad_incoming_total', '0')} (err={kv.get('relayserver_qad_incoming_error_total', '0')})")
if history:
    print("Recent UTC daily snapshots:")
    for h in history:
        print(f"  {h}")
PY
}

check_node "us-west-2" "relay-us-west.atlify.com" "$US_WEST_IP" "$US_WEST_KEY"
check_node "eu-central-1" "relay-eu-central.atlify.com" "$EU_CENTRAL_IP" "$EU_CENTRAL_KEY"
