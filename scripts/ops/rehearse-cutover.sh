#!/usr/bin/env bash
# Rehearses the v2.1 cutover on a local anvil chain. It spends nothing and never broadcasts to a real chain.
#
#   scripts/ops/rehearse-cutover.sh
#
# What it does (docs/UPGRADE-v2.1.md section 4):
#   1. starts `anvil --fork-url $FORK_URL --chain-id 4663` on a free port (a fork of Robinhood Chain mainnet, read-only upstream);
#      if the fork cannot be started it falls back to a plain anvil with the dev MockUSDG (scripts/dev/dev-chain.ts)
#   2. funds a throwaway deployer with anvil_setBalance, makes throwaway owner/arbiter addresses
#   3. runs scripts/ops/deploy-mainnet.sh against it (temp OUT_ENV, DB_PATH, VERIFIER_KEY_FILE, BROADCAST_DIR)
#   4. checks the deployed contract through its getters: owner != arbiter, cap 50 USDG, verifier, 14-day timeout, 50% timeout share,
#      OwnerIsArbiter is enforced; on the fork also that the live v2 contract is untouched and really is v2
#   5. boots the API from the produced env on a free port and asserts /healthz ready and the /api/config values
#   6. runs scripts/ops/cutover-site.sh against a temp copy of site/, docs/ and README.md: --dry-run, then a real run, then a
#      repeat that must refuse (idempotency), plus argument validation
#   7. tears everything down and prints PASS/FAIL per check; exit status 1 if any check failed
#
# Safety: the script refuses to run when RPC_URL is set to anything but localhost, it only ever talks to its own anvil for writes,
# and every file it writes lives in a temp dir that is removed at the end (KEEP=1 keeps it for inspection).
# Env: FORK_URL (default the public mainnet RPC), REHEARSE_MODE=auto|fork|mock (default auto), KEEP=1.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"
export PATH="$HOME/.foundry/bin:$HOME/.bun/bin:$PATH"

FORK_URL="${FORK_URL:-https://rpc.mainnet.chain.robinhood.com}"
MODE="${REHEARSE_MODE:-auto}"
MAINNET_USDG="0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"
LIVE_V2="0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b"

is_local() { case "$1" in http://127.0.0.1:*|http://localhost:*|"http://[::1]:"*) return 0 ;; *) return 1 ;; esac; }
if [ -n "${RPC_URL:-}" ] && ! is_local "$RPC_URL"; then
  echo "rehearse-cutover: RPC_URL is set to '$RPC_URL', which is not localhost. This script never touches a real chain; unset RPC_URL." >&2
  exit 2
fi
unset RPC_URL
for t in anvil cast forge jq bun python3 curl; do command -v "$t" >/dev/null || { echo "rehearse-cutover: '$t' is required" >&2; exit 2; }; done
case "$MODE" in auto|fork|mock) ;; *) echo "REHEARSE_MODE must be auto, fork or mock" >&2; exit 2 ;; esac

WORK="$(mktemp -d)"
PIDS=()
PASS=0; FAIL=0; RESULTS=()
cleanup() {
  local rc=$?
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && wait "$p" 2>/dev/null; done
  if [ "${KEEP:-0}" = 1 ]; then echo "kept $WORK"; else rm -rf "$WORK"; fi
  return $rc
}
trap cleanup EXIT

