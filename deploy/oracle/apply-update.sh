#!/usr/bin/env bash
# Server half of `npm run deploy` (update.mjs): swaps in the changed files,
# checks that the bot connects, and puts the previous files back if not.
#   bash apply-update.sh /tmp/update.tgz
set -euo pipefail

BUNDLE="${1:?usage: apply-update.sh <update.tgz>}"
APP="$HOME/agent"
WORK="$APP/.update"
NEW="$WORK/new"
OLD="$WORK/previous" # kept after a good update, for looking back
SERVICE=whatsapp-agent
REPOS="WhatsAppAgent SecondCoach Mentally_Coach Mentally_Coach/vendor/SecondCoach"

say() { printf '== %s\n' "$*"; }

mkdir -p "$WORK"
exec 9>"$WORK/lock"
flock -n 9 || { echo "Another update is running. Nothing changed."; exit 1; }
trap 'rm -rf "$NEW" "$BUNDLE"' EXIT

rm -rf "$NEW"; mkdir -p "$NEW"
tar -xzf "$BUNDLE" -C "$NEW"

cd "$NEW"
changed=()
while IFS= read -r -d '' f; do
  f="${f#./}"
  cmp -s "$f" "$APP/$f" || changed+=("$f")
done < <(find . -type f -print0)
if [ ${#changed[@]} -eq 0 ]; then
  say "the server is already up to date"
  exit 0
fi
say "${#changed[@]} changed file(s)"
printf '   %s\n' "${changed[@]}"

for f in "${changed[@]}"; do
  case "$f" in *.js|*.mjs) node --check "$f" || { echo "Syntax error in $f. Nothing changed."; exit 1; } ;; esac
done
# A stopped bot (unlinked, say) is updated without starting it: starting it is
# a separate decision, and a new link needs someone at the phone.
running=1
systemctl is-active -q "$SERVICE" || running=0

# A restart in the middle of an answer would lose it.
voice_cpu() { ps -u "$USER" -o cputimes=,args= | awk '/transcribe\.py/ && !/awk/ {s+=$1} END {print s+0}'; }
idle() {
  ! pgrep -u "$USER" -f -- 'system-prompt-file' >/dev/null || return 1
  local a; a="$(voice_cpu)"; sleep 2; [ "$a" = "$(voice_cpu)" ]
}
for i in $(seq 100); do
  [ "$running" = 0 ] && break
  idle && break
  [ "$i" = 1 ] && say "the bot is answering someone; waiting"
  [ "$i" = 100 ] && { echo "Still busy after several minutes. Nothing changed."; exit 1; }
  sleep 3
done

rm -rf "$OLD"; mkdir -p "$OLD"
added=()
for f in "${changed[@]}"; do
  if [ -e "$APP/$f" ]; then
    mkdir -p "$OLD/$(dirname "$f")"; cp -p "$APP/$f" "$OLD/$f"
  else
    added+=("$f")
  fi
done

install_packages() {
  local repo
  for repo in $REPOS; do
    for f in "${changed[@]}"; do
      [ "$f" = "$repo/package-lock.json" ] || continue
      say "npm ci in $repo"
      (cd "$APP/$repo" && npm ci --no-audit --no-fund --loglevel=error) || return 1
    done
  done
}

# Every tool server in mcp.json starts and answers.
tools_answer() {
  (cd "$APP/WhatsAppAgent" && timeout 60 node --input-type=module -e '
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const { mcpServers } = JSON.parse(fs.readFileSync("mcp.json", "utf8"));
    const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "update-check", version: "1" } } };
    let bad = 0;
    await Promise.all(Object.entries(mcpServers).map(([name, s]) => new Promise((done) => {
      const c = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ["pipe", "pipe", "pipe"] });
      let out = "", err = "", ok = false;
      const timer = setTimeout(() => c.kill(), 30000);
      c.stdin.on("error", () => {});
      c.stderr.on("data", (d) => (err += d));
      c.stdout.on("data", (d) => { out += d; if (/"serverInfo"/.test(out)) { ok = true; c.kill(); } });
      c.on("close", () => {
        clearTimeout(timer);
        if (!ok) { bad++; console.log(`   ${name} does not start: ${err.trim().slice(0, 400)}`); }
        done();
      });
      c.stdin.write(JSON.stringify(hello) + "\n");
    })));
    process.exit(bad ? 1 : 0);')
}

bot_connects() {
  local since pid
  since="$(date +%s)"
  sudo systemctl restart "$SERVICE"
  for _ in $(seq 30); do
    sleep 2
    if sudo journalctl -u "$SERVICE" --since "@$since" -o cat | grep -q 'connected as'; then
      pid="$(systemctl show -p MainPID --value "$SERVICE")"
      sleep 8
      systemctl is-active -q "$SERVICE" && [ "$pid" = "$(systemctl show -p MainPID --value "$SERVICE")" ] && return 0
      return 1
    fi
  done
  return 1
}

restarted=0
roll_back() {
  say "FAILED: $1. Putting the previous version back"
  [ "$restarted" = 0 ] || sudo journalctl -u "$SERVICE" -n 15 --no-pager -o cat | grep -v -- '<-\|->' | cut -c1-200 || true
  for f in "${added[@]}"; do rm -f "$APP/$f"; done
  cp -rp "$OLD/." "$APP/"
  install_packages || echo "   npm ci failed for the previous version too"
  if [ "$restarted" = 0 ]; then
    say "the bot kept running on the previous version"
  elif bot_connects; then
    say "the previous version is running and connected"
  else
    say "THE BOT IS DOWN. See: sudo journalctl -u $SERVICE -n 50"
  fi
  exit 1
}

for f in "${changed[@]}"; do mkdir -p "$APP/$(dirname "$f")"; cp "$f" "$APP/$f"; done
install_packages || roll_back "npm ci"
tools_answer || roll_back "a tool server does not start"
if [ "$running" = 0 ]; then
  say "UPDATED, but the bot was not running and was left stopped"
  exit 0
fi
say "restarting the bot"
restarted=1
bot_connects || roll_back "the bot did not connect"
say "UPDATED: the bot is running the new version and is connected"
