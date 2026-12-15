#!/bin/bash
# Packs what the EC2 agent server downloads (behind the agentd token) into the
# Worker's static assets: the agentd bundle and the install scripts.
set -euo pipefail
cd "$(dirname "$0")/.."
(cd packages/agentd && node build.mjs)
A=packages/server/agentd-assets
mkdir -p "$A"
cp packages/agentd/dist/agentd.mjs "$A/agentd.mjs"
cp infra/ec2/bootstrap.sh infra/ec2/user-data.sh infra/ec2/files/chat-exec infra/ec2/files/work-status infra/aws/provision.sh "$A/"
( cd "$A" && sha256sum agentd.mjs bootstrap.sh user-data.sh chat-exec work-status provision.sh > SHA256SUMS )
ls -la "$A"
