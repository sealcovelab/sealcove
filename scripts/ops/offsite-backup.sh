#!/usr/bin/env bash
# Encrypted off-box backups to any S3-compatible bucket (Cloudflare R2, AWS S3, Backblaze B2, Wasabi, MinIO).
# Uploads, always encrypted with gpg and verified by size after upload:
#   db/sealcove-<stamp>.db.gz.gpg        the newest local database backup (made hourly by backup-db.sh)
#   secrets/secrets-<stamp>.tgz.gpg      key/env files from ~/.sealcove, only when OFFSITE_INCLUDE_SECRETS=1 and they changed
#   source/sealcove-<stamp>.bundle.gpg   a git bundle of OFFSITE_SOURCE_REPO (all branches and tags), when it changed
# On success it touches ~/.sealcove/.offsite-ok, which the watchdog (watch.sh) uses to alarm when uploads stop, then prunes old
# remote objects (OFFSITE_KEEP_DAYS, default 30, 0 = keep everything; always the newest 3 db and 3 secrets objects, 5 source bundles).
#
# Usage: offsite-backup.sh              upload what is new, then prune
#        offsite-backup.sh --check      validate config end to end with a small probe object (uploaded, verified, deleted)
#        offsite-backup.sh --verify     restore drill: download the newest db (and secrets) object, decrypt, gunzip, integrity_check,
#                                       check tables and archive members; fails when the newest db object is older than
#                                       OFFSITE_VERIFY_MAX_AGE_MIN (default 240). Touches ~/.sealcove/.offsite-verified on success.
#                                       With OFFSITE_GPG_RECIPIENT and no private key on this host only the object's existence, size,
#                                       age and gpg packet header can be checked (the output says so).
#        offsite-backup.sh --prune-dry-run   print what pruning would delete, delete nothing
#        offsite-backup.sh --list       list stored objects
#        offsite-backup.sh --get KEY OUT   download an object (KEY as printed by --list); decrypt it with gpg yourself
# Config: ~/.sealcove/offsite.env (see deploy/offsite.env.example), or the same variables in the environment.
set -euo pipefail

CONF="${OFFSITE_ENV_FILE:-$HOME/.sealcove/offsite.env}"
if [ -f "$CONF" ]; then set -a; . "$CONF"; set +a; fi
die() { echo "offsite-backup: $*" >&2; exit 1; }

STATE_DIR="${OFFSITE_STATE_DIR:-$HOME/.sealcove}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/.sealcove/db-backups}"
ENDPOINT="${OFFSITE_S3_ENDPOINT:-}"; ENDPOINT="${ENDPOINT%/}"
BUCKET="${OFFSITE_S3_BUCKET:-}"
REGION="${OFFSITE_S3_REGION:-auto}"
AK="${OFFSITE_S3_ACCESS_KEY:-}"; SK="${OFFSITE_S3_SECRET_KEY:-}"
PREFIX="${OFFSITE_S3_PREFIX-sealcove/}"; { [ -z "$PREFIX" ] || [ "${PREFIX: -1}" = / ]; } || PREFIX="$PREFIX/"
EMPTY_SHA=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
KEEP_DAYS="${OFFSITE_KEEP_DAYS:-30}"
VERIFY_MAX_AGE_MIN="${OFFSITE_VERIFY_MAX_AGE_MIN:-240}"
export GNUPGHOME="${GNUPGHOME:-$STATE_DIR/gnupg}"
# Only names of exactly this shape are ever listed for verification or deletion; anything else in the bucket is left alone.
DB_RE='^db/sealcove-[0-9]{8}T[0-9]{6}Z\.db\.gz\.gpg$'
SEC_RE='^secrets/secrets-[0-9]{8}T[0-9]{6}Z\.tgz\.gpg$'
SRC_RE='^source/sealcove-[0-9]{8}T[0-9]{6}Z\.bundle\.gpg$'

