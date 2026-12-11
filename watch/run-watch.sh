#!/data/data/com.termux/files/usr/bin/bash
# Cron entry point for watch-listings.ts: absolute PATH (cron's env is minimal), one run at a
# time (flock -n; `flock -w` ignores its timeout on Termux), output appended to watch/watch.log.
# A run that exits non-zero (e.g. a syntax error, so the watcher's own health alerts never run)
# posts one short notice to the Discord webhook per streak of failures, and one when runs recover.
export PATH=/data/data/com.termux/files/usr/bin:/data/data/com.termux/files/home/.bun/bin:$PATH
unset BUN_BINARY_PATH   # inside a Claude Code shell this would make `bun` run Claude Code
DIR=/data/data/com.termux/files/home/git/carizard/watch
CRASH_MARK="$DIR/.crashed"   # present while runs keep failing
exec 9>"$DIR/.lock"
flock -n 9 || { echo "$(date -Is) previous run still active, skipping" >>"$DIR/watch.log"; exit 0; }
cd "$DIR/.." || exit 1
# The private shortlist whose VINs the report marks 📄 (kept outside this public repository).
[ -f "$HOME/git/highlander/REPLACEMENT-VEHICLES.md" ] && export WATCH_CURATED_DOC="$HOME/git/highlander/REPLACEMENT-VEHICLES.md"
# LAN phone for CarMax/Edmunds/CarGurus colours: the Saga, pinned to 5555 with `adb tcpip` (until it reboots).
export WATCH_PHONE_SERIAL="${WATCH_PHONE_SERIAL:-192.168.0.202:5555}"

# Post one plain message to the watcher's Discord webhook (JSON built by jq, so any text is safe).
discord() {
  local url="${DISCORD_WEBHOOK_URL:-$(cat "$DIR/discord-webhook.url" 2>/dev/null)}"
  [ -n "$url" ] || return 0
  jq -n --arg c "$1" '{username: "Sienna watch", content: $c, allowed_mentions: {parse: []}}' |
    curl -s -o /dev/null -m 30 -H 'Content-Type: application/json' --data-binary @- "$url"
}

start=$(wc -l <"$DIR/watch.log" 2>/dev/null || echo 0)
bun watch/watch-listings.ts "$@" >>"$DIR/watch.log" 2>&1
status=$?
if [ "$status" -ne 0 ]; then
  echo "$(date -Is) watcher exited with status $status" >>"$DIR/watch.log"
  if [ ! -e "$CRASH_MARK" ]; then
    # The first error line this run wrote, trimmed for Discord.
    err=$(tail -n +"$((start + 1))" "$DIR/watch.log" | awk '/error|Error|ERROR/ { print; exit }' | cut -c1-300)
    discord "⚠️ Sienna watch run failed (exit $status): ${err:-see watch/watch.log}. No more crash notices until a run succeeds."
    date -Is >"$CRASH_MARK"
  fi
elif [ -e "$CRASH_MARK" ]; then
  discord "✅ Sienna watch runs again (failing since $(cat "$CRASH_MARK"))."
  rm -f "$CRASH_MARK"
fi
# Publish the live site (https://carizard.win/) after a successful run; a failure is only logged.
# A run with arguments (by hand: --page-only, --only=…) doesn't publish unless PUBLISH=1.
if [ "$status" -eq 0 ] && { [ $# -eq 0 ] || [ "${PUBLISH:-0}" = 1 ]; }; then
  "$DIR/publish.sh" >>"$DIR/watch.log" 2>&1 || echo "$(date -Is) publish failed" >>"$DIR/watch.log"
fi
exit "$status"
