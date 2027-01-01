#!/bin/bash
# Espera 2.0 — AWS provisioning, run in AWS CloudShell (it already has the AWS CLI
# and your console credentials). Idempotent: safe to run again.
#
#   curl -fsSL -H "Authorization: Bearer $T" https://<api>/agentd/provision.sh | \
#     ESPERA_AGENTD_TOKEN=$T ESPERA_API_ORIGIN=https://<api> ESPERA_ALERT_EMAIL=you@example.com bash
#
# Creates (Sydney ap-southeast-2 by default): Standard-tier SSM parameters, an
# IAM role with Session Manager only, a security group with NO inbound rules,
# one t3.small Ubuntu 24.04 instance (20 GiB gp3, encrypted, IMDSv2, CPU credits
# "standard" so bursting never adds charges), and up to two action-enabled
# budgets (within the 2 free/month tier) that email you and STOP the instance:
# a monthly one and a cumulative one sized to your remaining credits.
# It NEVER upgrades your account plan, enables Advanced Features, or changes
# payment settings.
set -euo pipefail
REGION="${ESPERA_REGION:-ap-southeast-2}"
API="${ESPERA_API_ORIGIN:?set ESPERA_API_ORIGIN (https://api.example.invalid)}"
TOKEN="${ESPERA_AGENTD_TOKEN:?set ESPERA_AGENTD_TOKEN}"
EMAIL="${ESPERA_ALERT_EMAIL:?set ESPERA_ALERT_EMAIL for budget alerts}"
INSTANCE_TYPE="${ESPERA_INSTANCE_TYPE:-t3.small}"
DISK_GB="${ESPERA_DISK_GB:-20}"
MONTHLY_LIMIT="${ESPERA_MONTHLY_BUDGET_USD:-30}"
NAME=espera2-agent
export AWS_DEFAULT_REGION="$REGION" AWS_PAGER=""
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
warn() { printf '\033[33m!! %s\033[0m\n' "$*"; }

[ "${#TOKEN}" -ge 32 ] || { echo "ESPERA_AGENTD_TOKEN looks wrong"; exit 1; }
case "$API" in https://*) ;; *) echo "ESPERA_API_ORIGIN must be https://"; exit 1 ;; esac
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
say "Account $ACCOUNT, region $REGION"

# ----------------------------------------------------------- credits & plan
say "Account plan and credits"
PLAN_JSON="$(aws freetier get-account-plan-state --region us-east-1 --output json 2>/dev/null || true)"
CREDITS=""; EXPIRES=""
if [ -n "$PLAN_JSON" ]; then
  echo "$PLAN_JSON"
  CREDITS="$(echo "$PLAN_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("accountPlanRemainingCredits") or {}).get("amount",""))' 2>/dev/null || true)"
  EXPIRES="$(echo "$PLAN_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("accountPlanExpirationDate",""))' 2>/dev/null || true)"
else
  warn "Could not read the account plan (freetier API). Check credits in Billing > Credits."
fi
CREDIT_GUARD_USD="${ESPERA_CREDIT_GUARD_USD:-}"
if [ -n "$CREDITS" ]; then
  AUTO_CREDIT_GUARD="$(python3 - "$CREDITS" <<'PY'
import math, sys
credits = float(sys.argv[1])
if not math.isfinite(credits):
    sys.exit('Invalid remaining credit amount from the Free Tier API')
print('low' if credits <= 5 else max(1, int(credits) - 5))
PY
)"
  if [ "$AUTO_CREDIT_GUARD" = low ]; then
    if [ "${ESPERA_ALLOW_PAID_USD:-}" != 1 ]; then
      warn "Refusing to launch EC2: only \$$CREDITS in AWS credits remain (\$5 or less). Set ESPERA_ALLOW_PAID_USD=1 to permit paid usage." >&2
      exit 1
    fi
  elif [ -z "$CREDIT_GUARD_USD" ]; then
    CREDIT_GUARD_USD="$AUTO_CREDIT_GUARD"
  fi
fi

# ----------------------------------------------------------- Free Plan pre-flight check
say "Pre-flight API & Free Plan compatibility check ($REGION)"
preflight_fail() {
  warn "Pre-flight check failed for $1 on this AWS account/region ($REGION)." >&2
  warn "If this feature is restricted on your AWS Free Plan, do NOT bypass or upgrade without review." >&2
  exit 1
}
aws ec2 describe-vpcs --region "$REGION" --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text >/dev/null || preflight_fail "EC2 (describe-vpcs)"
aws ssm get-parameter --region "$REGION" --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text >/dev/null || preflight_fail "SSM (get-parameter)"
aws iam list-roles --max-items 1 >/dev/null || preflight_fail "IAM (list-roles)"
EXISTING_BUDGETS="$(aws budgets describe-budgets --account-id "$ACCOUNT" --max-results 20 --query 'Budgets[].BudgetName' --output text 2>&1)" || {
  echo "$EXISTING_BUDGETS" >&2
  preflight_fail "AWS Budgets (describe-budgets)"
}
echo "ok (EC2, SSM, IAM, Budgets APIs reachable; existing budgets: ${EXISTING_BUDGETS:-none})"

