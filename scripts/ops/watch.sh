#!/usr/bin/env bash
# Health watchdog: relayer gas balance, API liveness and config, escrow on chain. Exits non-zero on any problem.
# Alerts go to the journal (priority err), ~/.sealcove/alerts.log and every channel configured in
# ~/.sealcove/alert.env (Telegram and/or a JSON webhook, see lib-alert.sh). A problem set is sent at most once an hour,
# and a "back to normal" message follows when it clears.
# env: MIN_RELAYER_ETH (default 0.0010), API_URL (default http://127.0.0.1:8793), RPC_URL, MAX_OFFSITE_MIN (default 200),
#      MAX_WEBHOOK_LAG_MIN (default 15), MAX_OFFSITE_VERIFY_MIN (default 2160: the daily restore drill must have succeeded),
#      MAX_ESCROW_USDG (default 1000, 0 = off: alarm when the escrow holds more USDG than that), MAX_DISK_PCT (off by default),
#      MIN_LLM_USD (default 0.25) and LLM_BALANCE_URL (default DeepSeek's, empty = off): the worker agent's model credit,
#      checked when ~/.sealcove/worker.env holds LLM_API_KEY
set -uo pipefail
. "$(dirname "$0")/lib-alert.sh"
API_URL="${API_URL:-http://127.0.0.1:8793}"
RPC_URL="${RPC_URL:-https://rpc.mainnet.chain.robinhood.com}"
MIN_ETH="${MIN_RELAYER_ETH:-0.0010}"
PUBLIC_URL="${PUBLIC_CHECK_URL-https://sealcove.xyz}"   # set PUBLIC_CHECK_URL= (empty) to skip
LOG="$HOME/.sealcove/alerts.log"
problems=()

cfg="$(curl -fsS --max-time 15 "$API_URL/api/config" 2>/dev/null)" || { problems+=("API not answering at $API_URL"); cfg=""; }
if [ -n "$cfg" ]; then
  relayer="$(jq -r .relayer <<<"$cfg")"; escrow="$(jq -r .escrow <<<"$cfg")"
  [ "$(jq -r .chainId <<<"$cfg")" = "4663" ] || problems+=("API reports chain $(jq -r .chainId <<<"$cfg"), expected 4663")
  bal="$(cast balance "$relayer" --rpc-url "$RPC_URL" --ether 2>/dev/null)" || { problems+=("RPC unreachable (balance of $relayer)"); bal=""; }
  if [ -n "$bal" ] && awk -v b="$bal" -v m="$MIN_ETH" 'BEGIN{exit !(b+0 < m+0)}'; then
    problems+=("relayer $relayer is low on gas: $bal ETH < $MIN_ETH ETH — lock/release/refund relays will stop")
  fi
  code="$(cast code "$escrow" --rpc-url "$RPC_URL" 2>/dev/null || true)"
  [ -n "$code" ] && [ "$code" != "0x" ] || problems+=("escrow $escrow has no code (or RPC failed)")
  # v2.1 only (v2 has no revoked()): owner must not be the arbiter, and neither arbiter nor verifier may be revoked
  if cast call "$escrow" 'pendingOwner()(address)' --rpc-url "$RPC_URL" >/dev/null 2>&1; then
    ecall() { cast call "$escrow" "$@" --rpc-url "$RPC_URL" 2>/dev/null | cut -d' ' -f1; }
    eowner="$(ecall 'owner()(address)')"; earb="$(ecall 'arbiter()(address)')"; ever="$(ecall 'verifier()(address)')"
    [ -n "$eowner" ] && [ "$(tr A-Z a-z <<<"$eowner")" != "$(tr A-Z a-z <<<"$earb")" ] || problems+=("escrow owner() equals arbiter() (or RPC failed)")
    [ "$(ecall 'revoked(address)(bool)' "$earb")" != "true" ] || problems+=("escrow arbiter $earb is revoked: new disputes cannot be ruled")
    if [ -n "$ever" ] && [ "$ever" != "0x0000000000000000000000000000000000000000" ] && [ "$(ecall 'revoked(address)(bool)' "$ever")" = "true" ]; then
      problems+=("escrow verifier $ever is revoked: auto-release attestations fail")
    fi
  fi
  # Aggregate exposure: the 50 USDG cap is per agreement, so the total held is only bounded by usage. A balance far above
  # what the pilot should hold is worth a look (an unexpected flow of funds, or the pilot outgrowing its limits).
  max_escrow="${MAX_ESCROW_USDG:-1000}"; usdg="$(jq -r '.usdg.address // empty' <<<"$cfg")"
  if [ "$max_escrow" != "0" ] && [ -n "$usdg" ]; then
    held="$(cast call "$usdg" 'balanceOf(address)(uint256)' "$escrow" --rpc-url "$RPC_URL" 2>/dev/null | cut -d' ' -f1)"
    if [[ "$held" =~ ^[0-9]+$ ]] && awk -v h="$held" -v m="$max_escrow" 'BEGIN{exit !(h + 0 > m * 1000000)}'; then
      problems+=("the escrow holds $(awk -v h="$held" 'BEGIN{printf "%.2f", h / 1000000}') USDG, above the ${max_escrow} USDG alarm level (MAX_ESCROW_USDG)")
    fi
  fi
