#!/usr/bin/env bash
# Points the public site (and the docs lines that quote the current escrow) at a newly deployed escrow.
# Part of the v2 -> v2.1 cutover, docs/UPGRADE-v2.1.md section 6. Run it on the escrow-v2.1 branch after deploy-mainnet.sh and BEFORE the release,
# then run scripts/dev/bump-assets.sh (topics.json is regenerated, so the ?v= asset token must change) and commit before scripts/ops/release.sh.
#
# Usage:
#   scripts/ops/cutover-site.sh [--dry-run] [--rpc URL] [--arbiter 0x..] [--verifier 0x..] [--root DIR] <newEscrow> <deployBlock>
#
#   <newEscrow>     checksummed address printed by scripts/ops/deploy-mainnet.sh (checked with `cast to-check-sum-address`)
#   <deployBlock>   block of the deployment (the "block" the deploy script printed, = ESCROW_FROM_BLOCK in the env file)
#   --dry-run       change nothing in the working tree: apply to a temporary copy, run the checks, print what would change
#   --rpc URL       read owner()/arbiter()/verifier() of the new escrow from the chain; refuses owner == arbiter and fills in the
#                   arbiter and verifier addresses the escrow page names (without it, pass --arbiter/--verifier if they changed)
#   --arbiter/--verifier   addresses to print on docs/escrow.html in place of the old ones (default: unchanged)
#   --root DIR      a tree with site/, docs/ and README.md to work on instead of this repository (used by rehearse-cutover.sh)
#
# What it rewrites (literal, exact-case strings only; anything else that looks like the old address aborts the run):
#   site/**          old address (links, data-copy, text, aria labels), its ellipsized form 0x7018…C36b, "block <old block>"
#   docs/*.md, README.md   only lines that carry the marker  cutover:current  (the escrow "in use" lines)
#   site/docs/escrow.html  the marker <!-- cutover:previous-escrow --> becomes a paragraph about the old escrow (that is the only
#                          place that keeps the old address, as history)
# It then regenerates site/assets/topics.json and runs scripts/dev/site.test.ts on the result. All edits are made on a temporary
# copy first; the working tree is only touched when everything passed. Re-running after a successful cutover refuses (the old address
# is gone from site/index.html).
#
# The "old" escrow defaults to v2 (0x7018bD70..., block 137736816). Override for a later cutover:
#   CUTOVER_OLD_ESCROW=0x... CUTOVER_OLD_BLOCK=N CUTOVER_OLD_ARBITER=0x... CUTOVER_OLD_VERIFIER=0x...
# CUTOVER_SKIP_BLOCK_ORDER=1 accepts a deploy block below the old one (only for rehearsals on a local chain with low block numbers).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"

OLD_ESCROW="${CUTOVER_OLD_ESCROW:-0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b}"
OLD_BLOCK="${CUTOVER_OLD_BLOCK:-137736816}"
OLD_ARBITER="${CUTOVER_OLD_ARBITER:-0xA6C3B189987529Ca52272a4C1a76aF19319E3022}"
OLD_VERIFIER="${CUTOVER_OLD_VERIFIER:-0x7902Db0E94C2DD1E495acD1CCA96D9512F35b4C0}"

die() { echo "cutover-site: $*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//' >&2; exit 2; }

DRY=0; RPC=""; NEW_ARBITER=""; NEW_VERIFIER=""; ROOT="$REPO"; POS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --rpc) RPC="${2:?--rpc needs a URL}"; shift ;;
    --arbiter) NEW_ARBITER="${2:?--arbiter needs an address}"; shift ;;
    --verifier) NEW_VERIFIER="${2:?--verifier needs an address}"; shift ;;
    --root) ROOT="$(cd "${2:?--root needs a directory}" && pwd)"; shift ;;
    -h|--help) usage ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) POS+=("$1") ;;
  esac
  shift
done
[ "${#POS[@]}" -eq 2 ] || usage
NEW_INPUT="${POS[0]}"; NEW_BLOCK="${POS[1]}"

