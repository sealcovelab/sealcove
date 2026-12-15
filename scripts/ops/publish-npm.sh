#!/usr/bin/env bash
# Publishes @sealcove/core, @sealcove/sdk and @sealcove/mcp (in that order) to npm.
# Usage: scripts/ops/publish-npm.sh [--dry-run|--publish] [REV]
#   --dry-run (default)  builds, packs and checks everything, prints the file lists and runs `npm publish --dry-run`.
#                        Nothing is uploaded and no token is read. Gates that only matter for a real publish (dirty tree,
#                        REV, NPM_TOKEN) are reported as "would refuse" instead of failing.
#   --publish REV        REV (a tag or a commit) is required, must resolve to the checked-out HEAD, and the tree must be clean.
#
# Refuses (exit 1) when: the three versions differ; a version is already on the registry (`npm view`); a tarball holds
# anything but package.json, README.md, LICENSE and dist/ (so no src, tests, .env or keys), contains a private-key block or an
# npm token, keeps a `workspace:` range or install scripts, or is larger than the limits below. Real publish also refuses on
# a dirty tree, a REV that is not HEAD, or a missing NPM_TOKEN.
#
# Token: NPM_TOKEN from the environment ONLY (never an argument, never printed). The npmrc used for npm is a mode-600 temp file
# that is deleted on exit; it holds the line `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`, which npm expands itself, so the
# token value is not even written into that file. Dry-run writes no auth line. ~/.npmrc is never read (NPM_CONFIG_USERCONFIG points at the temp file).
# Use an automation (or granular, publish-scoped) token: there is no OTP prompt.
#
# npm provenance is NOT used: it needs a supported CI (GitHub Actions / GitLab) OIDC identity, and this runs from an operator
# shell. If publishing moves to CI, add `--provenance` to the publish call and `id-token: write` to the workflow.
set -Eeuo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
PKGS=(core sdk mcp)
REGISTRY="https://registry.npmjs.org/"
MAX_TARBALL_BYTES=$((512 * 1024))
MAX_UNPACKED_BYTES=$((3 * 1024 * 1024))

MODE=dry; REV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) MODE=dry ;;
    --publish) MODE=publish ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$REV" ] || { echo "only one REV" >&2; exit 2; }; REV="$1" ;;
  esac
  shift
done

die() { echo "REFUSED: $*" >&2; exit 1; }
# a gate that only a real publish enforces
gate() { if [ "$MODE" = publish ]; then die "$*"; else echo "would refuse --publish: $*"; fi; }

TMP="$(mktemp -d -t sealcove-publish-XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
NPMRC="$TMP/npmrc"
( umask 077; printf 'registry=%s\n' "$REGISTRY" > "$NPMRC" )
chmod 600 "$NPMRC"
if [ "$MODE" = publish ]; then
  [ -n "${NPM_TOKEN:-}" ] || die "NPM_TOKEN is not set (it is read from the environment only)"
  # single quotes on purpose: npm substitutes ${NPM_TOKEN} itself
  # shellcheck disable=SC2016
  printf '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n' >> "$NPMRC"
else
  [ -z "${NPM_TOKEN:-}" ] || echo "dry-run: NPM_TOKEN is set but not used"
fi
export NPM_CONFIG_USERCONFIG="$NPMRC" NPM_CONFIG_GLOBALCONFIG=/dev/null
npmq() { npm "$@"; } # config comes from NPM_CONFIG_USERCONFIG above

echo "mode: $MODE"

# ---- git
HEAD_SHA="$(git -C "$SRC" rev-parse HEAD)"
if [ -n "$(git -C "$SRC" status --porcelain)" ]; then gate "git working tree is not clean"; else echo "git: clean"; fi
if [ -z "$REV" ]; then
  gate "no REV given: pass the tag or commit you mean to publish"
  echo "git: HEAD ${HEAD_SHA:0:12}"
else
  REV_SHA="$(git -C "$SRC" rev-parse --verify --quiet "$REV^{commit}")" || die "REV '$REV' does not resolve to a commit"
  [ "$REV_SHA" = "$HEAD_SHA" ] || gate "REV '$REV' (${REV_SHA:0:12}) is not the checked-out HEAD (${HEAD_SHA:0:12})"
  echo "git: REV '$REV' = ${REV_SHA:0:12}, HEAD ${HEAD_SHA:0:12}"
fi

# ---- versions
declare -A NAME VERSION
for p in "${PKGS[@]}"; do
  NAME[$p]="$(jq -r .name "$SRC/packages/$p/package.json")"
  VERSION[$p]="$(jq -r .version "$SRC/packages/$p/package.json")"
done
V="${VERSION[core]}"
for p in "${PKGS[@]}"; do [ "${VERSION[$p]}" = "$V" ] || die "versions differ: ${NAME[$p]} is ${VERSION[$p]}, @sealcove/core is $V"; done
echo "versions: all $V"

