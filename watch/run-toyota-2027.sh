#!/data/data/com.termux/files/usr/bin/bash
# Cron entry point for toyota-2027.ts (every 10 min): absolute PATH (cron's env is minimal), one run
# at a time (flock -n; `flock -w` ignores its timeout on Termux), output appended to
# watch/toyota-2027.log. The script itself reports failure streaks to Discord.
export PATH=/data/data/com.termux/files/usr/bin:/data/data/com.termux/files/home/.bun/bin:$PATH
unset BUN_BINARY_PATH   # inside a Claude Code shell this would make `bun` run Claude Code
DIR=/data/data/com.termux/files/home/git/carizard/watch
exec 9>"$DIR/.lock-toyota-2027"
flock -n 9 || { echo "$(date -Is) previous run still active, skipping" >>"$DIR/toyota-2027.log"; exit 0; }
cd "$DIR/.." || exit 1
# LAN phone whose Chrome runs the toyota.com query: the Saga, pinned to 5555 with `adb tcpip` (until it reboots).
export WATCH_PHONE_SERIAL="${WATCH_PHONE_SERIAL:-192.168.0.202:5555}"
bun watch/toyota-2027.ts "$@" >>"$DIR/toyota-2027.log" 2>&1
