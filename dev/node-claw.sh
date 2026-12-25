#!/usr/bin/env bash
# node-claw.sh: curl acceptance for the claw routes + the nginx authz gate, docker runtime flagged on (no daemon needed:
# start/kill/sandbox flows are covered by the node tests) so `sandbox` is the one host. A member (alice) is refused
# everywhere; the admin (carol) gets the fake bridge's shapes. Fresh temp DB.
# Usage: bash dev/node-claw.sh
set -u
export MAM_SECRETS=/dev/null # never pick up a developer's own secrets file
export MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 # these suites sign up many accounts from 127.0.0.1
export MAM_TWOSTEP_REQUIRED=0 # these members have no authenticator: without this the set-up gate (server/lib/ready.js) refuses every route
export MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp # the suite signs up several members and expects them to be plain members on the low tier and reads the verify links from the log (a fresh install's own defaults: test/lib/fresh-install.test.js)
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1

TMP=$(mktemp -d)
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])')
B="http://localhost:$PORT"; LOG="$TMP/server.log"; DB="$TMP/t.sqlite"
node dev/stubs/fake-sandbox.js >"$TMP/sb.env" 2>"$TMP/sb.log" &
SB=$!
for _ in $(seq 1 50); do [ -s "$TMP/sb.env" ] && break; sleep 0.1; done
node dev/stubs/fake-whisper.js >"$TMP/wh.env" 2>"$TMP/wh.log" &
WH=$!
for _ in $(seq 1 50); do [ -s "$TMP/wh.env" ] && break; sleep 0.1; done
. "$TMP/wh.env"; export MAM_WHISPER_PORT MAM_WHISPER_DIR   # the fake whisper daemon (transcribe talks to it directly, no bridge)
. "$TMP/sb.env"   # the docker-less member sandboxes: MAM_DOCKER_HOST, MAM_CHATD_URL, MAM_CHATD_SECRET
MAM_DB="$DB" MAM_PORT=$PORT MAM_BASE_URL=$B \
  MAM_RUNTIME=docker MAM_DESCRIBE_CACHE_MS=1000 MAM_CLAUDE_USAGE=1 node server/index.js >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV $SB $WH 2>/dev/null; rm -rf "$TMP"' EXIT

FAILS=0
check() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi; }
c() { timeout 5 curl -s "$@"; }
for _ in $(seq 1 50); do c "$B/healthz" >/dev/null && break; sleep 0.1; done

# --- pure-logic checks (sweep decide(), anchors, authz host, naming)
node dev/claw-unit.js | sed 's/^/  /' | grep -v '^  PASS'; [ "${PIPESTATUS[0]}" -eq 0 ]; check "unit checks (dev/claw-unit.js)" $?

# --- accounts: alice member, carol admin
PW='correct horse 1'
form_token() { c -c "$1" -b "$1" "$B/login/${2:-}" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//'; }
signup() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=$2" --data-urlencode "name=$3" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
login() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=$2" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
signup "$TMP/s1" alice@example.com Alice; signup "$TMP/s3" carol@example.com Carol
for n in 1 2; do c -o /dev/null "$(grep '^MAIL-LINK:' "$LOG" | sed -n ${n}p | cut -d' ' -f2)"; done
MAM_DB="$DB" node server/cli.js promote carol@example.com >/dev/null
login "$TMP/a" alice@example.com; login "$TMP/c" carol@example.com
NA=$(c -b "$TMP/a" "$B/app/?bp_nonce=1"); NC=$(c -b "$TMP/c" "$B/app/?bp_nonce=1")
[ -n "$NA" ] && [ -n "$NC" ]; check "alice (member) and carol (admin) logged in" $?

BODY=""; CODE=""
rq() {
  local who=$1 m=$2 p=$3 d=${4:-} n; case $who in a) n=$NA;; *) n=$NC;; esac
  local out
  if [ -n "$d" ]; then out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -H 'Content-Type: application/json' -d "$d" -w '\n%{http_code}' "$B/api/bp/v1/$p")
  else out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -w '\n%{http_code}' "$B/api/bp/v1/$p"); fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}
