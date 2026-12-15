#!/usr/bin/env bash
# Connects the watchdog to a Telegram bot: validates the token, finds the chat, sends a test message and only then
# writes ~/.sealcove/alert.env (mode 600).
#
#   1. In Telegram, talk to @BotFather -> /newbot -> copy the token.
#   2. Open the new bot (or add it to your alert group) and send it any message, e.g. /start.
#   3. TELEGRAM_BOT_TOKEN=123456:ABC... scripts/ops/setup-alerts.sh [chat_id]   (the token may also be an argument)
#
# The chat id is taken from the bot's latest update unless given. Other lines of alert.env are kept.
# env: ALERT_ENV_FILE (default ~/.sealcove/alert.env), TELEGRAM_API_BASE (tests)
set -euo pipefail
. "$(dirname "$0")/lib-alert.sh"
ENVF="${ALERT_ENV_FILE:-$HOME/.sealcove/alert.env}"
BASE="${TELEGRAM_API_BASE:-https://api.telegram.org}"
# arguments are told apart by shape: a token is 123456:ABC..., a chat id is a (possibly negative) integer
export TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"; CHAT="${TELEGRAM_CHAT_ID:-}"
for arg in "$@"; do
  if [[ "$arg" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]]; then TELEGRAM_BOT_TOKEN="$arg"
  elif [[ "$arg" =~ ^-?[0-9]+$ ]]; then CHAT="$arg"
  else echo "unrecognised argument (expected a bot token or a numeric chat id)" >&2; exit 2; fi
done
[ -n "$TELEGRAM_BOT_TOKEN" ] || { echo "usage: TELEGRAM_BOT_TOKEN=<token> $0 [chat_id]" >&2; exit 2; }

tg() { curl -fsS --max-time 15 --config - <<EOF
url = "$BASE/bot${TELEGRAM_BOT_TOKEN}/$1"
EOF
}
me="$(tg getMe)" || { echo "Telegram rejected the token (getMe failed)" >&2; exit 1; }
user="$(jq -r '.result.username // empty' <<<"$me")"
[ -n "$user" ] || { echo "unexpected getMe answer" >&2; exit 1; }
if [ -z "$CHAT" ]; then
  CHAT="$(tg getUpdates | jq -r '[.result[] | (.message // .edited_message // .channel_post // .my_chat_member) | .chat.id] | last // empty')"
  [ -n "$CHAT" ] || { echo "no chat found: send /start to @$user (or add it to your group and write there), then run this again" >&2; exit 1; }
fi
export TELEGRAM_CHAT_ID="$CHAT"
send_alert "SeaLCove alerts connected on $(hostname). The watchdog checks every 5 minutes and writes here when something breaks." \
  || { echo "test message to chat $CHAT failed: has the chat started the bot (/start) and, for groups, is the bot a member?" >&2; exit 1; }

umask 077
mkdir -p "$(dirname "$ENVF")"
tmp="$(mktemp "$ENVF.XXXXXX")"
{ [ -f "$ENVF" ] && grep -vE '^(TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID)=' "$ENVF" || true
  echo "TELEGRAM_BOT_TOKEN=$TELEGRAM_BOT_TOKEN"; echo "TELEGRAM_CHAT_ID=$CHAT"; } > "$tmp"
mv "$tmp" "$ENVF"; chmod 600 "$ENVF"
echo "ok: @$user -> chat $CHAT, saved to $ENVF; test message sent"