ok()  { PASS=$((PASS+1)); RESULTS+=("PASS  $1"); echo "  PASS  $1"; }
bad() { FAIL=$((FAIL+1)); RESULTS+=("FAIL  $1${2:+  [$2]}"); echo "  FAIL  $1${2:+  [$2]}" >&2; }
eq()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "got '$2', want '$3'"; fi; }
lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
eqi() { eq "$1" "$(lower "$2")" "$(lower "$3")"; }
fatal() { bad "$1" "${2:-}"; summary; exit 1; }
summary() {
  echo; echo "==== cutover rehearsal: mode ${CHAIN_MODE:-none} ===="
  printf '%s\n' "${RESULTS[@]}"
  echo "---- $PASS passed, $FAIL failed ----"
  if [ "$FAIL" -eq 0 ]; then echo "RESULT: PASS"; else echo "RESULT: FAIL"; fi
}
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'; }
wait_rpc() { # url pid seconds
  local i; for i in $(seq 1 "$(($3 * 4))"); do
    kill -0 "$2" 2>/dev/null || return 1
    [ "$(cast chain-id --rpc-url "$1" 2>/dev/null)" = "4663" ] && return 0
    sleep 0.25
  done; return 1
}
CHAIN_MODE=""
ANVIL_PORT="$(free_port)"; RPC="http://127.0.0.1:$ANVIL_PORT"
API_PORT="$(free_port)"; while [ "$API_PORT" = "$ANVIL_PORT" ]; do API_PORT="$(free_port)"; done

echo "== 1. chain =="
if [ "$MODE" != mock ]; then
  anvil --fork-url "$FORK_URL" --chain-id 4663 --port "$ANVIL_PORT" --retries 3 --timeout 20000 >"$WORK/anvil.log" 2>&1 &
  APID=$!; PIDS+=("$APID")
  if wait_rpc "$RPC" "$APID" 60 && [ "$(cast code "$MAINNET_USDG" --rpc-url "$RPC" 2>/dev/null)" != "0x" ]; then
    CHAIN_MODE=fork
    ok "anvil fork of $FORK_URL on $RPC (chain 4663, USDG has code)"
  else
    kill "$APID" 2>/dev/null; wait "$APID" 2>/dev/null; PIDS=()
    echo "  fork unavailable: $(tail -n 2 "$WORK/anvil.log" | tr '\n' ' ')"
    [ "$MODE" = fork ] && fatal "anvil fork of $FORK_URL" "REHEARSE_MODE=fork and the fork could not be started"
  fi
fi
if [ -z "$CHAIN_MODE" ]; then
  bun scripts/ops/rehearse-mock-chain.ts "$ANVIL_PORT" "$WORK/mock.json" >"$WORK/mock.log" 2>&1 &
  MPID=$!; PIDS+=("$MPID")
  for _ in $(seq 1 120); do [ -s "$WORK/mock.json" ] && break; kill -0 "$MPID" 2>/dev/null || break; sleep 0.5; done
  [ -s "$WORK/mock.json" ] || { cat "$WORK/mock.log" >&2; fatal "plain anvil + dev MockUSDG" "could not start"; }
  CHAIN_MODE=mock
  ok "plain anvil + MockUSDG on $RPC (fork not used)"
fi
is_local "$RPC" || fatal "RPC is local" "$RPC"
case "$(cast rpc web3_clientVersion --rpc-url "$RPC" 2>/dev/null)" in *nvil*) ok "the RPC is an anvil node" ;; *) fatal "the RPC is an anvil node" "unexpected client version" ;; esac
if [ "$CHAIN_MODE" = fork ]; then USDG="$MAINNET_USDG"; else USDG="$(jq -r .usdg "$WORK/mock.json")"; fi
export USDG_ADDRESS="$USDG"

echo "== 2. throwaway wallets =="
new_wallet() { cast wallet new --json | jq -r '.data[0] | "\(.address) \(.private_key)"'; }
read -r DEPLOYER DEPLOYER_KEY < <(new_wallet)
read -r OWNER _ < <(new_wallet)
read -r ARBITER _ < <(new_wallet)
umask 077
printf '%s\n' "$DEPLOYER_KEY" > "$WORK/deployer.key"
cast rpc anvil_setBalance "$DEPLOYER" 0x8AC7230489E80000 --rpc-url "$RPC" >/dev/null
eq "throwaway deployer funded with 10 test ETH" "$(cast balance "$DEPLOYER" --rpc-url "$RPC")" "10000000000000000000"

