#!/usr/bin/env bash
# The session pane after a stop or an ended terminal, and the Stop menu: a throwaway server + member, headless Chromium over CDP, the
# workspace side (claw/* routes, the terminal frame) served by the test itself. Stops both by PID.
#   bash dev/stop-e2e/run.sh   (working files: .mam/tmp/stop-e2e/; renders are copied to the directory RENDERS names, when it is set)
set -u
S="$(cd "$(dirname "$0")" && pwd)"; cd "$S/../.."
ROOT=$PWD; E=$ROOT/.mam/tmp/stop-e2e
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1
export MAM_SECRETS=/dev/null MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 MAM_TWOSTEP_REQUIRED=0 MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp
rm -rf "$E"; mkdir -p "$E/data"
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])')
B=http://localhost:$PORT
MAM_DB="$E/data/t.sqlite" MAM_PORT=$PORT MAM_BASE_URL=$B node server/index.js >"$E/server.log" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
c() { timeout 5 curl -s "$@"; }
for _ in $(seq 1 60); do c "$B/healthz" >/dev/null && break; sleep 0.2; done
PW='correct horse 1'; J="$E/data/jar"
t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
c -b "$J" -c "$J" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=cal@example.com" --data-urlencode "name=Cal" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/" >/dev/null
L=$(grep '^MAM-LINK:\|^MAIL-LINK:' "$E/server.log" | head -1 | cut -d' ' -f2)
c -o /dev/null "$L"
t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
c -b "$J" -c "$J" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=cal@example.com" --data-urlencode "pwd=$PW" "$B/login/"
SID=$(awk '$6=="mam_sess"{print $7}' "$J")
[ -n "$SID" ] || { echo "no session"; tail -5 "$E/server.log"; exit 1; }
BASE=$B SID=$SID E2E_DIR=$E SEED="$ROOT/dev/cal-e2e/seed-sql.mjs" timeout 240 node "$S/stop-e2e.mjs"
rc=$?; echo "exit $rc"; exit $rc
