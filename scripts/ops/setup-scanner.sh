#!/usr/bin/env bash
# Installs or updates the contract scanner under /opt/sealcove-scan: Slither in a virtualenv, static solc builds
# (checked against the sha256 in the official list) and the server, then (re)starts sealcove-scan.service.
# Safe to run again. Needs root, python3-venv, curl and jq. About 450 MB of disk.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
HOME_DIR=/opt/sealcove-scan
SLITHER_VERSION=0.11.6
# verified contracts older than this are refused; newer compilers are picked up by running this again
FIRST_SOLC=19
BASE=https://binaries.soliditylang.org/linux-amd64

mkdir -p "$HOME_DIR/solc"
[ -x "$HOME_DIR/venv/bin/python" ] || python3 -m venv "$HOME_DIR/venv"
"$HOME_DIR/venv/bin/pip" install -q --no-cache-dir "slither-analyzer==$SLITHER_VERSION"

list="$(mktemp)"
trap 'rm -f "$list"' EXIT
curl -fsS --retry 3 --max-time 60 "$BASE/list.json" -o "$list"
jq -r --argjson first "$FIRST_SOLC" '.builds[] | select(.prerelease == null) | select((.version | split(".") | map(tonumber)) >= [0, 8, $first]) | "\(.version) \(.path) \(.sha256)"' "$list" |
  while read -r version path sha; do
    target="$HOME_DIR/solc/$version"
    if [ -x "$target" ] && echo "${sha#0x}  $target" | sha256sum -c --status; then continue; fi
    curl -fsS --retry 3 --max-time 300 "$BASE/$path" -o "$target.part"
    echo "${sha#0x}  $target.part" | sha256sum -c --status || { echo "checksum mismatch for solc $version" >&2; rm -f "$target.part"; exit 1; }
    chmod 755 "$target.part"
    mv "$target.part" "$target"
  done

install -m 644 "$SRC/scanner/scan_server.py" "$HOME_DIR/scan_server.py"
chmod -R a+rX "$HOME_DIR"
install -m 644 "$SRC/deploy/sealcove-scan.service" "$SRC/deploy/sealcove-scan.socket" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q sealcove-scan sealcove-scan.socket
systemctl stop sealcove-scan
systemctl restart sealcove-scan.socket
systemctl start sealcove-scan
echo "scanner ready: $(ls "$HOME_DIR/solc" | wc -l) compilers, $(du -sh "$HOME_DIR" | cut -f1)"