command -v cast >/dev/null || die "cast (foundry) is required to validate the address"
command -v bun >/dev/null || die "bun is required to run the site tests"
NEW_ESCROW="$(cast to-check-sum-address "$NEW_INPUT" 2>/dev/null)" || die "'$NEW_INPUT' is not an address"
[[ "$NEW_INPUT" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "'$NEW_INPUT' is not a 0x + 40 hex digit address"
[ "$NEW_INPUT" = "$NEW_ESCROW" ] || die "address is not in checksummed form; the checksummed address is $NEW_ESCROW (copy it from the deploy script output)"
[[ "$NEW_BLOCK" =~ ^[1-9][0-9]*$ ]] || die "deploy block '$NEW_BLOCK' is not a positive integer"
[ "$NEW_ESCROW" != "$OLD_ESCROW" ] || die "the new escrow is the old one ($OLD_ESCROW)"
[ "$NEW_BLOCK" -ge "$OLD_BLOCK" ] || [ "${CUTOVER_SKIP_BLOCK_ORDER:-0}" = 1 ] || die "deploy block $NEW_BLOCK is before the old escrow's block $OLD_BLOCK"
lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
for a in "$NEW_ARBITER" "$NEW_VERIFIER"; do [ -z "$a" ] || [ "$(cast to-check-sum-address "$a" 2>/dev/null || true)" = "$a" ] || die "--arbiter/--verifier must be checksummed addresses ('$a')"; done

[ -f "$ROOT/site/index.html" ] && [ -d "$ROOT/docs" ] && [ -f "$ROOT/README.md" ] || die "$ROOT has no site/, docs/ and README.md"
# idempotency: the landing page is the canonical place of the current escrow
grep -qF "$OLD_ESCROW" "$ROOT/site/index.html" || {
  if grep -qF "$NEW_ESCROW" "$ROOT/site/index.html"; then die "already cut over: site/index.html names $NEW_ESCROW and no longer names the old escrow $OLD_ESCROW. Nothing to do."; fi
  die "site/index.html does not contain the old escrow $OLD_ESCROW (set CUTOVER_OLD_ESCROW if the site names a different one). Refusing."
}
grep -qF "Deployed at block $OLD_BLOCK" "$ROOT/site/index.html" || die "site/index.html has no 'Deployed at block $OLD_BLOCK' (set CUTOVER_OLD_BLOCK). Refusing."

if [ -n "$RPC" ]; then
  [ "$(cast chain-id --rpc-url "$RPC")" = "4663" ] || die "--rpc is not chain 4663"
  code="$(cast code "$NEW_ESCROW" --rpc-url "$RPC")"; [ "$code" != "0x" ] || die "no contract at $NEW_ESCROW on that RPC"
  onchain() { cast call "$NEW_ESCROW" "$1" --rpc-url "$RPC" | cut -d' ' -f1; }
  C_OWNER="$(cast to-check-sum-address "$(onchain 'owner()(address)')")"
  C_ARBITER="$(cast to-check-sum-address "$(onchain 'arbiter()(address)')")"
  C_VERIFIER="$(cast to-check-sum-address "$(onchain 'verifier()(address)')")"
  [ "$(lower "$C_OWNER")" != "$(lower "$C_ARBITER")" ] || die "on chain owner() == arbiter() ($C_OWNER): this is not a v2.1 escrow or it was deployed wrongly"
  [ "$(cast call "$NEW_ESCROW" 'cap()(uint256)' --rpc-url "$RPC" | cut -d' ' -f1)" = "50000000" ] || die "on chain cap() is not 50 USDG"
  [ "$(lower "$C_VERIFIER")" != "0x0000000000000000000000000000000000000000" ] || die "on chain verifier() is the zero address; the site documents auto-release"
  [ -z "$NEW_ARBITER" ] || [ "$NEW_ARBITER" = "$C_ARBITER" ] || die "--arbiter $NEW_ARBITER differs from the chain ($C_ARBITER)"
  [ -z "$NEW_VERIFIER" ] || [ "$NEW_VERIFIER" = "$C_VERIFIER" ] || die "--verifier $NEW_VERIFIER differs from the chain ($C_VERIFIER)"
  NEW_ARBITER="$C_ARBITER"; NEW_VERIFIER="$C_VERIFIER"
  echo "chain: owner $C_OWNER  arbiter $C_ARBITER  verifier $C_VERIFIER  (owner != arbiter, cap 50 USDG)"
fi

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/before" "$WORK/new"
for p in site docs README.md; do cp -a "$ROOT/$p" "$WORK/before/$p"; cp -a "$ROOT/$p" "$WORK/new/$p"; done
SITE="$WORK/new/site"

esc_old_short="${OLD_ESCROW:0:6}…${OLD_ESCROW: -4}"; new_short="${NEW_ESCROW:0:6}…${NEW_ESCROW: -4}"
esc_old_ascii="${OLD_ESCROW:0:6}...${OLD_ESCROW: -4}"; new_ascii="${NEW_ESCROW:0:6}...${NEW_ESCROW: -4}"

# 1. refuse anything that looks like the old address but is not one of the forms this script swaps (other casing, other ellipsis)
bad=""
while IFS= read -r f; do
  while IFS= read -r hit; do
    case "$hit" in
      "$OLD_ESCROW"|"$esc_old_short"|"$esc_old_ascii") ;;
      *) bad+="${f#"$SITE/"}: $hit"$'\n' ;;
    esac
  done < <(grep -ohiE "${OLD_ESCROW:0:6}[0-9A-Za-z.…]{0,60}" "$f" || true)
