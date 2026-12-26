#!/usr/bin/env bash
# Publishes a committed revision to production. Production runs from /root/sealcove-release (a frozen git worktree),
# never from the working tree, so edits in /root/sealcove cannot change or break the live site.
# Usage: scripts/ops/release.sh [rev]   (default HEAD; built from the commit, so uncommitted edits are never published)
#
# Safety: the previous revision and app/dist are kept; if the build, the restart or the health check fails, the script
# restores both and restarts the API on the previous revision, then exits non-zero.
set -Eeuo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
REL=/root/sealcove-release
BASE=http://127.0.0.1:8793
REV="$(git -C "$SRC" rev-parse "${1:-HEAD}")"
PREV="$(git -C "$REL" rev-parse HEAD)"
[ "$REV" != "$PREV" ] || { echo "already released ${REV:0:7}"; exit 0; }

BAK="$(mktemp -d)"; RESTARTED=0
healthy() { curl -fsS --max-time 5 "$BASE/healthz" >/dev/null 2>&1 || curl -fsS --max-time 5 "$BASE/api/config" >/dev/null 2>&1; }
wait_healthy() { for _ in $(seq 1 30); do healthy && return 0; sleep 2; done; return 1; }
rollback() {
  trap - ERR
  echo "release of ${REV:0:7} FAILED, restoring ${PREV:0:7}" >&2
  git -C "$REL" checkout -q --detach "$PREV" || true
  [ -d "$BAK/dist" ] && rsync -a --delete "$BAK/dist"/ "$REL/app/dist"/ || true
  if [ "$RESTARTED" = 1 ]; then systemctl restart sealcove-api || true; wait_healthy && echo "rolled back, API healthy" >&2 || echo "ROLLED BACK BUT API NOT HEALTHY: check journalctl -u sealcove-api" >&2; fi
  rm -rf "$BAK"; exit 1
}
trap rollback ERR

[ -d "$REL/app/dist" ] && rsync -a "$REL/app/dist"/ "$BAK/dist"/
git -C "$REL" checkout -q --detach "$REV"
CHANGED="$(git -C "$REL" diff --name-only "$PREV" "$REV" || true)"

tok() { git -C "$REL" show "$1:app/index.html" 2>/dev/null | grep -oE '\?v=[A-Za-z0-9._-]+' | head -1; }
if grep -qE '^(app/|site/assets/)' <<<"$CHANGED" && [ "$(tok "$PREV")" = "$(tok "$REV")" ]; then
  echo "WARNING: app/ or site/assets changed but the ?v= asset token is unchanged ($(tok "$REV")): browsers/CDN may keep old files for hours. Run scripts/dev/bump-assets.sh, commit, release again." >&2
fi

# the app bundle is built into a temp dir and swapped in, so visitors never see a half-built app/dist
if grep -qE '^(app/|packages/core/|package.json|bun.lock)' <<<"$CHANGED" || [ ! -f "$REL/app/dist/main.js" ]; then
  [ -d "$REL/node_modules" ] || cp -a "$SRC/node_modules" "$REL/node_modules"
  TMP="$(mktemp -d)"
  (cd "$REL" && bun build app/src/main.ts app/src/seal-demo.ts --outdir "$TMP" --target browser --minify --splitting >/dev/null)
  [ -s "$TMP/main.js" ] && [ -s "$TMP/seal-demo.js" ] || { echo "app build produced no main.js or seal-demo.js" >&2; false; }
  rsync -a --delete "$TMP"/ "$REL/app/dist"/; rm -rf "$TMP"
  echo "app rebuilt"
fi
# static site files are read from disk per request; only API/core/package changes need a restart
# the two app files listed here are imported by the server too
if grep -qE '^(api/|packages/|package.json|bun.lock|app/src/(draft-import|check-model|scan-model)\.ts)' <<<"$CHANGED"; then
  RESTARTED=1
  systemctl restart sealcove-api
  wait_healthy || { echo "API did not become healthy after restart" >&2; false; }
  echo "api restarted and healthy"
fi
if grep -qE '^(examples/|packages/|package.json|bun.lock)' <<<"$CHANGED" && systemctl is-active -q sealcove-worker; then
  systemctl restart sealcove-worker
  echo "worker agent restarted"
fi
# the scanner runs from its own copy (see setup-scanner.sh, which also installs it the first time)
if grep -qE '^scanner/' <<<"$CHANGED" && [ -d /opt/sealcove-scan ]; then
  install -m 644 "$REL/scanner/scan_server.py" /opt/sealcove-scan/scan_server.py
  systemctl restart sealcove-scan
  echo "scanner updated"
fi
rm -rf "$BAK"
echo "released ${REV:0:7} (was ${PREV:0:7})"