[ -n "$ENDPOINT" ] && [ -n "$BUCKET" ] && [ -n "$AK" ] && [ -n "$SK" ] \
  || die "not configured: set OFFSITE_S3_ENDPOINT, OFFSITE_S3_BUCKET, OFFSITE_S3_ACCESS_KEY, OFFSITE_S3_SECRET_KEY in $CONF"
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || die "OFFSITE_KEEP_DAYS must be a whole number of days (0 disables pruning), got '$KEEP_DAYS'"
[[ "$VERIFY_MAX_AGE_MIN" =~ ^[0-9]+$ ]] || die "OFFSITE_VERIFY_MAX_AGE_MIN must be a whole number of minutes, got '$VERIFY_MAX_AGE_MIN'"
umask 077
mkdir -p "$GNUPGHOME"; chmod 700 "$GNUPGHOME"
if [ -n "${OFFSITE_GPG_RECIPIENT:-}" ]; then
  gpg --batch --list-keys "$OFFSITE_GPG_RECIPIENT" >/dev/null 2>&1 \
    || die "no public key for OFFSITE_GPG_RECIPIENT=$OFFSITE_GPG_RECIPIENT in $GNUPGHOME (gpg --import it)"
elif [ -n "${OFFSITE_PASSPHRASE_FILE:-}" ]; then
  [ -s "$OFFSITE_PASSPHRASE_FILE" ] || die "OFFSITE_PASSPHRASE_FILE $OFFSITE_PASSPHRASE_FILE is missing or empty"
  [ "$(( 0$(stat -c %a "$OFFSITE_PASSPHRASE_FILE") & 077 ))" = 0 ] || die "$OFFSITE_PASSPHRASE_FILE must not be readable by group/others (chmod 600)"
else
  die "refusing to upload unencrypted: set OFFSITE_GPG_RECIPIENT (public key, recommended) or OFFSITE_PASSPHRASE_FILE"
fi

# S3 access goes through s3.ts (own SigV4 signing; credentials come from the environment, never argv).
export OFFSITE_S3_ENDPOINT="$ENDPOINT" OFFSITE_S3_BUCKET="$BUCKET" OFFSITE_S3_REGION="$REGION" OFFSITE_S3_ACCESS_KEY="$AK" OFFSITE_S3_SECRET_KEY="$SK"
BUN="${BUN:-$(command -v bun || echo /root/.bun/bin/bun)}"
s3() { "$BUN" "$(dirname "$0")/s3.ts" "$@"; }
# A transient network or DNS error (EAI_AGAIN happened once) should cost a retry, not an alert: try an upload three times.
retry() {
  local n=0
  until "$@"; do
    n=$((n + 1)); [ "$n" -lt 3 ] || return 1
    sleep $((n * ${OFFSITE_RETRY_SECONDS:-15}))
  done
}
put() { # put FILE KEY: upload, then verify the stored size
  local got; retry s3 put "$PREFIX$2" "$1" || die "upload of $2 failed"
  got="$(s3 size "$PREFIX$2")" || die "could not stat $2 after upload"
  [ "$got" = "$(stat -c %s "$1")" ] || die "verification failed for $2: stored size ${got:-none} != local $(stat -c %s "$1")"
}
encrypt() { # encrypt IN OUT
  if [ -n "${OFFSITE_GPG_RECIPIENT:-}" ]; then
    gpg --batch --yes --quiet --trust-model always -z 0 -r "$OFFSITE_GPG_RECIPIENT" -o "$2" --encrypt "$1"
  else
    gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$OFFSITE_PASSPHRASE_FILE" --cipher-algo AES256 -z 0 -o "$2" --symmetric "$1"
  fi
}
# Key files from ~/.sealcove that exist, into the global `files`; shared by the upload and the verify so both agree on the set.
secret_files() {
  local names="${OFFSITE_SECRET_FILES:-prod-v2.env verifier.key webhook.key worker/wallet.key worker/recovery.code}"
  files=(); for f in $names; do [ -f "$STATE_DIR/$f" ] && files+=("$f"); done
  [ "${#files[@]}" -gt 0 ] || die "OFFSITE_INCLUDE_SECRETS=1 but none of $names exists in $STATE_DIR"
}
# Stored keys (prefix stripped) under DIR whose name matches RE, oldest first (names embed a fixed-width UTC stamp).
list_keys() { # list_keys DIR RE
  local raw k; raw="$(s3 list "$PREFIX$1/")" || return 1
  while IFS= read -r k; do
    k="${k#"$PREFIX"}"
    if [[ "$k" =~ $2 ]]; then echo "$k"; fi
  done <<<"$raw" | sort
}
stamp_epoch() { # the UTC time in an object name as unix seconds
  [[ "$1" =~ ([0-9]{8})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]] || die "no timestamp in $1"
  date -u -d "${BASH_REMATCH[1]} ${BASH_REMATCH[2]}:${BASH_REMATCH[3]}:${BASH_REMATCH[4]}" +%s
}
age_min() { echo $(( ($(date -u +%s) - $(stamp_epoch "$1")) / 60 )); }
human_age() { local m="$1"; if [ "$m" -ge 2880 ]; then echo "$((m / 1440))d"; elif [ "$m" -ge 120 ]; then echo "$((m / 60))h"; else echo "${m}m"; fi; }