done < <(grep -rliF "${OLD_ESCROW:0:6}" "$SITE" --include='*.html' --include='*.js' --include='*.xml' --include='*.txt' || true)
[ -z "$bad" ] || die $'site has forms of the old address this script does not swap (fix the page, then re-run):\n'"$bad"

# 2. swap in site/
changed=()
while IFS= read -r f; do
  [ "$(basename "$f")" = "topics.json" ] && continue
  sed -i -e "s/$OLD_ESCROW/$NEW_ESCROW/g" -e "s/$esc_old_short/$new_short/g" -e "s/$esc_old_ascii/$new_ascii/g" \
         -e "s/\([Bb]lock \)$OLD_BLOCK\b/\1$NEW_BLOCK/g" "$f"
  changed+=("${f#"$WORK/new/"}")
done < <(grep -rlE "$OLD_ESCROW|$esc_old_short|$esc_old_ascii|[Bb]lock $OLD_BLOCK\b" "$SITE" --include='*.html' --include='*.js' --include='*.xml' --include='*.txt' || true)
if [ -n "$NEW_ARBITER" ] && [ "$NEW_ARBITER" != "$OLD_ARBITER" ]; then sed -i "s/$OLD_ARBITER/$NEW_ARBITER/g" "$SITE/docs/escrow.html"; fi
if [ -n "$NEW_VERIFIER" ] && [ "$NEW_VERIFIER" != "$OLD_VERIFIER" ]; then sed -i "s/$OLD_VERIFIER/$NEW_VERIFIER/g" "$SITE/docs/escrow.html"; fi

# 3. the previous escrow stays on the escrow page as history
MARK='<!-- cutover:previous-escrow -->'
grep -qF "$MARK" "$SITE/docs/escrow.html" || die "site/docs/escrow.html has no '$MARK' marker"
PREV="<p>The previous escrow, <a href=\"https://robinhoodchain.blockscout.com/address/$OLD_ESCROW\">$OLD_ESCROW</a> (deployed at block $OLD_BLOCK), is replaced by the escrow above and is not used by the current stack. Its contract is immutable and stays on chain: agreements locked there settle on chain without SeaLCove (<code>claim</code>, <code>refund</code>, <code>returnToPayer</code>, <code>expireDispute</code> or an arbiter ruling) and are not shown by the current app. In that version the owner and the arbiter are the same wallet and a dispute that nobody rules on within 14 days refunds the payer in full; the current escrow splits it 50/50.</p>"
PREV_ESC="$(printf '%s' "$PREV" | sed -e 's/[\/&]/\\&/g')"
sed -i "s/$MARK/$PREV_ESC/" "$SITE/docs/escrow.html"

