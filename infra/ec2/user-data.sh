#!/bin/bash
# EC2 user-data (no secrets): fetch the agentd token from SSM, then the
# bootstrap from the Espera Worker, and run it. Log: /var/log/espera-bootstrap.log
set -euo pipefail
exec > >(tee -a /var/log/espera-bootstrap.log) 2>&1
REGION="__REGION__"
API="__API_ORIGIN__"
for i in 1 2 3 4 5; do command -v aws >/dev/null && break; snap install aws-cli --classic && break; sleep 10; done
for i in $(seq 1 30); do
  TOKEN="$(aws ssm get-parameter --region "$REGION" --name /espera2/agentd-token --with-decryption --query Parameter.Value --output text 2>/dev/null)" && break
  sleep 10   # the instance profile can take a moment to become usable
done
[ -n "$TOKEN" ] && [ "$TOKEN" != None ] || { echo "Could not read agentd token from SSM" >&2; exit 1; }
assets="$(mktemp -d)"
trap 'rm -rf -- "$assets"' EXIT
fetch() { curl -fsSL --retry 10 --retry-delay 5 -H "Authorization: Bearer $TOKEN" "$API/agentd/$1" -o "$assets/$1"; }
fetch SHA256SUMS
fetch bootstrap.sh
(cd "$assets" && grep -E '^[[:xdigit:]]{64} [ *]bootstrap\.sh$' SHA256SUMS | sha256sum --strict -c -)
ESPERA_REGION="$REGION" ESPERA_API_ORIGIN="$API" bash "$assets/bootstrap.sh"
