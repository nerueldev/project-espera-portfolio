#!/bin/bash
# Espera 2.0 agent server bootstrap (Ubuntu 24.04, run as root).
# Idempotent: first boot runs it from user-data; `sudo espera-update` re-runs it.
#
# Layout
#   espera         Paseo daemon (work mode). Owns /home/espera/work.
#   espera-agentd  outbound control-plane link and local Paseo client.
#   espera-chat    chat-mode CLI calls only (no tools), via sudo + chat-exec.
#   Only root may reach the instance metadata service (AWS role credentials).
#
# Secrets come from SSM Parameter Store (/espera2/*) and are written to
# root-owned files under /etc/espera; nothing secret is kept in user-data.
set -euo pipefail
umask 022
REGION="${ESPERA_REGION:?ESPERA_REGION is required}"
API="${ESPERA_API_ORIGIN:?ESPERA_API_ORIGIN is required}"
NODE_MAJOR=22
log() { echo "[espera-bootstrap] $(date -Is) $*"; }

param() { aws ssm get-parameter --region "$REGION" --name "$1" ${2:+--with-decryption} --query Parameter.Value --output text; }

# Verify both assets before changing the installed agent or restarting services.
command -v aws >/dev/null || snap install aws-cli --classic
TOKEN="$(param /espera2/agentd-token secure)"
assets="$(mktemp -d)"
trap 'rm -rf -- "$assets"' EXIT
fetch() { curl -fsSL --retry 5 --retry-delay 3 -H "Authorization: Bearer $TOKEN" "$API/agentd/$1" -o "$assets/$1"; }
fetch SHA256SUMS
for asset in agentd.mjs chat-exec work-status; do
  fetch "$asset"
done
(
  cd "$assets"
  grep -E '^[[:xdigit:]]{64} [ *]agentd\.mjs$' SHA256SUMS | sha256sum --strict -c -
  grep -E '^[[:xdigit:]]{64} [ *]chat-exec$' SHA256SUMS | sha256sum --strict -c -
  grep -E '^[[:xdigit:]]{64} [ *]work-status$' SHA256SUMS | sha256sum --strict -c -
)

# ------------------------------------------------------------------ base
log "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q git gh curl ca-certificates jq unzip xz-utils iptables sudo >/dev/null

# Swap: t3.small has 2 GiB RAM; CLIs and Paseo spike during work.
if ! swapon --show | grep -q /swapfile; then
  log "swap 3G"
  fallocate -l 3G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -q -w vm.swappiness=20
echo 'vm.swappiness=20' > /etc/sysctl.d/90-espera.conf

# Other users cannot see each other's processes (CLI arguments carry prompts).
if ! grep -q 'hidepid=invisible' /etc/fstab; then
  echo 'proc /proc proc defaults,nosuid,nodev,noexec,relatime,hidepid=invisible 0 0' >> /etc/fstab
fi
mount -o remount,hidepid=invisible /proc || log "warning: hidepid remount failed"

# Only root may use the metadata service: AI CLIs and work agents must never
# obtain the instance role's AWS credentials.
for service in espera-agentd.service espera-paseo.service; do
  if [ -f "/etc/systemd/system/$service" ]; then systemctl stop "$service"; fi
done
cat > /usr/local/sbin/espera-imds-guard <<'EOF'
#!/bin/sh
set -e
iptables -C OUTPUT -d 169.254.169.254 -m owner ! --uid-owner 0 -j REJECT 2>/dev/null || \
  iptables -I OUTPUT -d 169.254.169.254 -m owner ! --uid-owner 0 -j REJECT