fi

# webhook delivery: a due event that has waited this long means the webhook pass has stopped (it runs every few seconds)
if [ -n "$cfg" ]; then
  lag="$(curl -fsS --max-time 15 "$API_URL/api/metrics" 2>/dev/null | jq -r '.webhooks.oldestDueSeconds // empty' 2>/dev/null || true)"
  lag="${lag%.*}"
  if [ -n "$lag" ] && [ "$lag" -gt $(( ${MAX_WEBHOOK_LAG_MIN:-15} * 60 )) ] 2>/dev/null; then
    problems+=("webhook queue is stuck: the oldest due event has waited $((lag / 60)) minutes (journalctl -u sealcove-api; the webhook pass may have stopped)")
  fi
fi

# off-box restore drill (sealcove-offsite-verify.timer, daily): a drill that stopped succeeding means the copies are unproven
if [ -f "$HOME/.sealcove/offsite.env" ]; then
  drill="$HOME/.sealcove/.offsite-verified"; drill_max="${MAX_OFFSITE_VERIFY_MIN:-2160}"
  if [ -f "$drill" ]; then
    [ -n "$(find "$drill" -mmin "-$drill_max" 2>/dev/null)" ] || problems+=("no successful off-box restore drill in the last $((drill_max / 60)) hours (journalctl -u sealcove-offsite-verify)")
  elif [ -n "$(find "$HOME/.sealcove/offsite.env" -mmin "+$drill_max" 2>/dev/null)" ]; then
    problems+=("the off-box restore drill has never succeeded (journalctl -u sealcove-offsite-verify)") # offsite.env is older than the grace period
  fi
fi

# --- extra checks: arbiter keys, backups, disk, sibling units ---
if [ -n "$cfg" ] && [ "$(jq -r '.arbiterKeyPq // empty' <<<"$cfg")" = "" ]; then
  problems+=("arbiter has not registered sealing keys: disputes are unavailable (sign in as the arbiter wallet and register keys in the app)")
elif [ -n "$cfg" ] && [ "$(jq -r '.arbiterKeySig // empty' <<<"$cfg")" = "" ]; then
  # Clients refuse unsigned keys by default, so an unsigned arbiter key means nobody can open a dispute with them.
  problems+=("arbiter sealing keys are registered but not signed: SDK, MCP and the app refuse them, so disputes are unavailable (open the arbiter page and click Unlock keys)")
fi
BK="$HOME/.sealcove/db-backups"
if [ -z "$(find "$BK" -name 'sealcove-*.db.gz' -mmin -150 2>/dev/null | head -1)" ]; then
  problems+=("no database backup newer than 150 minutes in $BK")
fi
used="$(df --output=pcent / | tail -1 | tr -dc 0-9)"
# The disk alarm is off unless MAX_DISK_PCT is set (a shared host's disk is not this service's to police); e.g. MAX_DISK_PCT=95.
[ "${MAX_DISK_PCT:-0}" -le 0 ] || [ "${used:-0}" -lt "$MAX_DISK_PCT" ] || problems+=("root filesystem is ${used}% full")
# off-box backups are only expected once ~/.sealcove/offsite.env exists (see offsite-backup.sh)
if [ -f "$HOME/.sealcove/offsite.env" ] && [ -z "$(find "$HOME/.sealcove/.offsite-ok" -mmin "-${MAX_OFFSITE_MIN:-200}" 2>/dev/null)" ]; then
  problems+=("no verified off-box backup in the last ${MAX_OFFSITE_MIN:-200} minutes (journalctl -u sealcove-offsite)")
