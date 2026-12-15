#!/usr/bin/env bash
# Deploys SealCoveEscrow v2.1 to Robinhood Chain (4663) and writes the API's env file (it does NOT touch the env of the running API).
# v2.1 is a NEW contract: new address, EIP-712 domain version "2.1". Live v2 is 0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b (git tag escrow-v2-live).
# Cutover steps: docs/UPGRADE-v2.1.md.
#
# Usage:
#   ESCROW_ARBITER=0x<wallet you hold, signs dispute rulings> \
#   ESCROW_OWNER=0x<dedicated hardware/cold wallet you control; can revoke keys and change future arbiter/verifier, never moves funds> \
#   PUBLIC_URL=https://host \
#   DEPLOYER_KEY_FILE=~/.sealcove/deployer.key scripts/ops/deploy-mainnet.sh
#
# - deployer key = relayer key (pays gas for relays); arbiter, verifier and relayer must be three different wallets.
# - ESCROW_OWNER is required: a dedicated wallet (no multisig needed), different from the arbiter, the verifier and the deployer/relayer
#   (the contract also refuses owner == arbiter). Its key is never needed here, only its address.
# - verifier key: ~/.sealcove/verifier.key (created if missing; held by the server; signs auto-release attestations).
# - writes ~/.sealcove/prod-v2.env (chmod 600) and uses a fresh database file; cutover is a separate, explicit step.
#
# Overrides (scripts/ops/rehearse-cutover.sh uses them against a local fork; the defaults are mainnet):
#   RPC_URL, USDG_ADDRESS, OUT_ENV, DB_PATH, VERIFIER_KEY_FILE, BROADCAST_DIR (where forge records the deployment; default contracts/broadcast)
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC_URL="${RPC_URL:-https://rpc.mainnet.chain.robinhood.com}"
USDG_ADDRESS="${USDG_ADDRESS:-0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168}"
BROADCAST_DIR="${BROADCAST_DIR:-$PWD/contracts/broadcast}"
KEY_FILE="${DEPLOYER_KEY_FILE:?set DEPLOYER_KEY_FILE}"
OUT_ENV="${OUT_ENV:-$HOME/.sealcove/prod-v2.env}"
VERIFIER_KEY_FILE="${VERIFIER_KEY_FILE:-$HOME/.sealcove/verifier.key}"
DB_PATH="${DB_PATH:-$HOME/.sealcove/sealcove-v2.db}"
PUBLIC_URL="${PUBLIC_URL:?set PUBLIC_URL (the https origin users will open, used in reputation feedback links)}"
ARBITER="${ESCROW_ARBITER:?set ESCROW_ARBITER (a wallet you control; it rules on disputes)}"

KEY="$(tr -d '[:space:]' < "$KEY_FILE")"
DEPLOYER="$(cast wallet address --private-key "$KEY")"
OWNER="$(cast to-check-sum-address "${ESCROW_OWNER:?set ESCROW_OWNER (a dedicated hardware or cold wallet you control, never the arbiter)}")"

umask 077
mkdir -p "$(dirname "$OUT_ENV")"
if [ ! -s "$VERIFIER_KEY_FILE" ]; then
  cast wallet new --json | jq -r '.data | if type=="array" then .[0] else . end | .private_key' > "$VERIFIER_KEY_FILE"
  chmod 600 "$VERIFIER_KEY_FILE"
fi
VERIFIER_KEY="$(tr -d '[:space:]' < "$VERIFIER_KEY_FILE")"
VERIFIER="$(cast wallet address --private-key "$VERIFIER_KEY")"
ARBITER="$(cast to-check-sum-address "$ARBITER")"

lower() { tr '[:upper:]' '[:lower:]' <<<"$1"; }
[ "$(lower "$ARBITER")" != "$(lower "$VERIFIER")" ] || { echo "arbiter and verifier must differ" >&2; exit 1; }
[ "$(lower "$OWNER")" != "$(lower "$ARBITER")" ] || { echo "owner must not be the arbiter" >&2; exit 1; }
[ "$(lower "$OWNER")" != "$(lower "$VERIFIER")" ] || { echo "owner must not be the verifier" >&2; exit 1; }
[ "$(lower "$OWNER")" != "$(lower "$DEPLOYER")" ] || { echo "owner must not be the deployer/relayer key (it lives on the server)" >&2; exit 1; }
[ "$(lower "$ARBITER")" != "$(lower "$DEPLOYER")" ] || { echo "arbiter must not be the deployer/relayer key" >&2; exit 1; }