# ---- registry: a missing package or version is the only acceptable answer
for p in "${PKGS[@]}"; do
  if out="$(npmq view "${NAME[$p]}@$V" version 2>&1)"; then
    [ -z "$out" ] || die "${NAME[$p]}@$V is already on the registry"
  else
    grep -q 'E404' <<<"$out" || die "cannot query the registry for ${NAME[$p]}@$V: $(head -c 300 <<<"$out")"
  fi
  echo "registry: ${NAME[$p]}@$V not published yet"
done

# ---- build + pack
OUT="$TMP/tarballs"
"$SRC/scripts/ops/pack-npm.sh" --out "$OUT" >/dev/null

# ---- inspect every tarball
for p in "${PKGS[@]}"; do
  tgz="$OUT/sealcove-$p-$V.tgz"
  [ -f "$tgz" ] || die "expected tarball $tgz"
  size="$(stat -c %s "$tgz")"
  [ "$size" -le "$MAX_TARBALL_BYTES" ] || die "$tgz is $size bytes (limit $MAX_TARBALL_BYTES)"
  echo "== ${NAME[$p]}@$V  ($size bytes)"
  tar -tvzf "$tgz" | awk '{printf "  %9d  %s\n", $3, $6}'
  # allowlist: anything else (src/, test/, .env, keys, maps, lockfiles) is a refusal
  bad="$(tar -tzf "$tgz" | grep -vE '^package/(package\.json|README\.md|LICENSE|CHANGELOG\.md|dist/[A-Za-z0-9._-]+)$' || true)"
  [ -z "$bad" ] || die "$tgz contains files outside package.json/README/LICENSE/dist: $bad"
  bad="$(tar -tzf "$tgz" | grep -E '\.(env|key|pem|db|map|sqlite)$|(^|/)\.|(^|/)(src|test|tests|node_modules)/' || true)"
  [ -z "$bad" ] || die "$tgz contains forbidden files: $bad"
  x="$TMP/x-$p"; mkdir "$x"; tar -xzf "$tgz" -C "$x"
  unpacked="$(du -sb "$x" | cut -f1)"
  [ "$unpacked" -le "$MAX_UNPACKED_BYTES" ] || die "$tgz unpacks to $unpacked bytes (limit $MAX_UNPACKED_BYTES)"
  if grep -rIlE -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' -e 'npm_[A-Za-z0-9]{36}' "$x" >/dev/null; then die "$tgz contains a private key block or an npm token"; fi
  if grep -rIl -e '/root/' -e "$SRC" "$x" >/dev/null; then die "$tgz contains a local filesystem path"; fi
  jq -e --arg n "${NAME[$p]}" --arg v "$V" '
    .name == $n and .version == $v and .license == "MIT" and (.scripts == null)
    and (([.dependencies // {} | to_entries[] | select(.value | test("workspace:|file:|link:"))] | length) == 0)
    and (.dependencies // {} | with_entries(select(.key | startswith("@sealcove/"))) | all(.[]; . == $v))
    and .publishConfig.access == "public"' "$x/package/package.json" >/dev/null \
    || die "${NAME[$p]}: staged package.json failed the metadata check (name/version/license/scripts/workspace ranges)"
done
if [ -n "$(jq -r '.bin // empty' "$TMP/x-mcp/package/package.json")" ]; then
  [ "$(head -n1 "$TMP/x-mcp/package/dist/index.js")" = "#!/usr/bin/env node" ] || die "mcp bin lost its node shebang"
  [ -x "$TMP/x-mcp/package/dist/index.js" ] || die "mcp bin is not executable"
fi
echo "tarball checks: ok"

# ---- publish (or rehearse)
if [ "$MODE" = dry ]; then
  for p in "${PKGS[@]}"; do
    echo "== npm publish --dry-run ${NAME[$p]}@$V"
    npmq publish "$OUT/sealcove-$p-$V.tgz" --dry-run --access public --ignore-scripts
  done
  echo "dry-run ok: nothing was published. Real run: NPM_TOKEN=… scripts/ops/publish-npm.sh --publish <tag-or-commit>"
  exit 0
fi

DONE=()
for p in "${PKGS[@]}"; do
  echo "== npm publish ${NAME[$p]}@$V"
  if ! npmq publish "$OUT/sealcove-$p-$V.tgz" --access public --ignore-scripts; then
    echo "publish of ${NAME[$p]}@$V FAILED; already published: ${DONE[*]:-nothing}. Fix and publish the rest by hand (versions cannot be reused)." >&2
    exit 1
  fi
  DONE+=("${NAME[$p]}@$V")
done
for p in "${PKGS[@]}"; do npmq view "${NAME[$p]}@$V" version >/dev/null && echo "on registry: ${NAME[$p]}@$V"; done