# Deletes the stored objects of DIR matching RE beyond the newest MIN_KEEP and, when DAYS is set, older than DAYS.
# Silent failure modes are avoided: an unlistable or empty listing deletes nothing.
prune_group() { # prune_group DIR RE MIN_KEEP DAYS
  local keys k i cutoff=0 arr=()
  keys="$(list_keys "$1" "$2")" || { echo "prune: could not list $1/, nothing deleted" >&2; return 1; }
  [ -n "$keys" ] || return 0
  mapfile -t arr <<<"$keys"
  [ -z "$4" ] || cutoff=$(( $(date -u +%s) - $4 * 86400 ))
  for ((i = 0; i < ${#arr[@]} - $3; i++)); do
    k="${arr[i]}"
    if [ -n "$4" ] && [ "$(stamp_epoch "$k")" -ge "$cutoff" ]; then continue; fi
    if [ "${DRY_RUN:-0}" = 1 ]; then echo "would delete $k"
    elif s3 delete "$PREFIX$k"; then echo "deleted $k"
    else echo "prune: could not delete $k" >&2; return 1; fi
  done
}
prune_all() {
  local rc=0
  if [ "$KEEP_DAYS" = 0 ]; then echo "pruning disabled (OFFSITE_KEEP_DAYS=0)"; return 0; fi
  prune_group db "$DB_RE" 3 "$KEEP_DAYS" || rc=1
  prune_group secrets "$SEC_RE" 3 "$KEEP_DAYS" || rc=1
  prune_group source "$SRC_RE" 5 "" || rc=1
  return $rc
}

case "${1:-run}" in
  --list) s3 list "$PREFIX" | sed "s#^$PREFIX##"; exit 0 ;;
  --get) [ $# = 3 ] || die "usage: --get KEY OUT"; s3 get "$PREFIX$2" "$3" && echo "saved $3"; exit 0 ;;
esac

TMP="$(mktemp -d "${TMPDIR:-/tmp}/offsite.XXXXXX")"
trap 'rm -rf "$TMP"; gpgconf --kill gpg-agent >/dev/null 2>&1 || true' EXIT
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

if [ "${1:-run}" = --check ]; then
  echo "probe $STAMP" > "$TMP/probe.txt"; encrypt "$TMP/probe.txt" "$TMP/probe.gpg"
  put "$TMP/probe.gpg" "probe/probe-$STAMP.gpg"
  s3 delete "${PREFIX}probe/probe-$STAMP.gpg" || die "probe uploaded but could not be deleted: the key needs delete permission"
  [ -z "$(s3 size "${PREFIX}probe/probe-$STAMP.gpg")" ] || die "probe still present after delete"
  ls "$BACKUP_DIR"/sealcove-*.db.gz >/dev/null 2>&1 || echo "warning: no local backup in $BACKUP_DIR yet (backup-db.sh)" >&2
  echo "ok: encrypted upload, size verification and delete all work against $ENDPOINT/$BUCKET"
  exit 0
fi

# Decrypts with whatever this host holds: the passphrase file, or (recipient mode) a private key in the gpg home if there is one.
can_decrypt() { [ -z "${OFFSITE_GPG_RECIPIENT:-}" ] || gpg --batch --list-secret-keys "$OFFSITE_GPG_RECIPIENT" >/dev/null 2>&1; }
decrypt() { # decrypt IN OUT
  if [ -n "${OFFSITE_GPG_RECIPIENT:-}" ]; then
    gpg --batch --yes --quiet --pinentry-mode loopback --passphrase '' -o "$2" -d "$1" 2>/dev/null
  else
    gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$OFFSITE_PASSPHRASE_FILE" -o "$2" -d "$1" 2>/dev/null
  fi
}
fetch() { # fetch KEY OUT: download one stored object and make sure something arrived
  s3 get "$PREFIX$1" "$2" || die "download of $1 failed"
  [ -s "$2" ] || die "$1 downloaded empty"
}
header_ok() { # does the file start with a gpg encrypted-data packet chain?
  local p; p="$(gpg --batch --list-packets "$1" 2>&1 || true)"
  grep -qE '^:(pubkey enc|symkey enc|encrypted data) packet:' <<<"$p"
}
# newest_object DIR RE: sets `key` and `age` (minutes) of the newest matching object, failing when there is none.
newest_object() {
  local keys; keys="$(list_keys "$1" "$2")" || die "could not list $PREFIX$1/"
  key="$(tail -n 1 <<<"$keys")"
  [ -n "$key" ] || die "no $1 object stored under $PREFIX$1/"
  age="$(age_min "$key")"
}

verify() {
  local key age full=1 summary dbkey dbage dbsize secsum="" tasks milestones n members want
  command -v sqlite3 >/dev/null || die "sqlite3 is required for --verify"
  can_decrypt || full=0

  newest_object db "$DB_RE"; dbkey="$key"; dbage="$age"
  [ "$dbage" -le "$VERIFY_MAX_AGE_MIN" ] \
    || die "newest database object $dbkey is $(human_age "$dbage") old (limit ${VERIFY_MAX_AGE_MIN}m): uploads have stopped"
  fetch "$dbkey" "$TMP/db.gpg"; dbsize="$(stat -c %s "$TMP/db.gpg")"
  if [ "$full" = 1 ]; then
    decrypt "$TMP/db.gpg" "$TMP/db.gz" || die "cannot decrypt $dbkey with the configured key"
    gzip -dc "$TMP/db.gz" > "$TMP/restored.db" 2>/dev/null || die "$dbkey does not hold valid gzip data after decryption"
    [ "$(sqlite3 "$TMP/restored.db" 'pragma integrity_check;' 2>&1 || true)" = ok ] || die "restored $dbkey fails sqlite integrity_check"
    n="$(sqlite3 "$TMP/restored.db" "select count(*) from sqlite_master where type='table' and name in ('tasks','milestones');")"
    [ "$n" = 2 ] || die "restored $dbkey lacks the tasks and milestones tables"
    tasks="$(sqlite3 "$TMP/restored.db" 'select count(*) from tasks;')"
    milestones="$(sqlite3 "$TMP/restored.db" 'select count(*) from milestones;')"
    summary="$dbkey (age $(human_age "$dbage"), $dbsize bytes, integrity ok, tasks=$tasks milestones=$milestones)"
  else
    header_ok "$TMP/db.gpg" || die "$dbkey does not start with a valid gpg packet"
    summary="$dbkey (age $(human_age "$dbage"), $dbsize bytes, gpg header ok)"
  fi

  if [ "${OFFSITE_INCLUDE_SECRETS:-0}" = 1 ]; then
    secret_files
    newest_object secrets "$SEC_RE"
    fetch "$key" "$TMP/sec.gpg"
    if [ "$full" = 1 ]; then
      decrypt "$TMP/sec.gpg" "$TMP/sec.tgz" || die "cannot decrypt $key with the configured key"
      members="$(tar -tzf "$TMP/sec.tgz" 2>&1)" || die "$key does not hold a valid tar archive after decryption"
      members="$(sed 's#^\./##' <<<"$members" | sort)"; want="$(printf '%s\n' "${files[@]}" | sort)"
      [ "$members" = "$want" ] || die "$key holds [$(tr '\n' ' ' <<<"$members")] but the configured key files are [$(tr '\n' ' ' <<<"$want")]"
      secsum="; $key (age $(human_age "$age"), $(stat -c %s "$TMP/sec.gpg") bytes, members ${files[*]})"
    else
      header_ok "$TMP/sec.gpg" || die "$key does not start with a valid gpg packet"
      secsum="; $key (age $(human_age "$age"), $(stat -c %s "$TMP/sec.gpg") bytes, gpg header ok)"
    fi
  fi

  if [ "$full" = 1 ]; then summary="verify ok: $summary$secsum"
  else summary="verify ok, decryption NOT verified (no private key for $OFFSITE_GPG_RECIPIENT on this host; checked existence, size, age and gpg header only): $summary$secsum"; fi
  echo "$summary"
  echo "$summary" > "$STATE_DIR/.offsite-verified"
}
case "${1:-run}" in
  --verify) verify; exit 0 ;;
  --prune-dry-run) DRY_RUN=1 prune_all; exit $? ;;