echo "== 3. scripts/ops/deploy-mainnet.sh against $RPC =="
DEPLOY_ENV="$WORK/prod-v2.1.env"
if RPC_URL="$RPC" USDG_ADDRESS="$USDG" ESCROW_ARBITER="$ARBITER" ESCROW_OWNER="$OWNER" PUBLIC_URL="http://127.0.0.1:$API_PORT" \
   DEPLOYER_KEY_FILE="$WORK/deployer.key" OUT_ENV="$DEPLOY_ENV" DB_PATH="$WORK/sealcove-v2.1.db" VERIFIER_KEY_FILE="$WORK/verifier.key" \
   BROADCAST_DIR="$WORK/broadcast" scripts/ops/deploy-mainnet.sh >"$WORK/deploy.log" 2>&1; then
  ok "deploy-mainnet.sh succeeded"; sed 's/^/    /' "$WORK/deploy.log" | grep -v "^    next:"
else
  sed 's/^/    /' "$WORK/deploy.log" >&2; fatal "deploy-mainnet.sh succeeded" "see output above"
fi
envval() { grep -E "^$1=" "$DEPLOY_ENV" | head -1 | cut -d= -f2-; }
ESCROW="$(envval ESCROW_ADDRESS)"; BLOCK="$(envval ESCROW_FROM_BLOCK)"; VKEY="$(envval VERIFIER_PRIVATE_KEY)"
VERIFIER="$(cast wallet address --private-key "$VKEY")"
[[ "$ESCROW" =~ ^0x[0-9a-fA-F]{40}$ ]] && [[ "$BLOCK" =~ ^[0-9]+$ ]] || fatal "env file names the escrow and its block" "ESCROW=$ESCROW BLOCK=$BLOCK"
eq "env file permissions are 600" "$(stat -c %a "$DEPLOY_ENV")" "600"
eq "env file points at the temp database" "$(envval DB_PATH)" "$WORK/sealcove-v2.1.db"
eq "env file chain id" "$(envval CHAIN_ID)" "4663"

echo "== 4. on-chain getters =="
call() { cast call "$ESCROW" "$@" --rpc-url "$RPC" 2>&1 | cut -d' ' -f1; }
eqi "owner() is the owner address given to the deploy" "$(call 'owner()(address)')" "$OWNER"
eqi "arbiter() is the arbiter address given to the deploy" "$(call 'arbiter()(address)')" "$ARBITER"
eqi "verifier() is the address of the verifier key in the env" "$(call 'verifier()(address)')" "$VERIFIER"
if [ "$(lower "$(call 'owner()(address)')")" != "$(lower "$(call 'arbiter()(address)')")" ]; then ok "owner != arbiter"; else bad "owner != arbiter"; fi
eqi "usdg() is the pinned token" "$(call 'usdg()(address)')" "$USDG"
eq "cap() is 50 USDG (50000000)" "$(call 'cap()(uint256)')" "50000000"
eqi "pendingOwner() is zero" "$(call 'pendingOwner()(address)')" "0x0000000000000000000000000000000000000000"
eq "ARBITER_TIMEOUT() is 14 days" "$(call 'ARBITER_TIMEOUT()(uint256)')" "1209600"
eq "TIMEOUT_PAYEE_BPS() is 5000 (v2.1 dispute timeout splits 50/50)" "$(call 'TIMEOUT_PAYEE_BPS()(uint256)')" "5000"
eq "arbiter is not revoked" "$(call 'revoked(address)(bool)' "$ARBITER")" "false"
eq "verifier is not revoked" "$(call 'revoked(address)(bool)' "$VERIFIER")" "false"
REV="$(cast call --from "$OWNER" "$ESCROW" 'transferOwnership(address)' "$ARBITER" --rpc-url "$RPC" 2>&1 || true)"
if grep -qi "$(cast sig 'OwnerIsArbiter()')\|OwnerIsArbiter" <<<"$REV"; then ok "transferOwnership(arbiter) reverts OwnerIsArbiter"; else bad "transferOwnership(arbiter) reverts OwnerIsArbiter" "$REV"; fi
if [ "$CHAIN_MODE" = fork ]; then
  [ "$(cast code "$LIVE_V2" --rpc-url "$RPC")" != "0x" ] && ok "the fork carries the live v2 contract $LIVE_V2" || bad "the fork carries the live v2 contract"
  if cast call "$LIVE_V2" 'TIMEOUT_PAYEE_BPS()(uint256)' --rpc-url "$RPC" >/dev/null 2>&1; then bad "live v2 has no TIMEOUT_PAYEE_BPS (it is v2, not v2.1)"; else ok "live v2 has no TIMEOUT_PAYEE_BPS (it is v2, not v2.1)"; fi
  eqi "live v2 owner() == arbiter() on the fork (what v2.1 fixes)" "$(cast call "$LIVE_V2" 'owner()(address)' --rpc-url "$RPC" | cut -d' ' -f1)" "$(cast call "$LIVE_V2" 'arbiter()(address)' --rpc-url "$RPC" | cut -d' ' -f1)"
