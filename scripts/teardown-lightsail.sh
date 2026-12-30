#!/usr/bin/env bash
# Safely tear down an atlify-iroh Lightsail region (instance + static IP + keypair)
# so no orphaned static IP continues incurring charges.
#
# Usage:
#   ./scripts/teardown-lightsail.sh <region>   # e.g. us-east-1

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <aws-region>" >&2
  exit 2
fi

REGION="$1"
NAME="atlify-iroh-${REGION}"
IP_NAME="${NAME}-ip"
KEY_NAME="${NAME}-key"

echo "==> Tearing down ${NAME} in ${REGION}"

if aws lightsail get-static-ip --region "$REGION" --static-ip-name "$IP_NAME" >/dev/null 2>&1; then
  echo "--> Releasing static IP ${IP_NAME}"
  aws lightsail detach-static-ip --region "$REGION" --static-ip-name "$IP_NAME" >/dev/null 2>&1 || true
  aws lightsail release-static-ip --region "$REGION" --static-ip-name "$IP_NAME" >/dev/null
fi

if aws lightsail get-instance --region "$REGION" --instance-name "$NAME" >/dev/null 2>&1; then
  echo "--> Deleting instance ${NAME}"
  aws lightsail delete-instance --region "$REGION" --instance-name "$NAME" >/dev/null
fi

if aws lightsail get-key-pair --region "$REGION" --key-pair-name "$KEY_NAME" >/dev/null 2>&1; then
  echo "--> Deleting keypair ${KEY_NAME}"
  aws lightsail delete-key-pair --region "$REGION" --key-pair-name "$KEY_NAME" >/dev/null
fi

echo "==> Done. Remember to remove the corresponding DNS records and update relays.atlify.com TXT."
