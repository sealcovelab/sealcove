#!/usr/bin/env bash
# Sets one new cache-busting token (?v=<UTC timestamp>) on every asset URL of the site and the app.
# Run it in the same commit as any change to site/assets/* or app/ so browsers and the CDN fetch the new files
# (Cloudflare may cap browser caching at 4 h regardless of our headers). `bun run test:site` checks consistency.
set -euo pipefail
cd "$(dirname "$0")/../.."
NEW="$(date -u +%Y%m%d-%H%M)"
FILES="$(grep -rlE '\?v=[A-Za-z0-9._-]+' app/index.html app/src site --include=*.html --include=*.ts --include=*.js --include=*.css 2>/dev/null | grep -v node_modules || true)"
[ -n "$FILES" ] || { echo "no ?v= tokens found" >&2; exit 1; }
# shellcheck disable=SC2086
sed -i -E "s/\?v=[A-Za-z0-9._-]+/?v=$NEW/g" $FILES
echo "asset token is now ?v=$NEW in $(wc -l <<<"$FILES") files"