esac
[ "${1:-run}" = run ] || die "unknown option $1"

latest="$(ls -1t "$BACKUP_DIR"/sealcove-*.db.gz 2>/dev/null | head -1 || true)"
[ -n "$latest" ] || die "no database backup in $BACKUP_DIR (run backup-db.sh first)"
name="$(basename "$latest")"
if [ "$(cat "$STATE_DIR/.offsite-last" 2>/dev/null || true)" != "$name" ]; then
  encrypt "$latest" "$TMP/db.gpg"; put "$TMP/db.gpg" "db/$name.gpg"
  echo "$name" > "$STATE_DIR/.offsite-last"
  echo "uploaded db/$name.gpg ($(stat -c %s "$TMP/db.gpg") bytes)"
else
  echo "database backup $name already uploaded"
fi

if [ "${OFFSITE_INCLUDE_SECRETS:-0}" = 1 ]; then
  secret_files
  h="$(cd "$STATE_DIR" && sha256sum "${files[@]}" | sha256sum | cut -d' ' -f1)"
  if [ "$h" != "$(cat "$STATE_DIR/.offsite-secrets" 2>/dev/null || true)" ]; then
    tar -C "$STATE_DIR" -czf "$TMP/secrets.tgz" "${files[@]}"; encrypt "$TMP/secrets.tgz" "$TMP/secrets.gpg"
    put "$TMP/secrets.gpg" "secrets/secrets-$STAMP.tgz.gpg"; echo "$h" > "$STATE_DIR/.offsite-secrets"
    echo "uploaded secrets/secrets-$STAMP.tgz.gpg (${files[*]})"
  fi
fi

if [ -n "${OFFSITE_SOURCE_REPO:-}" ]; then
  h="$(git -C "$OFFSITE_SOURCE_REPO" for-each-ref | sha256sum | cut -d' ' -f1)"
  if [ "$h" != "$(cat "$STATE_DIR/.offsite-source" 2>/dev/null || true)" ]; then
    git -C "$OFFSITE_SOURCE_REPO" bundle create "$TMP/src.bundle" --all >/dev/null 2>&1 || die "git bundle of $OFFSITE_SOURCE_REPO failed"
    encrypt "$TMP/src.bundle" "$TMP/src.gpg"; put "$TMP/src.gpg" "source/sealcove-$STAMP.bundle.gpg"
    echo "$h" > "$STATE_DIR/.offsite-source"; echo "uploaded source/sealcove-$STAMP.bundle.gpg"
  fi
fi
touch "$STATE_DIR/.offsite-ok"
# after the marker: a pruning problem (e.g. the key may not delete) alerts via the exit status but must not mask a good upload
prune_all