if command -v ip6tables >/dev/null && [ -e /proc/net/if_inet6 ] &&
    { [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" != 1 ] || grep -q . /proc/net/if_inet6; }; then
  ip6tables -C OUTPUT -d fd00:ec2::254 -m owner ! --uid-owner 0 -j REJECT 2>/dev/null || \
    ip6tables -I OUTPUT -d fd00:ec2::254 -m owner ! --uid-owner 0 -j REJECT
fi
EOF
chmod 755 /usr/local/sbin/espera-imds-guard
cat > /etc/systemd/system/espera-imds-guard.service <<'EOF'
[Unit]
Description=Espera: only root may reach the EC2 metadata service
After=network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/espera-imds-guard
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable espera-imds-guard.service >/dev/null
systemctl restart espera-imds-guard.service

# ------------------------------------------------------------------ node
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]; then
  log "node ${NODE_MAJOR}.x (official tarball, checksum verified)"
  tmp="$(mktemp -d)"
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -oE "node-v${NODE_MAJOR}\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "$tmp/$file" -C /usr/local --strip-components=1 --exclude CHANGELOG.md --exclude README.md --exclude LICENSE
  rm -rf "$tmp"
fi
log "node $(node --version)"

# ------------------------------------------------------------------ users
id espera >/dev/null 2>&1 || useradd --create-home --shell /bin/bash espera
id espera-agentd >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/espera-agentd --shell /usr/sbin/nologin espera-agentd
id espera-chat >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin espera-chat
chmod 750 /home/espera /home/espera-chat
install -d -o espera -g espera -m 750 /home/espera/work
install -d -m 755 /etc/espera /usr/local/lib/espera /opt/espera

# ------------------------------------------------------------------ CLIs (official distributions)
log "CLIs"
npm install -g --no-fund --no-audit @anthropic-ai/claude-code@latest @openai/codex@latest @getpaseo/cli@latest >/dev/null
# Antigravity CLI: Google's official installer, into a root-owned system path.
# (Gemini CLI consumer access ended on 2026-06-18; agy is its successor.)
tmp="$(mktemp -d)"
curl -fsSL https://antigravity.google/cli/install.sh -o "$tmp/agy-install.sh"
HOME="$tmp" bash "$tmp/agy-install.sh" --dir /usr/local/bin >/dev/null 2>&1 || log "warning: agy install failed (Gemini persona unavailable until fixed)"
rm -rf "$tmp"
for c in claude codex agy paseo; do log "$c: $($c --version 2>/dev/null | head -1 || echo missing)"; done

# ------------------------------------------------------------------ secrets → root-owned files
PASEO_PASSWORD="$(param /espera2/paseo-password secure)"
LINK_URL="$(echo "$API" | sed -e 's#^https://#wss://#')/link"
umask 077
cat > "$assets/agentd.env" <<EOF
ESPERA_LINK_URL=$LINK_URL
ESPERA_AGENTD_TOKEN=$TOKEN
ESPERA_STATE_DIR=/var/lib/espera-agentd
ESPERA_CHAT_USER=espera-chat
ESPERA_CHAT_WRAPPER=/usr/local/lib/espera/chat-exec
ESPERA_WORK_USER=espera
ESPERA_WORK_STATUS=/usr/local/lib/espera/work-status
ESPERA_MAX_CONCURRENT_RUNS=2
PASEO_URL=ws://127.0.0.1:6767/ws
PASEO_PASSWORD=$PASEO_PASSWORD
EOF
cat > "$assets/paseo.env" <<EOF
PASEO_PASSWORD=$PASEO_PASSWORD
EOF
umask 022
install -o root -g espera-agentd -m 0640 "$assets/agentd.env" /etc/espera/agentd.env
install -o root -g espera -m 0640 "$assets/paseo.env" /etc/espera/paseo.env
# Claude subscription token (from `claude setup-token`, written by espera-login).
touch /etc/espera/claude-token.env
groupadd -f espera-cli
usermod -aG espera-cli espera
usermod -aG espera-cli espera-chat
chown root:espera-cli /etc/espera/claude-token.env
chmod 640 /etc/espera/claude-token.env

# ------------------------------------------------------------------ agentd + wrapper from the Worker
log "agentd bundle"
node --check "$assets/agentd.mjs"
bash -n "$assets/chat-exec"
bash -n "$assets/work-status"
install -m 644 -o root -g root "$assets/agentd.mjs" /opt/espera/agentd.mjs
install -m 755 -o root -g root "$assets/chat-exec" /usr/local/lib/espera/chat-exec
install -m 755 -o root -g root "$assets/work-status" /usr/local/lib/espera/work-status

cat > /etc/sudoers.d/espera <<'EOF'
# Only espera-agentd may run the chat wrapper as espera-chat.
espera-agentd ALL=(espera-chat) NOPASSWD: /usr/local/lib/espera/chat-exec
# Read-only sign-in probes for the work-mode user (fixed commands, no tools).
espera-agentd ALL=(espera) NOPASSWD: /usr/local/lib/espera/work-status
Defaults:espera-agentd !requiretty
EOF
chmod 440 /etc/sudoers.d/espera
visudo -c -q

# ------------------------------------------------------------------ systemd
cat > /etc/systemd/system/espera-paseo.service <<'EOF'
[Unit]
Description=Paseo daemon (Espera work mode)
Requires=espera-imds-guard.service
After=network-online.target espera-imds-guard.service
Wants=network-online.target

[Service]
User=espera
Group=espera
WorkingDirectory=/home/espera
EnvironmentFile=/etc/espera/paseo.env
EnvironmentFile=-/etc/espera/claude-token.env
Environment=PASEO_HOME=/home/espera/.paseo
Environment=DISABLE_AUTOUPDATER=1
Environment=PASEO_LISTEN=127.0.0.1:6767
Environment=PASEO_RELAY_ENABLED=true
Environment=PASEO_WEB_UI_ENABLED=false
Environment=PASEO_DICTATION_ENABLED=false
Environment=PASEO_VOICE_MODE_ENABLED=false
Environment=AGY_CLI_DISABLE_AUTO_UPDATE=true
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/paseo daemon run
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=30
MemoryHigh=900M
Nice=5

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/espera-agentd.service <<'EOF'
[Unit]
Description=Espera agentd (outbound link to the control plane)
Requires=espera-imds-guard.service
After=network-online.target espera-paseo.service espera-imds-guard.service
Wants=network-online.target espera-paseo.service

[Service]
User=espera-agentd
Group=espera-agentd
WorkingDirectory=/var/lib/espera-agentd
EnvironmentFile=/etc/espera/agentd.env
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=NODE_OPTIONS=--max-old-space-size=256
ExecStart=/usr/local/bin/node /opt/espera/agentd.mjs
StateDirectory=espera-agentd
StateDirectoryMode=0700
Restart=always
RestartSec=3
# Chat CLI runs are children (via sudo): stop them with the service.
KillMode=control-group
TimeoutStopSec=20
MemoryHigh=300M

[Install]
WantedBy=multi-user.target
EOF

# ------------------------------------------------------------------ helpers
cat > /usr/local/bin/espera-login <<'EOF'
#!/bin/bash
# Official sign-in for each CLI, for both users that run it.
#   chat mode: espera-chat (no tools)   work mode: espera (Paseo)
# Usage: sudo espera-login <claude|codex|agy|github|status> [chat|work]
#   codex/agy: the optional second word signs in only that user.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
case "${2:-both}" in
  chat) users="espera-chat" ;;
  work) users="espera" ;;
  both) users="espera-chat espera" ;;
  *) echo "second word must be chat or work"; exit 1 ;;