fi
# the worker agent's model credit: without it the agent keeps running but can no longer deliver what it was paid to do
balance_url="${LLM_BALANCE_URL-https://api.deepseek.com/user/balance}"
if [ -n "$balance_url" ] && [ -f "$HOME/.sealcove/worker.env" ]; then
  llm_key="$(sed -n 's/^LLM_API_KEY=//p' "$HOME/.sealcove/worker.env")"
  # the key goes through stdin so it never shows in the process list; a network failure is not an alarm
  reply="$(printf 'header = "Authorization: Bearer %s"\n' "$llm_key" | curl -sS --max-time 15 -K - -w '\n%{http_code}' "$balance_url" 2>/dev/null || true)"
  status="${reply##*$'\n'}"; body="${reply%$'\n'*}"
  if [ "$status" = "401" ]; then
    problems+=("the worker agent's model API key is rejected (HTTP 401)")
  elif [ "$status" = "200" ]; then
    usd="$(jq -r '[.balance_infos[]? | select(.currency == "USD") | .total_balance][0] // empty' <<<"$body" 2>/dev/null || true)"
    if [ "$(jq -r .is_available <<<"$body" 2>/dev/null || true)" = "false" ]; then
      problems+=("the worker agent's model account has no usable credit: top it up")
    elif [ -n "$usd" ] && awk -v b="$usd" -v m="${MIN_LLM_USD:-0.25}" 'BEGIN{exit !(b + 0 < m + 0)}'; then
      problems+=("the worker agent's model credit is low: $usd USD < ${MIN_LLM_USD:-0.25} USD")
    fi
  fi
fi

# the worker agent restarts forever instead of entering "failed", so a crash loop only shows as not active
if systemctl is-enabled -q sealcove-worker 2>/dev/null && ! systemctl is-active -q sealcove-worker 2>/dev/null; then
  problems+=("the worker agent is not running (journalctl -u sealcove-worker)")
fi
for u in sealcove-api sealcove-backup sealcove-offsite sealcove-xyz-b sealcove-scan; do
  [ "$(systemctl is-failed "$u" 2>/dev/null || true)" != "failed" ] || problems+=("systemd unit $u is in failed state")
done

if [ -n "$PUBLIC_URL" ] && [ -n "$cfg" ]; then
  pub="$(curl -fsS --max-time 20 "$PUBLIC_URL/api/config" 2>/dev/null)" || { problems+=("public site $PUBLIC_URL not answering (tunnel or DNS down)"); pub=""; }
  if [ -n "$pub" ] && [ "$(jq -r .escrow <<<"$pub" | tr A-Z a-z)" != "$(jq -r .escrow <<<"$cfg" | tr A-Z a-z)" ]; then
    problems+=("public site $PUBLIC_URL serves a different escrow than the local API")
  fi
fi

STATE="$HOME/.sealcove/.alert-state"
if [ "${#problems[@]}" -eq 0 ]; then
  echo "ok relayer=${relayer} balance=${bal} ETH"
  if [ -f "$STATE" ]; then
    send_alert "SeaLCove OK again on $(hostname): relayer ${bal} ETH, all checks pass" && rm -f "$STATE"
  fi
  exit 0
fi
msg="SeaLCove ALERT on $(hostname): $(printf '%s; ' "${problems[@]}")"
echo "$msg" >&2
echo "$(date -u +%FT%TZ) $msg" >> "$LOG"
# Send a given problem set at most once an hour, so a persistent fault does not page every 5 minutes.
sig="$(printf '%s' "${problems[*]}" | sha256sum | cut -d' ' -f1)"
if ! { [ -f "$STATE" ] && [ "$(cut -d' ' -f1 "$STATE")" = "$sig" ] && [ $(( $(date +%s) - $(cut -d' ' -f2 "$STATE") )) -lt 3600 ]; }; then
  send_alert "$msg" && echo "$sig $(date +%s)" > "$STATE"
fi
exit 1
