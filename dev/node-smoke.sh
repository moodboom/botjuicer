#!/usr/bin/env bash
# node-smoke.sh: curl acceptance for the Node control plane (B1): signup/verify/login, BOOT per user, the nonce gate,
# API gates, throttle, logout. Runs against a fresh temp DB on a free port. Usage: bash dev/node-smoke.sh
set -u
export MAM_SECRETS=/dev/null # never pick up a developer's own secrets file
export MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 # these suites sign up many accounts from 127.0.0.1
export MAM_TWOSTEP_REQUIRED=0 # these members have no authenticator: without this the set-up gate (server/lib/ready.js) refuses every route
export MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp # the suite signs up several members and expects them to be plain members on the low tier and reads the verify links from the log (a fresh install's own defaults: test/lib/fresh-install.test.js)
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1

TMP=$(mktemp -d)
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])')
B="http://localhost:$PORT"
LOG="$TMP/server.log"
MAM_DB="$TMP/t.sqlite" MAM_PORT=$PORT MAM_BASE_URL=$B node server/index.js >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -rf "$TMP"' EXIT

FAILS=0
check() { # check <name> <ok:0|1>
  if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi
}
c() { timeout 5 curl -s "$@"; }                       # guarded curl
code() { c -o /dev/null -w '%{http_code}' "$@"; }     # status only

for _ in $(seq 1 50); do c "$B/healthz" >/dev/null && break; sleep 0.1; done
[ "$(c "$B/healthz")" = '{"ok":true}' ]; check "healthz" $?

