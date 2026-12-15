#!/usr/bin/env bash
# Secret scanner for a directory tree (the public export, or any checkout). No network, no installs: bash, GNU grep -P,
# find, awk. Exit 0 = clean, 1 = findings, 2 = usage or bad allowlist. Findings never print the secret: rule, file:line,
# and the first characters plus the length.
#
#   scripts/ops/scan-secrets.sh <dir>
#
# Rules: 0x + 64 hex (private key lookalike), bare 64-hex line (key file), 12/24-word lowercase line (BIP39 lookalike),
# Telegram bot token, AWS access key id / secret, PEM private key, GitHub and npm tokens, Cloudflare tunnel secret,
# NAME=value assignments for *SECRET*/*PRIVATE_KEY*/*PASSWORD*/*TOKEN-style names with a literal, non-placeholder value
# (8+ characters, at least one digit; $VAR, <placeholder>, ${...}, function calls and process.env are not literals), and
# files that must never ship (.env*, *.key, *.pem, wallet/keystore files, databases).
#
# Known public values (anvil dev keys, EIP-712 digests, test vectors) are allowed ONLY through the allowlist
# (scripts/ops/secret-scan.allow, or SCAN_ALLOWLIST=path): one `value  # why it is public` per line, the comment is
# mandatory. Values are compared case-insensitively against the matched text (for assignments: the value).
set -uo pipefail

[ $# -eq 1 ] && [ -d "$1" ] || { echo "usage: $0 <dir>" >&2; exit 2; }
DIR=$1
ALLOW_FILE=${SCAN_ALLOWLIST:-$(cd "$(dirname "$0")" && pwd)/secret-scan.allow}
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

# --- allowlist: "value  # comment", comment required ------------------------------------------------------------------
: > "$WORK/allow"
if [ -f "$ALLOW_FILE" ]; then
  n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in ''|'#'*|[[:space:]]*'#'*) continue ;; esac
    if [[ "$line" =~ ^([^#]*[^#[:space:]])[[:space:]]+#[[:space:]]*[^[:space:]] ]]; then
      printf '%s\n' "${BASH_REMATCH[1],,}" >> "$WORK/allow"
    else
      echo "scan-secrets: $ALLOW_FILE:$n: allowlist entry needs '<value>  # reason'" >&2; exit 2
    fi
  done < "$ALLOW_FILE"
fi

# --- content rules: name<TAB>PCRE (\K limits the reported text to the secret itself) --------------------------------
VALUE='[A-Za-z0-9+/_:@%-]'
RULES=(
  "hex64-0x	(?<![0-9A-Fa-f])0x[0-9A-Fa-f]{64}(?![0-9A-Fa-f])"
  "hex64-bare-line	^\s*[\"']?\K[0-9A-Fa-f]{64}(?=[\"']?\s*$)"
  "mnemonic-12-24-words	^\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*[=:]\s*)?[\"'\`]?\K(?:(?:[a-z]{3,8} ){11}|(?:[a-z]{3,8} ){23})[a-z]{3,8}(?=[\"'\`,;]?\s*$)"
  "telegram-bot-token	(?<![0-9])[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])"
  "aws-access-key-id	\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b"
  "aws-secret-key	(?i)aws_?secret_?(?:access_?)?key[\"']?\s*[:=]\s*[\"']?\K[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])"
  "pem-private-key	-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----"
  "github-token	\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b"
  "npm-token	\bnpm_[A-Za-z0-9]{36}\b"
  "cloudflare-tunnel-secret	\"TunnelSecret\"\s*:\s*\"\K[^\"]{8,}"
  "secret-assignment	(?i)\b[A-Z0-9_]*(?:SECRET_KEY|PRIVATE_KEY|BOT_TOKEN|AUTH_TOKEN|API_KEY|ACCESS_KEY|PASSWORD|PASSPHRASE|SECRET)\b[\"']?\s*[:=]\s*[\"']?\K(?![\$<{(]|process\.|env\.)(?=${VALUE}*[0-9])${VALUE}{8,}(?!${VALUE}|[(\[.])"
)

: > "$WORK/hits"
for r in "${RULES[@]}"; do
  name=${r%%$'\t'*}; re=${r#*$'\t'}
  # -I skips binaries; node_modules and .git are never part of what ships
  grep -rIPno --exclude-dir=.git --exclude-dir=node_modules -e "$re" -- "$DIR" 2>/dev/null |
    awk -v rule="$name" -v allow="$WORK/allow" '
      BEGIN { while ((getline v < allow) > 0) ok[v] = 1; trim = "^[\" \t" sprintf("%c", 39) "]+|[\" \t" sprintf("%c", 39) "]+$" }
      {
        # path:line:match (the path may not contain ":" here; the match may)
        i = index($0, ":"); rest = substr($0, i + 1); j = index(rest, ":")
        loc = substr($0, 1, i + j - 1); m = substr(rest, j + 1)
        key = tolower(m); gsub(trim, "", key)
        if (key in ok) next
        printf "%s\t%s\t%s…(%d chars)\n", rule, loc, substr(m, 1, 4), length(m)
      }' >> "$WORK/hits"
done

# --- files that must never ship ----------------------------------------------------------------------------------------
while IFS= read -r f; do
  printf 'forbidden-file\t%s\t(file name)\n' "$f" >> "$WORK/hits"
done < <(find "$DIR" \( -name .git -o -name node_modules \) -prune -o -type f \( \
    -name '.env' -o -name '.env.*' -o -name '*.env' -o -name '*.key' -o -name '*.pem' -o -name '*.p12' -o -name '*.pfx' \
    -o -name '*.keystore' -o -name 'id_rsa*' -o -name 'id_ed25519*' -o -name 'team-wallets*' -o -name '*.db' \
    -o -name '*.db-wal' -o -name '*.db-shm' -o -name '*.sqlite' -o -name '*.gpg' -o -name '*.pass' \) -print |
  grep -vE '\.(example|sample|template)$' | LC_ALL=C sort)

files=$(find "$DIR" \( -name .git -o -name node_modules \) -prune -o -type f -print | wc -l)
if [ -s "$WORK/hits" ]; then
  echo "scan-secrets: FOUND $(wc -l < "$WORK/hits") finding(s) in $DIR ($files files scanned):" >&2
  LC_ALL=C sort "$WORK/hits" | awk -F'\t' '{ printf "  %-22s %s  %s\n", $1, $2, $3 }' >&2
  echo "scan-secrets: public values belong in $ALLOW_FILE with a comment; anything else must be removed" >&2
  exit 1
fi
echo "scan-secrets: clean ($files files scanned, allowlist $(wc -l < "$WORK/allow") values)"