[ "$(cast chain-id --rpc-url "$RPC_URL")" = "4663" ] || { echo "RPC is not chain 4663" >&2; exit 1; }
BAL="$(cast balance "$DEPLOYER" --rpc-url "$RPC_URL")"
[ "$BAL" != "0" ] || { echo "deployer $DEPLOYER has no ETH on 4663" >&2; exit 1; }
[ "$(cast call "$USDG_ADDRESS" 'name()(string)' --rpc-url "$RPC_URL")" = '"Global Dollar"' ] || { echo "unexpected USDG" >&2; exit 1; }

echo "deployer/relayer $DEPLOYER  balance $(cast from-wei "$BAL") ETH"
echo "owner $OWNER   arbiter $ARBITER   verifier $VERIFIER"
(cd contracts && forge build >/dev/null && \
  USDG_ADDRESS="$USDG_ADDRESS" ESCROW_OWNER="$OWNER" ESCROW_ARBITER="$ARBITER" ESCROW_VERIFIER="$VERIFIER" ESCROW_CAP=50000000 \
  FOUNDRY_BROADCAST="$BROADCAST_DIR" forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --broadcast --private-key "$KEY" --slow >/dev/null)

RUN="$BROADCAST_DIR/Deploy.s.sol/4663/run-latest.json"
ESCROW="$(jq -r '.transactions[] | select(.contractName=="SealCoveEscrow" and .transactionType=="CREATE") | .contractAddress' "$RUN" | tail -1)"
TX="$(jq -r '.receipts[-1].transactionHash' "$RUN")"
BLOCK="$(cast to-dec "$(jq -r '.receipts[-1].blockNumber' "$RUN")")"
ESCROW="$(cast to-check-sum-address "$ESCROW")"

call() { cast call "$ESCROW" "$1" --rpc-url "$RPC_URL" | cut -d' ' -f1; }
[ "$(lower "$(call 'usdg()(address)')")" = "$(lower "$USDG_ADDRESS")" ] || { echo "deployed escrow has the wrong usdg" >&2; exit 1; }
[ "$(call 'cap()(uint256)')" = "50000000" ] || { echo "deployed escrow has the wrong cap" >&2; exit 1; }
[ "$(lower "$(call 'owner()(address)')")" = "$(lower "$OWNER")" ] || { echo "deployed escrow has the wrong owner" >&2; exit 1; }
[ "$(lower "$(call 'arbiter()(address)')")" = "$(lower "$ARBITER")" ] || { echo "deployed escrow has the wrong arbiter" >&2; exit 1; }
[ "$(lower "$(call 'verifier()(address)')")" = "$(lower "$VERIFIER")" ] || { echo "deployed escrow has the wrong verifier" >&2; exit 1; }

cat > "$OUT_ENV" <<EOF
PORT=8793
HOST=127.0.0.1
DB_PATH=$DB_PATH
PUBLIC_URL=$PUBLIC_URL
RPC_URL=$RPC_URL
CHAIN_ID=4663
ESCROW_ADDRESS=$ESCROW
ESCROW_FROM_BLOCK=$BLOCK
USDG_ADDRESS=$USDG_ADDRESS
USDG_NAME=Global Dollar
USDG_VERSION=1
ARBITER_ADDRESS=$ARBITER
VERIFIER_PRIVATE_KEY=$VERIFIER_KEY
REPUTATION_ENABLED=1
RELAYER_PRIVATE_KEY=$KEY
EOF
echo "SealCoveEscrow v2.1 $ESCROW  (tx $TX, block $BLOCK)"
echo "https://robinhoodchain.blockscout.com/address/$ESCROW"
echo "wrote $OUT_ENV  (running API env untouched)"
echo "next: scripts/ops/cutover-site.sh --dry-run --rpc $RPC_URL $ESCROW $BLOCK   (docs/UPGRADE-v2.1.md section 6)"