# ----------------------------------------------------------- SSM parameters (Standard tier only — free, never Advanced)
say "SSM parameters (/espera2/*, Standard tier)"
aws ssm put-parameter --name /espera2/agentd-token --type SecureString --tier Standard --value "$TOKEN" --overwrite >/dev/null
aws ssm put-parameter --name /espera2/api-origin --type String --tier Standard --value "$API" --overwrite >/dev/null
if ! aws ssm get-parameter --name /espera2/paseo-password >/dev/null 2>&1; then
  aws ssm put-parameter --name /espera2/paseo-password --type SecureString --tier Standard --value "$(openssl rand -hex 24)" >/dev/null
fi
echo "ok"

# ----------------------------------------------------------- IAM (Session Manager + read /espera2/*)
say "IAM role"
ROLE=espera2-agent-role
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
fi
aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam put-role-policy --role-name "$ROLE" --policy-name espera2-read-params --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"ssm:GetParameter\",\"ssm:GetParameters\"],\"Resource\":\"arn:aws:ssm:$REGION:$ACCOUNT:parameter/espera2/*\"}]}"
if ! aws iam get-instance-profile --instance-profile-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-instance-profile --instance-profile-name "$ROLE" >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name "$ROLE" --role-name "$ROLE"
  sleep 10
fi
echo "ok"

# ----------------------------------------------------------- network: no inbound at all
say "Security group (no inbound)"
VPC="$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)"
[ "$VPC" != "None" ] || { echo "No default VPC in $REGION. Create one: aws ec2 create-default-vpc"; exit 1; }
SG="$(aws ec2 describe-security-groups --filters Name=group-name,Values=espera2-agent-sg Name=vpc-id,Values="$VPC" --query 'SecurityGroups[0].GroupId' --output text)"
if [ "$SG" = "None" ]; then
  SG="$(aws ec2 create-security-group --group-name espera2-agent-sg --description 'Espera agent: outbound only' --vpc-id "$VPC" --query GroupId --output text)"
fi
INBOUND="$(aws ec2 describe-security-groups --group-ids "$SG" --query 'length(SecurityGroups[0].IpPermissions)' --output text)"
[ "$INBOUND" = 0 ] || { warn "Security group $SG must have zero inbound rules (found $INBOUND)." >&2; exit 1; }
echo "$SG (inbound rules: $INBOUND)"

LAUNCHED_NEW=0
MONTHLY_GUARD_READY=0
launch_dir=""
cleanup() {
  local status=$?
  trap - EXIT
  if [ "$LAUNCHED_NEW" = 1 ] && [ "$MONTHLY_GUARD_READY" = 0 ]; then
    warn "Monthly stop guard is unverified. Stopping newly launched $INSTANCE in $REGION." >&2
    if aws ec2 stop-instances --instance-ids "$INSTANCE" >/dev/null; then
      if aws ec2 wait instance-stopped --instance-ids "$INSTANCE"; then
        say "Stopped $INSTANCE"
      else
        warn "Stop requested, but could not confirm $INSTANCE is stopped. Check EC2 in $REGION." >&2
      fi
    else
      warn "Stop failed for $INSTANCE. Stop it immediately in EC2 in $REGION." >&2
    fi
    status=1
  fi
  if [ -n "$launch_dir" ]; then rm -rf -- "$launch_dir"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# ----------------------------------------------------------- instance
say "EC2 instance"
INSTANCE="$(aws ec2 describe-instances --filters Name=tag:Name,Values=$NAME Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[0].Instances[0].InstanceId' --output text)"
if [ "$INSTANCE" = "None" ]; then
  AMI="$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)"
  launch_dir="$(mktemp -d)"
  for asset in SHA256SUMS user-data.sh; do
    curl -fsSL -H "Authorization: Bearer $TOKEN" "$API/agentd/$asset" -o "$launch_dir/$asset"
  done
  (cd "$launch_dir" && grep -E '^[[:xdigit:]]{64} [ *]user-data\.sh$' SHA256SUMS | sha256sum --strict -c -)
  USERDATA="$launch_dir/user-data.rendered.sh"
  sed -e "s#__REGION__#$REGION#" -e "s#__API_ORIGIN__#$API#" "$launch_dir/user-data.sh" > "$USERDATA"
  CLIENT_TOKEN="$(openssl rand -hex 16)"
  for attempt in 1 2 3 4 5 6; do
    if INSTANCE="$(aws ec2 run-instances \
      --image-id "$AMI" --instance-type "$INSTANCE_TYPE" --client-token "$CLIENT_TOKEN" \
      --iam-instance-profile Name="$ROLE" --security-group-ids "$SG" \
      --credit-specification CpuCredits=standard \
      --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled \
      --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":$DISK_GB,\"VolumeType\":\"gp3\",\"Encrypted\":true,\"DeleteOnTermination\":true}}]" \
      --user-data "file://$USERDATA" \
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME},{Key=project,Value=espera2}]" "ResourceType=volume,Tags=[{Key=project,Value=espera2}]" \
      --query 'Instances[0].InstanceId' --output text 2>"$launch_dir/run.err")"; then
      LAUNCHED_NEW=1
      break
    fi
    cat "$launch_dir/run.err" >&2
    if [ "$attempt" -lt 6 ] && grep -q "Invalid IAM Instance Profile" "$launch_dir/run.err"; then
      sleep 10
      continue
    fi
    break
  done
