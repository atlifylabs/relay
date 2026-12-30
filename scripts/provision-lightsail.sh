#!/usr/bin/env bash
# Provision two AWS Lightsail instances for atlify-iroh:
#   - us-west-2 (Oregon)
#   - eu-central-1 (Frankfurt)
# Creates per-region SSH keypairs in ./state/, creates $5/mo Linux instances (IPv4 + 1 TB),
# attaches static IPv4 addresses, and opens TCP 22, 80, 443 + UDP 7842.
#
# Idempotent: safe to re-run if an instance or static IP already exists.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
STATE_DIR="${ROOT_DIR}/state"
mkdir -p "$STATE_DIR"

# Usage:
#   ./scripts/provision-lightsail.sh                    # defaults: us-west-2 eu-central-1
#   ./scripts/provision-lightsail.sh us-east-1          # add a new region later

if [[ $# -gt 0 ]]; then
  REGIONS=("$@")
else
  REGIONS=("us-west-2" "eu-central-1")
fi
BUNDLE_ID="${LIGHTSAIL_BUNDLE_ID:-nano_3_0}"
BLUEPRINT_ID="${LIGHTSAIL_BLUEPRINT_ID:-ubuntu_24_04}"

# Verify AWS auth first
echo "==> Checking AWS credentials..."
aws sts get-caller-identity --output table

provision_region() {
  local region="$1"
  local name="atlify-iroh-${region}"
  local ip_name="${name}-ip"
  local key_name="${name}-key"
  local key_file="${STATE_DIR}/${name}.pem"
  local az="${region}a"

  echo ""
  echo "============================================================"
  echo "==> Provisioning ${name} in ${region} (bundle=${BUNDLE_ID}, blueprint=${BLUEPRINT_ID})"
  echo "============================================================"

  # 1. Keypair
  if ! aws lightsail get-key-pair --region "$region" --key-pair-name "$key_name" >/dev/null 2>&1; then
    echo "--> Creating Lightsail keypair ${key_name}"
    aws lightsail create-key-pair \
      --region "$region" \
      --key-pair-name "$key_name" \
      --query 'privateKeyBase64' \
      --output text > "$key_file"
    chmod 600 "$key_file"
  else
    echo "--> Keypair ${key_name} already exists (local file: ${key_file})"
  fi

  # 2. Instance
  if ! aws lightsail get-instance --region "$region" --instance-name "$name" >/dev/null 2>&1; then
    echo "--> Creating instance ${name} in ${az}"
    aws lightsail create-instances \
      --region "$region" \
      --instance-names "$name" \
      --availability-zone "$az" \
      --blueprint-id "$BLUEPRINT_ID" \
      --bundle-id "$BUNDLE_ID" \
      --key-pair-name "$key_name" \
      --ip-address-type dualstack \
      --tags key=Project,value=atlify-iroh >/dev/null
  else
    echo "--> Instance ${name} already exists"
  fi

  # Wait until running
  echo "--> Waiting for ${name} to reach 'running' state..."
  for _ in $(seq 1 60); do
    local state
    state="$(aws lightsail get-instance-state --region "$region" --instance-name "$name" --query 'state.name' --output text)"
    if [[ "$state" == "running" ]]; then
      echo "--> ${name} is running."
      break
    fi
    sleep 5
  done

  # 3. Static IP
  if ! aws lightsail get-static-ip --region "$region" --static-ip-name "$ip_name" >/dev/null 2>&1; then
    echo "--> Allocating static IP ${ip_name}"
    aws lightsail allocate-static-ip --region "$region" --static-ip-name "$ip_name" >/dev/null
  fi

  local attached_to
  attached_to="$(aws lightsail get-static-ip --region "$region" --static-ip-name "$ip_name" --query 'staticIp.attachedTo' --output text 2>/dev/null || true)"
  if [[ "$attached_to" != "$name" ]]; then
    echo "--> Attaching static IP ${ip_name} to ${name}"
    aws lightsail attach-static-ip --region "$region" --static-ip-name "$ip_name" --instance-name "$name" >/dev/null
  fi

  # 4. Firewall ports: 22/tcp, 80/tcp, 443/tcp, 7842/udp, 9101/tcp (metrics agent)
  echo "--> Configuring Lightsail firewall ports (22/tcp, 80/tcp, 443/tcp, 7842/udp, 9101/tcp)"
  aws lightsail put-instance-public-ports \
    --region "$region" \
    --instance-name "$name" \
    --port-infos \
      fromPort=22,toPort=22,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0 \
      fromPort=80,toPort=80,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0 \
      fromPort=443,toPort=443,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0 \
      fromPort=7842,toPort=7842,protocol=udp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0 \
      fromPort=9101,toPort=9101,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0 >/dev/null

  local static_ip ipv6_addrs
  static_ip="$(aws lightsail get-static-ip --region "$region" --static-ip-name "$ip_name" --query 'staticIp.ipAddress' --output text)"
  ipv6_addrs="$(aws lightsail get-instance --region "$region" --instance-name "$name" --query 'instance.ipv6Addresses[0]' --output text 2>/dev/null || true)"

  echo "--> READY: ${name}"
  echo "    IPv4: ${static_ip}"
  echo "    IPv6: ${ipv6_addrs}"
  echo "    Key:  ${key_file}"
}

for r in "${REGIONS[@]}"; do
  provision_region "$r"
done

echo ""
echo "==> Done! Point your DNS A (and AAAA) records to the IPs above (DNS-only, no orange-cloud proxy)."