# 3b. docs lines that quote the current escrow (marker: cutover:current)
docs_changed=()
while IFS= read -r f; do
  sed -i "/cutover:current/{s/$OLD_ESCROW/$NEW_ESCROW/g;s/$esc_old_short/$new_short/g;s/$esc_old_ascii/$new_ascii/g;s/block $OLD_BLOCK\b/block $NEW_BLOCK/g}" "$f"
  docs_changed+=("${f#"$WORK/new/"}")
done < <(grep -rlF 'cutover:current' "$WORK/new/docs" "$WORK/new/README.md" --include='*.md' || true)

# 4. the old address may now only remain as history on the escrow page; the new one must be where the site names it
left="$(grep -rlF "$OLD_ESCROW" "$SITE" --include='*.html' --include='*.js' | sed "s#^$SITE/##" | sort | tr '\n' ' ')"
[ "$left" = "docs/escrow.html " ] || die "old address still present in: ${left:-nothing but expected 'docs/escrow.html'}"
[ "$(grep -oF "$OLD_ESCROW" "$SITE/docs/escrow.html" | wc -l | tr -d ' ')" = "2" ] || die "docs/escrow.html should mention the old address exactly twice (link target and text) as history"
grep -qF "Deployed at block $NEW_BLOCK" "$SITE/index.html" || die "'Deployed at block $NEW_BLOCK' missing from site/index.html after the swap"
for f in index.html docs/verify.html docs/escrow.html docs/index.html; do grep -qF "$NEW_ESCROW" "$SITE/$f" || die "$f does not contain the new address"; done
grep -qF "data-copy=\"$NEW_ESCROW\"" "$SITE/index.html" || die "site/index.html has no data-copy for the new address"
grep -qF "data-copy=\"$NEW_ESCROW\"" "$SITE/docs/verify.html" || die "site/docs/verify.html has no data-copy for the new address"
if [ "${#docs_changed[@]}" -eq 0 ]; then echo "warning: no docs/README line carries the cutover:current marker" >&2; fi

# 5. search index and tests on the result
python3 "$REPO/scripts/dev/docs-index.py" "$SITE" >/dev/null
echo "running site tests on the result..."
if ! (cd "$REPO" && SITE_ROOT="$SITE" bun test scripts/dev/site.test.ts >"$WORK/test.log" 2>&1); then cat "$WORK/test.log" >&2; die "site tests failed on the rewritten copy; nothing was changed"; fi
tail -n 4 "$WORK/test.log" | sed 's/^/  /'

# 6. summary
echo
echo "escrow    $OLD_ESCROW (block $OLD_BLOCK)  ->  $NEW_ESCROW (block $NEW_BLOCK)"
echo "files with swapped address/block under site/:"; printf '  %s\n' "${changed[@]}"
echo "docs lines swapped (marker cutover:current):"; printf '  %s\n' "${docs_changed[@]:-none}"
echo "diff summary (before -> after):"
( cd "$WORK" && diff -ru before new | awk '/^diff -ru/{f=$NF} /^\+[^+]/{a[f]++} /^-[^-]/{d[f]++} END{for(k in a) printf "  %-40s +%d -%d\n", substr(k,5), a[k], d[k]}' | sort ) || true

if [ "$DRY" = 1 ]; then
  echo; echo "dry run: nothing was changed under $ROOT"
else
  rsync -a "$WORK/new/site/" "$ROOT/site/"
  rsync -a "$WORK/new/docs/" "$ROOT/docs/"
  cp -a "$WORK/new/README.md" "$ROOT/README.md"
  echo; echo "done: working tree updated under $ROOT. Review with: git diff --stat"
fi
cat <<EOF

Still by hand (not touched by this script; see docs/UPGRADE-v2.1.md section 9):
  - status wording: README.md Status and Deploy sections, docs/ARCHITECTURE.md section 4, docs/OPERATIONS.md keys table
    still say "v2 live / v2.1 not deployed" until you rewrite them for the new state
  - README and docs/protocol.md "no token" lines belong to the token launch, not to this cutover
  - scripts/dev/bump-assets.sh (site/assets/topics.json was regenerated, so the ?v= token must change), then commit on escrow-v2.1 and run scripts/ops/release.sh
EOF
