#!/data/data/com.termux/files/usr/bin/bash
# Publish the live site: replace the "site" release's assets (inventory page and sales-history
# report) and start the Pages workflow, which deploys them to https://carizard.win/.
# Called by run-watch.sh after a successful run; safe to run by hand.
set -euo pipefail
export PATH=/data/data/com.termux/files/usr/bin:$PATH
DIR=$(cd "$(dirname "$0")" && pwd)
REPO=${CARIZARD_REPO:-tribixbite/carizard}
PAGE="$DIR/inventory.html"
REPORT=${WATCH_ANALYSIS_MD:-$HOME/storage/shared/Download/car-watch/analysis.md}
[ -s "$PAGE" ] && [ -s "$REPORT" ] || { echo "publish: page or report missing"; exit 1; }

# The release is a fixed holder for the site's data; create it once.
if ! gh release view site -R "$REPO" >/dev/null 2>&1; then
  gh release create site -R "$REPO" --title "Live site data" --latest=false \
    --notes "Assets replaced after every hourly watcher run; deployed to https://carizard.win/ by the Pages workflow."
fi
# Upload under fixed names (the workflow expects inventory.html and analysis.md).
STAGE=$(mktemp -d "${TMPDIR:-$HOME}/carizard-publish.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
cp "$PAGE" "$STAGE/inventory.html"
cp "$REPORT" "$STAGE/analysis.md"
gh release upload site -R "$REPO" --clobber "$STAGE/inventory.html" "$STAGE/analysis.md"
gh workflow run pages.yml -R "$REPO" --ref main
echo "$(date -Is) publish: site assets uploaded, Pages deploy started"
