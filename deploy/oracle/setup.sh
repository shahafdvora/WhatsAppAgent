#!/usr/bin/env bash
# One-time install of the WhatsApp agent on an Oracle Cloud Ubuntu VM.
# upload.ps1 copies the bundle and runs this over SSH:
#   bash setup.sh /tmp/agent-bundle.tgz
#
# Layout on the server, same as on the PC (outbound.js expects the siblings):
#   ~/agent/WhatsAppAgent  ~/agent/SecondCoach  ~/agent/Mentally_Coach  ~/agent/keys
set -euo pipefail

BUNDLE="${1:?usage: setup.sh <bundle.tgz>}"
APP="$HOME/agent"
WA="$APP/WhatsAppAgent"
SERVICE=whatsapp-agent

say() { printf '\n== %s\n' "$*"; }

# The server's WhatsApp keys move forward with every message once the bot runs.
# Unpacking the PC's older copy over them would break the link. A run that
# failed before the service started leaves no marker and can simply be repeated.
if [ -f "$APP/.installed" ]; then
  echo "Already installed in $APP. Not overwriting: the WhatsApp keys on the server are newer than the PC's." >&2
  rm -f "$BUNDLE"
  exit 1
fi

say "time zone, swap, packages"
# Group search turns "YYYY-MM-DD" into local midnight, so local time must be Israel.
sudo timedatectl set-timezone Asia/Jerusalem
if ! swapon --show | grep -q .; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi
sudo apt-get update -y
# Hebrew and emoji fonts: charts (sharp) and reports (Chromium) render text with them.
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  curl ca-certificates git fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core

say "Node.js"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
NODE="$(command -v node)"
node --version

say "Claude Code"
CLAUDE="$HOME/.local/bin/claude"
if [ ! -x "$CLAUDE" ]; then
  curl -fsSL https://claude.ai/install.sh | bash
fi
"$CLAUDE" --version

say "headless Chromium for the diagnosis reports"
sudo mkdir -p /opt/pw-browsers
sudo chown "$USER" /opt/pw-browsers
PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx -y playwright@1 install --with-deps chromium-headless-shell \
  || echo "WARNING: Playwright install failed; trying to go on without it." >&2
# The folder name differs by version and CPU, so find the binary and pass it explicitly.
REPORT_BROWSER="$(find /opt/pw-browsers -type f \( -name headless_shell -o -name chrome-headless-shell \) | head -1)"
if [ -z "$REPORT_BROWSER" ]; then
  echo "WARNING: no headless Chromium found; diagnosis reports (PNG/PDF) will fail." >&2
fi

say "unpack"
mkdir -p "$APP"
tar -xzf "$BUNDLE" -C "$APP"
rm -f "$BUNDLE"

# .env files come from Windows: CRLF line ends and C:\ paths.
setenv() { # file key value
  local f="$1" k="$2" v="$3"
  [ -f "$f" ] || return 0
  { grep -v "^$k=" "$f" || true; printf '%s=%s\n' "$k" "$v"; } > "$f.tmp"
  mv "$f.tmp" "$f"
}
for f in "$WA/.env" "$APP/SecondCoach/.env" "$APP/Mentally_Coach/.env" "$APP/Mentally_Coach/vendor/SecondCoach/.env"; do
  [ -f "$f" ] && sed -i 's/\r$//' "$f"
done

# keys/map.txt, written by upload.ps1: "<repo>/.env <VARIABLE> <key file name>" per line.
if [ -f "$APP/keys/map.txt" ]; then
  sed -i 's/\r$//' "$APP/keys/map.txt"
  while read -r envfile var keyname; do
    [ -n "${envfile:-}" ] && setenv "$APP/$envfile" "$var" "$APP/keys/$keyname"
  done < "$APP/keys/map.txt"
fi
setenv "$WA/.env" CLAUDE_EXE "$CLAUDE"

# Absolute paths, and the report browser handed straight to the MCP server.
cat > "$WA/mcp.json" <<EOF
{
  "mcpServers": {
    "shahaf-fit-agent": {
      "command": "$NODE",
      "args": ["$APP/SecondCoach/src/index.js"]
    },
    "mentally-coach": {
      "command": "$NODE",
      "args": ["$APP/Mentally_Coach/src/index.js"],
      "env": { "REPORT_BROWSER": "$REPORT_BROWSER" }
    }
  }
}
EOF

say "npm install (Linux builds of sharp etc.)"
for d in "$WA" "$APP/SecondCoach" "$APP/Mentally_Coach" "$APP/Mentally_Coach/vendor/SecondCoach"; do
  if [ -f "$d/package-lock.json" ]; then
    echo "-- $d"
    (cd "$d" && npm ci --no-audit --no-fund)
  fi
done

say "permissions"
chmod 700 "$APP/keys" "$WA/auth" 2>/dev/null || true
chmod 600 "$APP"/keys/*.json 2>/dev/null || true
for f in "$WA/.env" "$APP/SecondCoach/.env" "$APP/Mentally_Coach/.env" "$APP/Mentally_Coach/vendor/SecondCoach/.env"; do
  [ -f "$f" ] && chmod 600 "$f"
done

say "checks"
(cd "$APP/SecondCoach" && timeout 90 npm run --silent doctor) || echo "WARNING: SecondCoach could not reach Firestore. Check keys/ and SecondCoach/.env." >&2
TOKEN="$(sed -n 's/^CLAUDE_CODE_OAUTH_TOKEN=//p' "$WA/.env" | tail -1)"
if [ -z "$TOKEN" ]; then
  echo "WARNING: no CLAUDE_CODE_OAUTH_TOKEN in WhatsAppAgent/.env; the bot will fail on every message." >&2
else
  printf 'Claude answers: '
  (cd "$WA" && echo 'Reply with the single word: ok' | CLAUDE_CODE_OAUTH_TOKEN="$TOKEN" timeout 120 \
    "$CLAUDE" -p --tools '' --strict-mcp-config --no-session-persistence --model haiku) \
    || echo "WARNING: claude -p failed. Run 'claude setup-token' again and update the token in .env." >&2
fi

say "service"
sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null <<EOF
[Unit]
Description=WhatsApp agent (Baileys + Claude Code)
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$WA
Environment=PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE --env-file-if-exists=.env src/index.js
Restart=always
RestartSec=15
# 78 = unlinked, banned or a second copy running (src/guard.js): stay down.
RestartPreventExitStatus=78

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
touch "$APP/.installed"
sudo systemctl enable --now "$SERVICE"
sleep 25
sudo journalctl -u "$SERVICE" -n 25 --no-pager

say "done"
echo "Logs:    sudo journalctl -u $SERVICE -f"
echo "Restart: sudo systemctl restart $SERVICE"