jv() { printf '%s' "$BODY" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
is() { [ "$(jv "$1")" = "$2" ]; }

# --- the member is refused on every admin route
ROUTES="GET:claw/sessions POST:claw/start GET:claw/sandbox POST:claw/sandbox/stop POST:claw/sandbox/sweep POST:claw/kill POST:claw/stop POST:claw/upload POST:claw/sync GET:claw/buffer GET:claw/health POST:transcribe GET:claude/usage POST:claw/heal GET:claw/model"
BAD=0
for r in $ROUTES; do rq a "${r%%:*}" "${r#*:}" '{}'; if [ "$CODE" != 403 ] || ! is 'd["code"]' bp_feature_off; then echo "  member ${r}: $CODE $BODY"; BAD=$((BAD+1)); fi; done
[ "$BAD" -eq 0 ]; check "member: 403 bp_feature_off on every admin route" $?
rq a GET claw/authz; [ "$CODE" = 403 ] && is 'd["code"]' bp_claw_forbidden; check "member: REST claw/authz = 403 bp_claw_forbidden" $?
[ "$(c -o /dev/null -w '%{http_code}' -b "$TMP/a" "$B/_claw_authz?host=sandbox")" = 403 ]; check "member: /_claw_authz = 403" $?
[ "$(c -o /dev/null -w '%{http_code}' "$B/_claw_authz?host=sandbox")" = 403 ]; check "no cookie: /_claw_authz = 403" $?
c -o /dev/null -w '%{http_code}' "$B/api/bp/v1/claw/authz" | grep -q 403; check "no cookie: REST claw/authz = 403 (open route, not 401)" $?

# --- the admin: start validation (the start/kill flows themselves are covered by the node tests)
rq c POST claw/start '{"project":"p","host":"nope"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_claw_host; check "admin: claw/start unknown host = 400 bp_claw_host" $?
rq c POST claw/start '{"project":"bad path!","host":"sandbox"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_claw_charset; check "admin: claw/start bad charset = 400" $?
rq c POST claw/start '{"host":"sandbox"}'; [ "$CODE" = 400 ]; check "admin: claw/start without project = 400" $?
rq c POST claw/kill '{"host":"sandbox","session":"bash"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_claw_session; check "admin: claw/kill refuses a non claude-* name (400 bp_claw_session)" $?
rq c POST claw/stop '{"host":"sandbox","session":"claude-demo-abc12345"}'; is 'd["ok"]' True; check "admin: claw/stop (arm checkpoint&stop) ok" $?
rq c POST claw/stop '{"host":"sandbox","session":"$(evil)"}'; [ "$CODE" = 400 ]; check "admin: claw/stop shell-ish name = 400" $?

# --- model, usage, stuck, mem, sync, buffer, health
rq c GET "claw/model?host=sandbox&cwd=/x&session=claude-a-1"; is '[d["model"],d["echo_session"]]' "['fake-model-1', 'claude-a-1']"; check "admin: claw/model shape + session passthrough" $?
rq c GET "claw/model?host=sandbox"; [ "$CODE" = 400 ] && is 'd["code"]' bp_model_bad; check "admin: claw/model without cwd = 400" $?
rq c GET claude/usage; is '[d["five_hour"], d["anchors"], "fetched_at" in d]' "[0.4, {}, True]"; check "admin: claude/usage shape (+anchors {}, fetched_at)" $?
rq c GET "claude/usage?fresh=1"; is 'd["seven_day"]' 0.2; check "admin: claude/usage?fresh=1" $?
rq c POST claw/sync '{"project":"grp/p","host":"sandbox"}'; is '[d["ok"],d["output"]]' "[True, 'synced grp/p']"; check "admin: claw/sync { ok, output }" $?
rq c GET "claw/buffer?host=sandbox&session=claude-a-1&sel=1"; is '[d["ok"],d["text"]]' "[True, 'claw_selection']"; check "admin: claw/buffer?sel=1 -> claw_selection" $?
rq c GET "claw/buffer?host=sandbox&session=claude-a-1"; is 'd["text"]' claw_buffer; check "admin: claw/buffer -> claw_buffer" $?
rq c GET "claw/health?host=sandbox&session=claude-a-1"; is 'd["raw"]' EXISTS=1; check "admin: claw/health { ok, raw }" $?
rq c GET "claw/health?host=sandbox"; [ "$CODE" = 400 ]; check "admin: claw/health without session = 400" $?
rq c POST claw/heal '{"host":"sandbox","session":"claude-a-1","cwd":"/x","model":"opus[1m]"}'; is '[d["op"],d["model"]]' "['claw_heal', 'opus[1m]']"; check "admin: claw/heal passes a charset-valid model" $?
rq c POST claw/heal '{"host":"sandbox","session":"claude-a-1","cwd":"/x","model":"a b;c"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_heal_model; check "admin: claw/heal rejects a bad model (400)" $?


# --- upload / transcribe (JSON as app.js sends it, and multipart)
rq c POST claw/upload '{"host":"sandbox","name":"my shot.png","data":"aGVsbG8="}'; is '[d["ok"],d["path"]]' "[True, '/tmp/up/my-shot.png']"; check "admin: claw/upload JSON, name sanitized" $?
rq c POST claw/upload '{"host":"sandbox","name":"x.png","data":"not base64!"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_claw_data; check "admin: claw/upload bad data = 400" $?
rq c POST claw/upload '{"host":"sandbox","name":"..","data":"aGk="}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_claw_name; check "admin: claw/upload bad name = 400" $?
python3 -c "import json;print(json.dumps({'host':'sandbox','name':'big.png','data':'A'*(3*1024*1024)}))" > "$TMP/big.json"
OUT=$(c -b "$TMP/c" -X POST -H "X-WP-Nonce: $NC" -H 'Content-Type: application/json' --data-binary @"$TMP/big.json" -w '\n%{http_code}' "$B/api/bp/v1/claw/upload"); [ "${OUT##*$'\n'}" = 200 ]; check "admin: claw/upload accepts a 3 MiB body (above Fastify's 1 MiB default)" $?
# the route takes only a real WAV (RIFF....WAVE, 44-byte header; lib/media.js isWav, since the 2026-12-13 voice budget): a 16 kHz
# mono 16-bit header + 4 sample bytes. The fake whisper answers "hello <file bytes>": 48 for the file, 44 for the bare header below.
python3 -c 'import struct,sys;sys.stdout.buffer.write(b"RIFF"+struct.pack("<I",40)+b"WAVEfmt "+struct.pack("<IHHIIHH",16,1,1,16000,32000,2,16)+b"data"+struct.pack("<I",4)+bytes(4))' > "$TMP/clip.wav"
WAV44=$(head -c 44 "$TMP/clip.wav" | base64 -w0)
printf 'png' > "$TMP/up.png"; OUT=$(c -b "$TMP/c" -X POST -H "X-WP-Nonce: $NC" -F host=sandbox -F "data=@$TMP/up.png" -w '\n%{http_code}' "$B/api/bp/v1/claw/upload"); BODY=${OUT%$'\n'*}; CODE=${OUT##*$'\n'}
[ "$CODE" = 200 ] && is 'd["path"]' /tmp/up/up.png; check "admin: claw/upload multipart (file name becomes the name)" $?
rq c POST transcribe "{\"data\":\"$WAV44\"}"; is '[d["ok"],d["text"]]' "[True, 'hello 44']"; check "admin: transcribe { ok, text }" $?
rq c POST transcribe '{"data":"UklGRg=="}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_tx_data; check "admin: transcribe not a WAV = 400" $?
rq c POST transcribe '{"data":"%%%"}'; [ "$CODE" = 400 ] && is 'd["code"]' bp_tx_data; check "admin: transcribe bad audio = 400" $?
OUT=$(c -b "$TMP/c" -X POST -H "X-WP-Nonce: $NC" -F "data=@$TMP/clip.wav" -w '\n%{http_code}' "$B/api/bp/v1/transcribe"); BODY=${OUT%$'\n'*}; CODE=${OUT##*$'\n'}
[ "$CODE" = 200 ] && is 'd["text"]' "hello 48"; check "admin: transcribe multipart" $?



# --- the nginx gate (needs NO container running: drop the pre-seeded fake sandboxes)
for n in $(seq 1 20); do timeout 2 curl -s -o /dev/null --unix-socket "${MAM_DOCKER_HOST#unix://}" -X DELETE "http://x/containers/mam-sandbox-u$n"; done
sleep 1.3   # the app's describe cache (MAM_DESCRIBE_CACHE_MS=1000 above; 15 s in production)
G() { c -b "$TMP/c" -D - -o /dev/null "$@"; }
[ "$(c -b "$TMP/c" -o /dev/null -w '%{http_code}' "$B/_claw_authz?host=nope")" = 403 ]; check "gate: admin + unknown host -> 403" $?
[ "$(c -b "$TMP/c" -o /dev/null -w '%{http_code}' "$B/_claw_authz?host=sandbox")" = 403 ]; check "gate: sandbox host, no container running -> 403" $?
[ "$(c -b "$TMP/c" -o /dev/null -w '%{http_code}' "$B/_claw_authz")" = 403 ]; check "gate: no host -> 403" $?
G "$B/_claw_authz?host=sandbox" | tr -d '\r' | grep -qi '^cache-control: no-store'; check "gate: Cache-Control no-store" $?

# --- BOOT carries the host lists
c -b "$TMP/c" "$B/app/" | grep -q '"claw_hosts":\["sandbox"\]'; check "BOOT: claw_hosts" $?

echo "---"; [ "$FAILS" -eq 0 ] && echo "ALL PASS" || echo "$FAILS FAILED"
exit $((FAILS>0))