fi

echo "== 5. API from the produced env on :$API_PORT =="
REP=""; [ "$CHAIN_MODE" = mock ] && REP="REPUTATION_ENABLED=0"
env PORT="$API_PORT" HOST=127.0.0.1 $REP bun --env-file="$DEPLOY_ENV" api/src/main.ts >"$WORK/api.log" 2>&1 &
APIPID=$!; PIDS+=("$APIPID")
READY=0
for _ in $(seq 1 120); do
  kill -0 "$APIPID" 2>/dev/null || break
  if [ "$(curl -s -o "$WORK/healthz.json" -w '%{http_code}' "http://127.0.0.1:$API_PORT/healthz" 2>/dev/null)" = "200" ] && [ "$(jq -r .ready "$WORK/healthz.json" 2>/dev/null)" = "true" ]; then READY=1; break; fi
  sleep 0.5
done
if [ "$READY" = 1 ]; then ok "/healthz is 200 with ready: true"; else sed 's/^/    api: /' "$WORK/api.log" | tail -n 15 >&2; fatal "/healthz is 200 with ready: true" "API did not become ready"; fi
eq "/healthz ok, db, sweeper" "$(jq -c '[.ok,.db,.sweeper]' "$WORK/healthz.json")" "[true,true,true]"
curl -fsS "http://127.0.0.1:$API_PORT/api/config" >"$WORK/config.json" || fatal "GET /api/config" "request failed"
cfg() { jq -r "$1" "$WORK/config.json"; }
eqi "/api/config escrow is the deployed escrow" "$(cfg .escrow)" "$ESCROW"
eqi "/api/config arbiter" "$(cfg .arbiter)" "$ARBITER"
eqi "/api/config verifier" "$(cfg .verifier)" "$VERIFIER"
eqi "/api/config usdg address" "$(cfg .usdg.address)" "$USDG"
eq "/api/config chainId" "$(cfg .chainId)" "4663"
eq "/api/config pilotCapUsdg" "$(cfg .pilotCapUsdg)" "50"
eq "/api/config arbiterTimeoutDays" "$(cfg .arbiterTimeoutDays)" "14"
eq "/api/config arbiterKey is null until the arbiter registers" "$(cfg .arbiterKey)" "null"
curl -fsS "http://127.0.0.1:$API_PORT/api/metrics" >/dev/null && ok "GET /api/metrics answers" || bad "GET /api/metrics answers"

echo "== 6. scripts/ops/cutover-site.sh on a temp copy =="
TREE="$WORK/tree"; mkdir -p "$TREE"; cp -a site docs README.md "$TREE/"
CUT=(scripts/ops/cutover-site.sh --root "$TREE" --rpc "$RPC")
[ "$CHAIN_MODE" = mock ] && export CUTOVER_SKIP_BLOCK_ORDER=1
if out="$("${CUT[@]}" --dry-run "$ESCROW" "$BLOCK" 2>&1)"; then ok "cutover-site.sh --dry-run exits 0"; else bad "cutover-site.sh --dry-run exits 0" "$(tail -n 5 <<<"$out")"; fi
grep -q "dry run: nothing was changed" <<<"$out" && ok "dry run reports it changed nothing" || bad "dry run reports it changed nothing"
if diff -rq site "$TREE/site" >/dev/null && diff -q README.md "$TREE/README.md" >/dev/null; then ok "the dry run left the temp tree untouched"; else bad "the dry run left the temp tree untouched"; fi
if "${CUT[@]}" "$(lower "$ESCROW")" "$BLOCK" >/dev/null 2>&1; then bad "a non-checksummed address is refused"; else ok "a non-checksummed address is refused"; fi
if "${CUT[@]}" "$ESCROW" 12ab >/dev/null 2>&1; then bad "a non-numeric block is refused"; else ok "a non-numeric block is refused"; fi
if out="$("${CUT[@]}" "$ESCROW" "$BLOCK" 2>&1)"; then ok "cutover-site.sh (real run on the temp tree) exits 0"; else bad "cutover-site.sh (real run on the temp tree) exits 0" "$(tail -n 5 <<<"$out")"; fi
eq "the temp site names the new escrow 4 times on the landing page" "$(grep -oF "$ESCROW" "$TREE/site/index.html" | wc -l | tr -d ' ')" "4"
grep -qF "Deployed at block $BLOCK" "$TREE/site/index.html" && ok "the landing page says Deployed at block $BLOCK" || bad "the landing page says Deployed at block $BLOCK"
eq "the live v2 address survives only as history in docs/escrow.html" "$(grep -rlF "$LIVE_V2" "$TREE/site" --include='*.html' --include='*.js' | sed "s#^$TREE/##" | tr '\n' ' ')" "site/docs/escrow.html "
SHORT="${ESCROW:0:6}…${ESCROW: -4}"   # docs/OPERATIONS.md quotes the ellipsized form
for f in docs/ARCHITECTURE.md docs/OPERATIONS.md README.md; do
  grep -F "cutover:current" "$TREE/$f" | grep -qF -e "$ESCROW" -e "$SHORT" && ok "$f: the cutover:current line names the new escrow" || bad "$f: the cutover:current line names the new escrow"
done
grep -F "cutover:current" "$TREE"/docs/*.md "$TREE/README.md" | grep -qF "$LIVE_V2" && bad "no cutover:current line keeps the old address" || ok "no cutover:current line keeps the old address"
grep -qF "$LIVE_V2" "$TREE/README.md" && ok "README.md keeps the old address in its v2 (live) history paragraph" || bad "README.md keeps the old address in its v2 (live) history paragraph"
if out="$("${CUT[@]}" "$ESCROW" "$BLOCK" 2>&1)"; then bad "a second run refuses (idempotency)"; else grep -q "already cut over" <<<"$out" && ok "a second run refuses: already cut over" || bad "a second run refuses: already cut over" "$out"; fi
if diff -rq site "$TREE/site" >/dev/null; then bad "only the temp copy was rewritten (sanity)"; else ok "only the temp copy was rewritten; the repository site/ is unchanged"; fi

echo "== 7. teardown =="
for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
for p in "${PIDS[@]}"; do wait "$p" 2>/dev/null; done; PIDS=()
if curl -s --max-time 2 "http://127.0.0.1:$API_PORT/healthz" >/dev/null 2>&1; then bad "API stopped"; else ok "API stopped"; fi
if cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; then bad "anvil stopped"; else ok "anvil stopped"; fi
summary
[ "$FAIL" -eq 0 ]