esac
case "${1:-}" in
  claude)
    echo "== Claude: 'claude setup-token' (subscription, valid ~1 year) =="
    echo "Open the URL it prints, approve, then copy the token it shows."
    sudo -u espera-chat -H bash -c 'cd /tmp && claude setup-token'
    read -r -s -p "Paste the token (input hidden): " t; echo
    [ -n "$t" ] || { echo "no token"; exit 1; }
    umask 077; printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$t" > /etc/espera/claude-token.env
    chown root:espera-cli /etc/espera/claude-token.env; chmod 640 /etc/espera/claude-token.env
    systemctl restart espera-paseo espera-agentd ;;
  codex)
    for u in $users; do
      echo "== Codex sign-in for $u ('codex login --device-auth') =="
      sudo -u "$u" -H bash -c 'cd ~ && codex login --device-auth'
    done
    systemctl restart espera-agentd ;;
  agy)
    # AWS SSM Session Manager does not set SSH_* variables, so agy would try a
    # local desktop browser/localhost callback instead of its official Remote
    # SSH OAuth manual-code flow. Pass SSH_* + TERM so agy prints the URL and
    # prompts for the authorization code.
    tty_dev="$(tty 2>/dev/null || echo /dev/pts/0)"
    term_val="${TERM:-xterm-256color}"
    [ "$term_val" = dumb ] && term_val=xterm-256color
    for u in $users; do
      echo "== Antigravity (Gemini) sign-in for $u =="
      echo "1) Choose 'Google OAuth' (personal Google account)."
      echo "2) Open the printed URL in your browser and sign in."
      echo "3) Paste the authorization code back here, then exit agy with /exit (or Ctrl+D twice)."
      sudo -u "$u" -H env \
        TERM="$term_val" \
        SSH_CONNECTION="127.0.0.1 0 127.0.0.1 22" \
        SSH_CLIENT="127.0.0.1 0 22" \
        SSH_TTY="$tty_dev" \
        AGY_CLI_DISABLE_AUTO_UPDATE=true \
        bash -c 'cd ~ && agy' || true
      echo -n "verify ($u): "
      sudo -u "$u" -H env AGY_CLI_DISABLE_AUTO_UPDATE=true bash -c 'cd /tmp && timeout 40 agy models 2>&1 | grep -v Fetching | head -1' || true
    done
    systemctl restart espera-paseo espera-agentd ;;
  github)
    echo "== GitHub sign-in for work mode (user espera, for clone/push/PRs) =="
    sudo -u espera -H bash -c 'cd ~ && gh auth login --hostname github.com --git-protocol https --web && gh auth setup-git'
    echo "Clone repositories into /home/espera/work, e.g.: sudo -u espera -H gh repo clone OWNER/REPO /home/espera/work/REPO" ;;
  status)
    for u in espera-chat espera; do
      echo "--- $u"
      sudo -u "$u" -H bash -c 'cd /tmp; set -a; [ -r /etc/espera/claude-token.env ] && . /etc/espera/claude-token.env; set +a; export AGY_CLI_DISABLE_AUTO_UPDATE=true; echo -n "claude: "; claude auth status 2>&1 | head -1; echo -n "codex:  "; codex login status 2>&1 | head -1; echo -n "agy:    "; timeout 40 agy models 2>&1 | grep -v Fetching | head -1' || true
    done ;;
  *) echo "usage: sudo espera-login <claude|codex|agy|github|status> [chat|work]"; exit 1 ;;