PW='correct horse 1'
form_token() { c -c "$1" -b "$1" "$B/login/${2:-}" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//'; }
signup() { # signup <jar> <email> <name>
  local t; t=$(form_token "$1")
  c -b "$1" -c "$1" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=$2" --data-urlencode "name=$3" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"
}
login() { # login <jar> <who> <pwd> -> prints "<status> <redirect_url>"
  local t; t=$(form_token "$1")
  c -b "$1" -c "$1" -o /dev/null -w '%{http_code} %{redirect_url}' -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=$2" --data-urlencode "pwd=$3" --data-urlencode "pwd2=$3" "$B/login/"
}

# --- signup two users, verify through the logged MAIL-LINK lines
signup "$TMP/s1" alice@example.com Alice | grep -q 'We sent a link to'; check "signup alice" $?
signup "$TMP/s2" bob@example.com Bob | grep -q 'We sent a link to'; check "signup bob" $?
L1=$(grep '^MAIL-LINK:' "$LOG" | sed -n 1p | cut -d' ' -f2); L2=$(grep '^MAIL-LINK:' "$LOG" | sed -n 2p | cut -d' ' -f2)
[ -n "$L1" ] && [ -n "$L2" ]; check "two MAIL-LINK lines in the server log" $?
login "$TMP/early" alice@example.com "$PW" | grep -q '^200'; check "login refused before verification" $?
[ "$(code "$L1")" = 302 ]; check "verify alice (302)" $?
[ "$(code "$L2")" = 302 ]; check "verify bob (302)" $?
[ "$(code "$L1")" = 200 ]; check "verify link is single-use" $?

# --- login both (by email, and by login name)
login "$TMP/a" alice@example.com "$PW" | grep -q "^302 $B/app/"; check "login alice by email -> /app/" $?
login "$TMP/b" bob "$PW" | grep -q "^302 $B/app/"; check "login bob by username -> /app/" $?

# --- BOOT per user
ba=$(c -b "$TMP/a" "$B/app/"); bb=$(c -b "$TMP/b" "$B/app/")
echo "$ba" | grep -q '"uid":1,'; check "alice BOOT has her user id (1)" $?
echo "$bb" | grep -q '"uid":2,'; check "bob BOOT has his user id (2)" $?
echo "$ba" | grep -q '"restRoot":"/api/"' && echo "$ba" | grep -q '"user":"Alice"'; check "BOOT restRoot + user name" $?
echo "$ba" | grep -q '"features":{"bridge":false}'; check "member BOOT has features.bridge false" $?
[ "$(code "$B/")" = 200 ]; check "anonymous / serves the public welcome wizard" $?
c -o /dev/null -w '%{redirect_url}' "$B/app/" | grep -q "^$B/login/?redirect_to=http%3A%2F%2F"; check "anonymous /app/ redirects to /login/ with redirect_to" $?
[ "$(c -o /dev/null -w '%{http_code} %{redirect_url}' "$B/login/?action=signup")" = "302 $B/?step=account" ]; check "/login/?action=signup redirects to the wizard account step" $?
c "$B/login/" | grep -q '<a href="/">Create an account</a>'; check "login page links to the wizard (Create an account)" $?

# --- nonce gate + API gates
N=$(c -b "$TMP/a" "$B/app/?bp_nonce=1")
echo "$N" | grep -Eq '^[a-zA-Z0-9]{6,20}$'; check "nonce gate returns a token app.js accepts" $?
[ "$(code "$B/app/?bp_nonce=1")" = 403 ]; check "nonce gate without cookie = 403" $?
J='Content-Type: application/json'
[ "$(code -b "$TMP/a" -H "$J" -H "X-WP-Nonce: $N" -d '{"type":"journal","id":0}' "$B/api/bp/v1/view")" = 200 ]; check "POST view with nonce = 200" $?
[ "$(c -b "$TMP/a" -H "$J" -d '{"type":"journal"}' "$B/api/bp/v1/view" | grep -c rest_cookie_invalid_nonce)" = 1 ]; check "POST view without nonce -> rest_cookie_invalid_nonce" $?
[ "$(code -b "$TMP/a" -H "$J" -d '{"type":"journal"}' "$B/api/bp/v1/view")" = 403 ]; check "POST view without nonce = 403" $?
[ "$(code -b "$TMP/a" -H "$J" -H "X-WP-Nonce: $N" -d '{"type":"bogus"}' "$B/api/bp/v1/view")" = 400 ]; check "POST view bad type = 400" $?
[ "$(code -b "$TMP/a" "$B/api/bp/v1/recents")" = 200 ]; check "GET recents = 200" $?
c -b "$TMP/a" "$B/api/bp/v1/recents" | grep -qE '"theme":"(bitpost|periwinkle|mint|paper|midnight|forest|graphite)"'; check "recents carries theme + app_version" $? # a new member: the default day clock
[ "$(code -b "$TMP/b" -H "X-WP-Nonce: $N" -H "$J" -d '{"type":"journal"}' "$B/api/bp/v1/view")" = 403 ]; check "alice's nonce is useless on bob's session" $?
[ "$(code "$B/api/bp/v1/app-version")" = 200 ]; check "GET app-version without cookie = 200" $?
[ "$(code "$B/api/bp/v1/recents")" = 401 ]; check "GET recents without cookie = 401" $?
c "$B/api/bp/v1/recents" | grep -q rest_not_logged_in; check "401 body code rest_not_logged_in" $?

# --- last view round-trips into BOOT
ba=$(c -b "$TMP/a" "$B/app/"); echo "$ba" | grep -q '"last_view":{"type":"journal","id":0}'; check "last_view appears in BOOT" $?

# --- throttle: 6 bad passwords, the 7th is refused with the throttle message
for i in 1 2 3 4 5 6; do login "$TMP/t" alice@example.com wrong >/dev/null; done
t=$(form_token "$TMP/t")
c -b "$TMP/t" -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=alice@example.com" --data-urlencode "pwd=wrong" --data-urlencode "pwd2=wrong" "$B/login/" | grep -q 'Too many attempts'; check "7th bad password refused with the throttle message" $?
t=$(form_token "$TMP/t")
c -b "$TMP/t" -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=alice@example.com" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/" | grep -q 'Too many attempts'; check "even the right password is refused while locked" $?

# --- logout
LO=$(echo "$ba" | grep -o '"logout":"[^"]*"' | sed 's/"logout":"//;s/"$//')
[ "$(code -b "$TMP/a" -c "$TMP/a" "$LO")" = 302 ]; check "logout link -> 302" $?
c -b "$TMP/a" -o /dev/null -w '%{redirect_url}' "$B/app/" | grep -q "$B/login/?redirect_to="; check "after logout /app/ redirects to /login/" $?
[ "$(code -b "$TMP/a" "$B/api/bp/v1/recents")" = 401 ]; check "after logout the API says 401" $?

echo; [ $FAILS -eq 0 ] && echo "ALL PASS" || echo "$FAILS FAILED"
exit $((FAILS>0))
