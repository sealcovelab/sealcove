#!/usr/bin/env bash
# Called by sealcove-alert@<unit>.service when a SeaLCove unit fails. Logs the failure and sends it to every configured
# alert channel (Telegram and/or webhook, see lib-alert.sh and ~/.sealcove/alert.env).
set -uo pipefail
. "$(dirname "$0")/lib-alert.sh"
UNIT="${1:?unit name}"
LOG="$HOME/.sealcove/alerts.log"
tail="$(journalctl -u "$UNIT" -n 4 --no-pager -o cat 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
msg="SeaLCove unit FAILED on $(hostname): $UNIT — ${tail:-no journal output}"
echo "$(date -u +%FT%TZ) $msg" >> "$LOG"
echo "$msg" >&2
send_alert "$msg" || [ $? = 2 ]
