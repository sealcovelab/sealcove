#!/usr/bin/env bash
# Sourced by watch.sh, notify.sh and setup-alerts.sh. Defines: send_alert "text"
#
# Channels (any subset, configured in ~/.sealcove/alert.env):
#   Telegram       TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID   (TELEGRAM_API_BASE overrides https://api.telegram.org, for tests)
#   JSON webhook   ALERT_WEBHOOK_URL                       (POST {"text": "..."})
# The Telegram token and the webhook URL are handed to curl through a config on stdin, so they never show up in `ps`.
# A failed send is tried again ALERT_RETRIES times (default 2), 3 s apart: an alert from a one-shot unit has no other chance.
# Returns 0 when every configured channel delivered, 1 when at least one failed (reason on stderr), 2 when none is configured.
send_alert() {
  local text="${1:0:3500}" sent=0 failed=0
  local retry=(--retry "${ALERT_RETRIES:-2}" --retry-delay 3 --retry-all-errors)
  if [ -n "${TELEGRAM_BOT_TOKEN:-}${TELEGRAM_CHAT_ID:-}" ]; then
    if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
      echo "telegram is half configured: set both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID" >&2; failed=1
    elif curl -fsS --max-time 15 "${retry[@]}" -o /dev/null --config - \
        --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$text" \
        --data-urlencode "disable_web_page_preview=true" <<EOF
url = "${TELEGRAM_API_BASE:-https://api.telegram.org}/bot${TELEGRAM_BOT_TOKEN}/sendMessage"
EOF
    then sent=1; else echo "telegram delivery failed" >&2; failed=1; fi
  fi
  if [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
    if curl -fsS --max-time 15 "${retry[@]}" -o /dev/null --config - -H 'content-type: application/json' \
        -d "$(jq -n --arg t "$text" '{text:$t}')" <<EOF
url = "${ALERT_WEBHOOK_URL}"
EOF
    then sent=1; else echo "webhook delivery failed" >&2; failed=1; fi
  fi
  [ "$failed" = 0 ] || return 1
  [ "$sent" = 1 ] || return 2
  return 0
}