fi
if [[ ! "$INSTANCE" =~ ^i-[0-9a-f]+$ ]]; then
  LAUNCHED_NEW=0 # No valid instance ID to pass to stop-instances.
  warn "EC2 did not return a valid instance ID. Check EC2 in $REGION." >&2
  exit 1
fi
if [ "$LAUNCHED_NEW" = 1 ]; then
  echo "launched $INSTANCE ($INSTANCE_TYPE, $AMI)"
else
  echo "already exists: $INSTANCE (not changed)"
fi

# ----------------------------------------------------------- budgets: email + stop the instance
say "Budgets"
BROLE=espera2-budget-action-role
if ! aws iam get-role --role-name "$BROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$BROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"budgets.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
fi
aws iam attach-role-policy --role-name "$BROLE" --policy-arn arn:aws:iam::aws:policy/AWSBudgetsActions_RolePolicyForResourceAdministrationWithSSM 2>/dev/null || \
  aws iam put-role-policy --role-name "$BROLE" --policy-name espera2-stop-instance --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"ec2:StopInstances\",\"ec2:DescribeInstanceStatus\",\"ssm:StartAutomationExecution\"],\"Resource\":\"*\"}]}"
BROLE_ARN="arn:aws:iam::$ACCOUNT:role/$BROLE"
sleep 5

make_budget() { # name limit timeunit [start end]
  local name="$1" limit="$2" unit="$3" period=""
  [ -n "${4:-}" ] && period=",\"TimePeriod\":{\"Start\":$4,\"End\":$5}"
  if aws budgets describe-budget --account-id "$ACCOUNT" --budget-name "$name" >/dev/null 2>&1; then
    echo "$name exists (limit unchanged; edit in Billing > Budgets)"; return 0
  fi
  # IncludeCredit=false: track real usage, otherwise credits hide it and nothing ever fires.
  aws budgets create-budget --account-id "$ACCOUNT" \
    --budget "{\"BudgetName\":\"$name\",\"BudgetLimit\":{\"Amount\":\"$limit\",\"Unit\":\"USD\"},\"TimeUnit\":\"$unit\",\"BudgetType\":\"COST\",\"CostTypes\":{\"IncludeCredit\":false,\"IncludeRefund\":false}$period}" \
    --notifications-with-subscribers "[
      {\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":50,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}]},
      {\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":80,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}]},
      {\"Notification\":{\"NotificationType\":\"FORECASTED\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":100,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}]}
    ]" || return 1
  echo "$name: \$$limit ($unit)"
}

stop_action_state() {
  aws budgets describe-budget-actions-for-budget --account-id "$ACCOUNT" --budget-name "$1" --output json | \
    python3 -c '
import json, sys
region, instance = sys.argv[1:]
stale = None
inactive = False
for action in json.load(sys.stdin)["Actions"]:
    if action["ActionType"] != "RUN_SSM_DOCUMENTS" or action["ApprovalModel"] != "AUTOMATIC":
        continue
    ssm = action["Definition"]["SsmActionDefinition"]
    if ssm["ActionSubType"] != "STOP_EC2_INSTANCES" or ssm["Region"] != region:
        continue
    targets = ssm["InstanceIds"]
    if instance in targets:
        if action["Status"] == "STANDBY":
            print("ready")
            sys.exit(0)
        inactive = True
    elif len(targets) == 1 and stale is None:
        stale = action["ActionId"]
print("inactive" if inactive else f"update:{stale}" if stale else "missing")
' "$REGION" "$INSTANCE"
}

