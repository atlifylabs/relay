#!/usr/bin/env bash
# Configure free AWS billing + Lightsail health/bandwidth email alerts:
#   1) AWS Budget: alerts at 80% ($12) and 100% ($15) actual or forecasted monthly spend
#   2) Lightsail Alarms per region: StatusCheckFailed, CPU > 80%, NetworkOut > 5 GB/hour
#
# Usage:
#   ./scripts/setup-aws-alerts.sh <alert-email> [monthly-budget-usd]

set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <alert-email> [monthly-budget-usd=15]" >&2
  exit 2
fi

ALERT_EMAIL="$1"
BUDGET_USD="${2:-15}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
REGIONS=("us-west-2" "eu-central-1")

echo "==> Setting up Lightsail contact method & alarms in ${REGIONS[*]}"
for region in "${REGIONS[@]}"; do
  instance="atlify-iroh-${region}"
  aws lightsail create-contact-method \
    --region "$region" \
    --protocol Email \
    --contact-endpoint "$ALERT_EMAIL" >/dev/null 2>&1 || true

  aws lightsail put-alarm \
    --region "$region" \
    --alarm-name "${instance}-status-failed" \
    --metric-name StatusCheckFailed \
    --monitored-resource-name "$instance" \
    --comparison-operator GreaterThanOrEqualToThreshold \
    --threshold 1 \
    --evaluation-periods 2 \
    --contact-protocols Email \
    --notification-triggers ALARM OK \
    --notification-enabled >/dev/null

  aws lightsail put-alarm \
    --region "$region" \
    --alarm-name "${instance}-high-egress" \
    --metric-name NetworkOut \
    --monitored-resource-name "$instance" \
    --comparison-operator GreaterThanThreshold \
    --threshold 5000000000 \
    --evaluation-periods 1 \
    --datapoints-to-alarm 1 \
    --contact-protocols Email \
    --notification-triggers ALARM \
    --notification-enabled >/dev/null

  aws lightsail put-alarm \
    --region "$region" \
    --alarm-name "${instance}-high-cpu" \
    --metric-name CPUUtilization \
    --monitored-resource-name "$instance" \
    --comparison-operator GreaterThanThreshold \
    --threshold 80 \
    --evaluation-periods 3 \
    --contact-protocols Email \
    --notification-triggers ALARM OK \
    --notification-enabled >/dev/null

  echo "--> Configured Lightsail alarms for ${instance} (${region})"
done

echo "==> Creating AWS monthly cost budget (\$${BUDGET_USD}/mo) for account ${ACCOUNT_ID}"
aws budgets create-budget \
  --account-id "$ACCOUNT_ID" \
  --budget "{
    \"BudgetName\": \"atlify-iroh-monthly\",
    \"BudgetLimit\": {\"Amount\": \"${BUDGET_USD}\", \"Unit\": \"USD\"},
    \"TimeUnit\": \"MONTHLY\",
    \"BudgetType\": \"COST\"
  }" \
  --notifications-with-subscribers "[
    {
      \"Notification\": {
        \"NotificationType\": \"ACTUAL\",
        \"ComparisonOperator\": \"GREATER_THAN\",
        \"Threshold\": 80,
        \"ThresholdType\": \"PERCENTAGE\"
      },
      \"Subscribers\": [{\"SubscriptionType\": \"EMAIL\", \"Address\": \"${ALERT_EMAIL}\"}]
    },
    {
      \"Notification\": {
        \"NotificationType\": \"FORECASTED\",
        \"ComparisonOperator\": \"GREATER_THAN\",
        \"Threshold\": 100,
        \"ThresholdType\": \"PERCENTAGE\"
      },
      \"Subscribers\": [{\"SubscriptionType\": \"EMAIL\", \"Address\": \"${ALERT_EMAIL}\"}]
    }
  ]" >/dev/null 2>&1 || echo "--> Budget 'atlify-iroh-monthly' already exists (or check IAM permissions)."

echo "==> Done! Check ${ALERT_EMAIL} to click the Lightsail email verification link in each region."
