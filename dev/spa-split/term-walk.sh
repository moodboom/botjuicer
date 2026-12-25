#!/usr/bin/env bash
# term-walk.sh <name> <checkout root> [1|2|3]: a throwaway server of that checkout (own port, own sqlite) + dev/spa-split/term-walk.mjs against it.
# Output: .mam/tmp/term-walk/<name>/transcript.txt (+ screenshots, server.log). About 2.5 minutes for walk 1, 1 minute for walk 2.
# Compare two checkouts (e.g. this one and `git archive <commit> | tar -x -C .mam/tmp/pre`, with node_modules linked into it):
#   bash dev/spa-split/term-walk.sh new . && bash dev/spa-split/term-walk.sh pre .mam/tmp/pre
#   diff <(grep -v 'WebSocket connection to' .mam/tmp/term-walk/pre/transcript.txt) <(grep -v 'WebSocket connection to' .mam/tmp/term-walk/new/transcript.txt)
# Lines starting with "  !! " are console errors and exceptions; the 403 / 404 of claude/usage, projects/active-host and github/repo and the
# walk's own refused test socket are expected on a server without a workspace.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"; NAME=$1; ROOT="$(cd "$2" && pwd)"; D=$REPO/.mam/tmp/term-walk/$NAME
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1
export MAM_SECRETS=/dev/null MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 MAM_TWOSTEP_REQUIRED=0
c() { timeout 5 curl -s "$@"; }
rm -rf "$D"; mkdir -p "$D/data"; J="$D/data/jar"; PW='correct horse 1'
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])'); B=http://localhost:$PORT
cd "$ROOT"
MAM_DB="$D/data/t.sqlite" MAM_PORT=$PORT MAM_BASE_URL=$B node server/index.js >"$D/server.log" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
for _ in $(seq 1 100); do c "$B/healthz" >/dev/null && break; sleep 0.1; done
t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
c -b "$J" -c "$J" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=cal@example.com" --data-urlencode "name=Cal" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/" >/dev/null
L=$(grep '^MAM-LINK:\|^MAIL-LINK:' "$D/server.log" | head -1 | cut -d' ' -f2)
c -o /dev/null "$L"
t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
c -b "$J" -c "$J" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=cal@example.com" --data-urlencode "pwd=$PW" "$B/login/"
SID=$(awk '$6=="mam_sess"{print $7}' "$J")
[ -n "$SID" ] || { echo "no session"; tail -5 "$D/server.log"; exit 1; }
BASE=$B SID=$SID OUT=$D ROOT=$ROOT SEED=$REPO/dev/cal-e2e/seed-sql.mjs MAM_DB="$D/data/t.sqlite" WALK=${3:-1} timeout 400 node "$HERE/term-walk.mjs" 2>&1 | tail -5
echo "exit ${PIPESTATUS[0]}"