ensure_stop_action() {
  local name="$1" state attempt
  local definition="{\"SsmActionDefinition\":{\"ActionSubType\":\"STOP_EC2_INSTANCES\",\"Region\":\"$REGION\",\"InstanceIds\":[\"$INSTANCE\"]}}"
  state="$(stop_action_state "$name")" || return 1
  case "$state" in
    ready) ;;
    update:*)
      aws budgets update-budget-action --account-id "$ACCOUNT" --budget-name "$name" \
        --action-id "${state#update:}" --definition "$definition" --execution-role-arn "$BROLE_ARN" >/dev/null || return 1 ;;
    missing)
      aws budgets create-budget-action --account-id "$ACCOUNT" --budget-name "$name" \
        --notification-type ACTUAL --action-type RUN_SSM_DOCUMENTS \
        --action-threshold ActionThresholdValue=100,ActionThresholdType=PERCENTAGE \
        --definition "$definition" --execution-role-arn "$BROLE_ARN" --approval-model AUTOMATIC \
        --subscribers SubscriptionType=EMAIL,Address="$EMAIL" >/dev/null || return 1 ;;
    inactive) warn "The stop action on $name for $INSTANCE is not in STANDBY." >&2; return 1 ;;
  esac
  for attempt in 1 2 3 4 5; do
    if [ "$state" = ready ]; then
      echo "  verified automatic stop action for $INSTANCE on $name"
      return 0
    fi
    state="$(stop_action_state "$name")" || return 1
    if [ "$state" != ready ] && [ "$attempt" -lt 5 ]; then sleep 2; fi
  done
  [ "$state" = ready ] || return 1
  echo "  verified automatic stop action for $INSTANCE on $name"
}

if ! make_budget espera2-monthly "$MONTHLY_LIMIT" MONTHLY || ! ensure_stop_action espera2-monthly; then
  warn "Could not configure or verify the espera2-monthly budget stop action." >&2
  exit 1
fi
MONTHLY_GUARD_READY=1
if [ -n "$CREDIT_GUARD_USD" ]; then
  START="$(date -u +%s -d "$(date -u +%Y-%m-01)")"
  END="$(date -u +%s -d "${EXPIRES:-+12 months}" 2>/dev/null || date -u +%s -d '+12 months')"
  if ! make_budget espera2-credit-guard "$CREDIT_GUARD_USD" CUSTOM "$START" "$END" || ! ensure_stop_action espera2-credit-guard; then
    warn "Could not configure or verify the cumulative credit budget. The monthly guard is active."
  fi
elif [ -z "$CREDITS" ]; then
  warn "Remaining credits unknown: set ESPERA_CREDIT_GUARD_USD and re-run to add the cumulative guard."
fi

# ----------------------------------------------------------- summary
say "Estimated monthly cost (on-demand, $REGION)"
python3 - "$REGION" "$INSTANCE_TYPE" "$DISK_GB" "${CREDITS:-}" <<'PY'
import sys
region, itype, disk, credits = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
pricing = {
    "ap-southeast-2": {
        "ec2": {"t3.small": 0.0264, "t3.micro": 0.0132, "t3.medium": 0.0528, "t4g.small": 0.0212},
        "ebs_gp3": 0.096,
    },
    "ap-northeast-2": {
        "ec2": {"t3.small": 0.026, "t3.micro": 0.013, "t3.medium": 0.052, "t4g.small": 0.0208},
        "ebs_gp3": 0.0912,
    },
}
reg = pricing.get(region, pricing["ap-southeast-2"])
hourly = reg["ec2"].get(itype)
ec2 = hourly * 730 if hourly else None
ebs = disk * reg["ebs_gp3"]
ipv4 = 0.005 * 730
total = (ec2 or 0) + ebs + ipv4
total_no_ipv4 = (ec2 or 0) + ebs
print(f"  EC2 {itype}: {'$%.2f' % ec2 if ec2 else 'see pricing page'}  EBS gp3 {disk}GiB: ${ebs:.2f}  public IPv4: ${ipv4:.2f}")
print(f"  total ≈ ${total:.2f}/month (or ~${total_no_ipv4:.2f}/month if 750h/mo Free Tier IPv4 applies; data transfer out >100 GB/month is extra)")
if credits:
    c = float(credits)
    print(f"  remaining credits ${c:.2f} → about {c/total:.1f} months (up to {c/total_no_ipv4:.1f} months if IPv4 free tier applies; Free Plan also caps at 6 months)")
PY
echo
echo "Instance: $INSTANCE   (first boot installs everything: ~5-8 minutes)"
echo "Follow the install:  aws ssm start-session --target $INSTANCE --region $REGION"
echo "                     then: sudo tail -f /var/log/espera-bootstrap.log"
echo "Sign in (official CLI logins, in the same session):"
echo "                     sudo espera-login claude && sudo espera-login codex && sudo espera-login agy && sudo espera-login github"
