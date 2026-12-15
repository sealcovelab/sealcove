#!/usr/bin/env bash
# Online-safe backup of the SeaLCove SQLite database (WAL mode): sqlite3 ".backup", integrity check, gzip, rotate.
# Usage: scripts/ops/backup-db.sh        env: DB_PATH, BACKUP_DIR, KEEP (default 96 files, i.e. 4 days hourly)
set -euo pipefail
DB="${DB_PATH:-$HOME/.sealcove/sealcove-v2.db}"
DIR="${BACKUP_DIR:-$HOME/.sealcove/db-backups}"
KEEP="${KEEP:-96}"
umask 077
mkdir -p "$DIR"
exec 9>"$DIR/.lock"; flock -n 9 || { echo "backup already running" >&2; exit 0; }

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP="$(mktemp "$DIR/.tmp-XXXXXX.db")"
trap 'rm -f "$TMP"' EXIT
sqlite3 "$DB" ".timeout 10000" ".backup '$TMP'"
[ "$(sqlite3 "$TMP" 'pragma integrity_check;')" = "ok" ] || { echo "integrity_check failed for $STAMP" >&2; exit 1; }
gzip -9 -c "$TMP" > "$DIR/sealcove-$STAMP.db.gz"
# rotate: keep the newest $KEEP archives
ls -1t "$DIR"/sealcove-*.db.gz | tail -n +"$((KEEP + 1))" | xargs -r rm -f
echo "backup ok: $DIR/sealcove-$STAMP.db.gz ($(du -h "$DIR/sealcove-$STAMP.db.gz" | cut -f1))"