esac
EOF
chmod 755 /usr/local/bin/espera-login

cat > /usr/local/bin/espera-update <<EOF
#!/bin/bash
# Re-runs the bootstrap: updates CLIs, agentd and the wrapper, keeps logins.
set -euo pipefail
[ "\$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
REGION=$(printf '%q' "$REGION")
API=$(printf '%q' "$API")
TOKEN="\$(aws ssm get-parameter --region "\$REGION" --name /espera2/agentd-token --with-decryption --query Parameter.Value --output text)"
assets="\$(mktemp -d)"
trap 'rm -rf -- "\$assets"' EXIT
fetch() { curl -fsSL --retry 5 --retry-delay 3 -H "Authorization: Bearer \$TOKEN" "\$API/agentd/\$1" -o "\$assets/\$1"; }
fetch SHA256SUMS
fetch bootstrap.sh
(cd "\$assets" && grep -E '^[[:xdigit:]]{64} [ *]bootstrap\.sh\$' SHA256SUMS | sha256sum --strict -c -)
ESPERA_REGION="\$REGION" ESPERA_API_ORIGIN="\$API" bash "\$assets/bootstrap.sh"
EOF
chmod 755 /usr/local/bin/espera-update

cat > /usr/local/bin/espera-status <<'EOF'
#!/bin/bash
# Memory and service snapshot for right-sizing the instance.
echo "== $(date -Is) $(hostname) $(nproc) vCPU"
free -m
echo; swapon --show
echo; df -h / | tail -1
echo; systemctl --no-pager --lines=0 status espera-agentd espera-paseo 2>/dev/null | grep -E '●|Active|Memory'
echo; echo "== top RSS (MB)"
ps -eo rss,user,comm --sort=-rss | head -12 | awk 'NR==1{print "RSS_MB USER COMMAND"; next}{printf "%6.0f %s %s\n", $1/1024, $2, $3}'
echo; echo "== last agentd log"; journalctl -u espera-agentd -n 8 --no-pager -o cat
EOF
chmod 755 /usr/local/bin/espera-status

systemctl daemon-reload
systemctl enable espera-paseo espera-agentd >/dev/null
systemctl restart espera-paseo
sleep 3
systemctl restart espera-agentd
log "done. Sign in to the CLIs: sudo espera-login claude | codex | agy"
