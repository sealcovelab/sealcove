#!/usr/bin/env bash
# Encrypted off-box backups to any S3-compatible bucket (Cloudflare R2, AWS S3, Backblaze B2, Wasabi, MinIO).
# Uploads, always encrypted with gpg and verified by size after upload:
#   db/sealcove-<stamp>.db.gz.gpg        the newest local database backup (made hourly by backup-db.sh)
#   secrets/secrets-<stamp>.tgz.gpg      key/env files from ~/.sealcove, only when OFFSITE_INCLUDE_SECRETS=1 and they changed
#   source/sealcove-<stamp>.bundle.gpg   a git bundle of OFFSITE_SOURCE_REPO (all branches and tags), when it changed
# On success it touches ~/.sealcove/.offsite-ok, which the watchdog (watch.sh) uses to alarm when uploads stop.
#
# Usage: offsite-backup.sh              upload what is new
#        offsite-backup.sh --check      validate config end to end with a small probe object (uploaded, verified, deleted)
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
export GNUPGHOME="${GNUPGHOME:-$STATE_DIR/gnupg}"

[ -n "$ENDPOINT" ] && [ -n "$BUCKET" ] && [ -n "$AK" ] && [ -n "$SK" ] \
  || die "not configured: set OFFSITE_S3_ENDPOINT, OFFSITE_S3_BUCKET, OFFSITE_S3_ACCESS_KEY, OFFSITE_S3_SECRET_KEY in $CONF"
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
put() { # put FILE KEY: upload, then verify the stored size
  local got; s3 put "$PREFIX$2" "$1" || die "upload of $2 failed"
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
  files=(); for f in ${OFFSITE_SECRET_FILES:-prod-v2.env verifier.key}; do [ -f "$STATE_DIR/$f" ] && files+=("$f"); done
  [ "${#files[@]}" -gt 0 ] || die "OFFSITE_INCLUDE_SECRETS=1 but none of ${OFFSITE_SECRET_FILES:-prod-v2.env verifier.key} exists in $STATE_DIR"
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
