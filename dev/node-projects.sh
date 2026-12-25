#!/usr/bin/env bash
# node-projects.sh: curl acceptance for B3 (GitHub OAuth + projects + bridge): a stub GitHub, a fake bridge, three
# accounts (alice connects, bob never does, carol is admin). Fresh temp DB on free ports.
# Usage: bash dev/node-projects.sh
set -u
export MAM_SECRETS=/dev/null # never pick up a developer's own secrets file
export MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 # these suites sign up many accounts from 127.0.0.1
export MAM_TWOSTEP_REQUIRED=0 # these members have no authenticator: without this the set-up gate (server/lib/ready.js) refuses every route
export MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp # the suite signs up several members and expects them to be plain members on the low tier and reads the verify links from the log (a fresh install's own defaults: test/lib/fresh-install.test.js)
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1

TMP=$(mktemp -d)
freeport() { python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])'; }
LOG="$TMP/server.log"; DB="$TMP/t.sqlite"
SRV=""; STUB=""; SB=""
trap 'kill $SRV $STUB $SB 2>/dev/null; rm -rf "$TMP"' EXIT
node dev/stubs/fake-sandbox.js >"$TMP/sb.env" 2>"$TMP/sb.log" &
SB=$!
for _ in $(seq 1 50); do [ -s "$TMP/sb.env" ] && break; sleep 0.1; done
. "$TMP/sb.env"   # the docker-less member sandboxes: MAM_DOCKER_HOST, MAM_CHATD_URL, MAM_CHATD_SECRET
c() { timeout 5 curl -s "$@"; }
# A port that was free when it was picked can be taken before the process binds it (another checkout's suite, any listen(0) beside
# this one). The process then dies, and a healthz answer on that port is ANOTHER server's: every check would judge the wrong app. So
# the start is only accepted while BOTH of our own processes are alive and answering; otherwise new ports, at most 5 times.
UP=""
for _try in 1 2 3 4 5; do
  PORT=$(freeport); GHPORT=$(freeport)
  B="http://localhost:$PORT"; GH="http://127.0.0.1:$GHPORT"
  node dev/stubs/github-stub.js "$GHPORT" >"$TMP/stub.log" 2>&1 &
  STUB=$!
  rm -f "$DB" "$DB"-wal "$DB"-shm
  MAM_DB="$DB" MAM_PORT=$PORT MAM_BASE_URL=$B MAM_GITHUB_CLIENT_ID=cid MAM_GITHUB_CLIENT_SECRET=csecret \
    MAM_GITHUB_API="$GH" MAM_GITHUB_OAUTH="$GH" \
    MAM_RUNTIME=docker node server/index.js >"$LOG" 2>&1 &
  SRV=$!
  for _ in $(seq 1 50); do
    kill -0 "$SRV" 2>/dev/null && kill -0 "$STUB" 2>/dev/null || break
    if c "$B/healthz" >/dev/null && c "$GH/__stub/revoked" >/dev/null; then UP=1; break; fi
    sleep 0.1
  done
  [ -n "$UP" ] && kill -0 "$SRV" 2>/dev/null && kill -0 "$STUB" 2>/dev/null && break
  UP=""; kill "$SRV" "$STUB" 2>/dev/null; wait "$SRV" "$STUB" 2>/dev/null
done
[ -n "$UP" ] || { echo "FAIL the app or the GitHub stand-in did not start on a port of its own (5 tries): $(tail -n 2 "$LOG" | cut -c1-200)"; exit 1; }

FAILS=0
check() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi; }

# --- accounts
PW='correct horse 1'
form_token() { c -c "$1" -b "$1" "$B/login/${2:-}" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//'; }
signup() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=$2" --data-urlencode "name=$3" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
login() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=$2" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
signup "$TMP/s1" alice@example.com Alice; signup "$TMP/s2" bob@example.com Bob; signup "$TMP/s3" carol@example.com Carol
for n in 1 2 3; do c -o /dev/null "$(grep '^MAIL-LINK:' "$LOG" | sed -n ${n}p | cut -d' ' -f2)"; done
MAM_DB="$DB" node server/cli.js promote carol@example.com >/dev/null
login "$TMP/a" alice@example.com; login "$TMP/b" bob@example.com; login "$TMP/c" carol@example.com
NA=$(c -b "$TMP/a" "$B/app/?bp_nonce=1"); NB=$(c -b "$TMP/b" "$B/app/?bp_nonce=1"); NC=$(c -b "$TMP/c" "$B/app/?bp_nonce=1")
[ -n "$NA" ] && [ -n "$NB" ] && [ -n "$NC" ]; check "alice, bob, carol(admin) logged in" $?

BODY=""; CODE=""
rq() {
  local who=$1 m=$2 p=$3 d=${4:-} n; case $who in a) n=$NA;; b) n=$NB;; *) n=$NC;; esac
  local out
  if [ -n "$d" ]; then out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -H 'Content-Type: application/json' -d "$d" -w '\n%{http_code}' "$B/api/bp/v1/$p")
  else out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -w '\n%{http_code}' "$B/api/bp/v1/$p"); fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}
jv() { printf '%s' "$BODY" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
is() { [ "$(jv "$1")" = "$2" ]; }
kv() { MAM_DB="$DB" node -e "
const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.MAM_DB);
const r=d.prepare('SELECT value FROM user_kv WHERE user_id=(SELECT id FROM users WHERE email=?) AND key=?').get('$1','$2');
process.stdout.write(r?r.value:'')"; }

# --- GitHub: before connecting
rq a GET github/status; is '[d["configured"],d["connected"],d["login"]]' "[True, False, '']"; check "A status: configured, not connected" $?
rq a GET projects/tree; [ "$CODE" = 403 ] && is 'd["code"]' bp_gh_not_connected; check "A projects/tree without GitHub = 403 bp_gh_not_connected" $?
rq a GET github/repos; [ "$CODE" = 403 ]; check "A github/repos without GitHub = 403" $?

# --- A connects through the stub
rq a GET github/connect; URL=$(jv 'd["url"]')
case "$URL" in "$GH/login/oauth/authorize?"*) true;; *) false;; esac; check "connect returns the (stub) authorize URL" $?
CB=$(c -o /dev/null -w '%{redirect_url}' "$URL")
case "$CB" in "$B/app/github/callback?code=stubcode&state="*) true;; *) false;; esac; check "authorize page redirects to our callback with code+state" $?
R=$(c -o /dev/null -b "$TMP/b" -w '%{http_code} %{redirect_url}' "$CB")
[ "$R" = "302 $B/app/?github=error%3Astate" ]; check "B replaying A's callback (wrong state) = 302 error:state [$R]" $?
R=$(c -o /dev/null -b "$TMP/a" -w '%{http_code} %{redirect_url}' "$CB")
[ "$R" = "302 $B/app/?github=connected" ]; check "A callback = 302 /app/?github=connected [$R]" $?
R=$(c -o /dev/null -b "$TMP/a" -w '%{http_code} %{redirect_url}' "$CB")
[ "$R" = "302 $B/app/?github=error%3Astate" ]; check "state is single-use (replay = error:state)" $?
R=$(c -o /dev/null -w '%{http_code} %{redirect_url}' "$CB")
case "$R" in "302 $B/login/?redirect_to="*) true;; *) false;; esac; check "callback without a session bounces to login" $?
rq a GET github/status; is '[d["connected"],d["login"]]' "[True, 'octoalice']"; check "A status: connected as octoalice" $?
V=$(kv alice@example.com github_token); [ -n "$V" ] && ! printf '%s' "$V" | grep -q gho_stubtoken; check "token is stored sealed (no plaintext) in user_kv" $?
V=$(kv alice@example.com github); printf '%s' "$V" | grep -q octoalice && printf '%s' "$V" | grep -q avatars.example; check "login + avatar remembered in user_kv" $?
BOOTJ=$(c -b "$TMP/a" "$B/app/" | grep -o '"github":{[^}]*}')
[ "$BOOTJ" = '"github":{"configured":true,"connected":true,"login":"octoalice"}' ]; check "BOOT.github reflects the connection" $?

# --- repos and issues shapes
# the project list is REGISTERED projects only (owner 2026-11-11): a GitHub repo shows once it is in the registry, with its GitHub id
rq a GET github/repos; [ "$CODE" = 403 ] || is 'len(d)' "0"; check "repos: a GitHub repo is not a project until it is added" $?
rq a POST projects/registry '{"project":"notes"}'; rq a POST projects/registry '{"project":"acme-org/tools"}'
rq a GET github/repos
is 'sorted(d[0].keys())' "['archived', 'board_url', 'clone_url', 'description', 'full_name', 'id', 'name', 'name_depth', 'owner', 'owner_id', 'path', 'pushed_at', 'registry', 'remote', 'seat2', 'ssh_url', 'task', 'title', 'web_url']"; check "repos: PHP key set + registry fields (+ task, title, name_depth since the unified task)" $?
is '[(r["id"],r["path"]) for r in d]' "[(11, 'notes'), (12, 'acme-org/tools')]"; check "repos: own repo top-level, org repo owner/name, archived left out" $?
rq a DELETE 'projects/registry?project=notes'; rq a DELETE 'projects/registry?project=acme-org/tools'
rq a GET github/repo/11/issues
is '[sorted(d[0].keys()),len(d),d[0]["labels"]]' "[['iid', 'labels', 'state', 'title', 'updated_at', 'web_url'], 1, ['bug', 'plain']]"; check "issues: shape, PRs excluded, labels flattened" $?
rq a GET github/repo/999/issues; [ "$CODE" = 404 ]; check "issues for an unknown repo = 404" $?

# --- B is untouched
rq b GET github/status; is '[d["connected"],d["login"]]' "[False, '']"; check "B never connected, sees nothing of A" $?
rq b GET github/repos; [ "$CODE" = 403 ]; check "B github/repos = 403 not connected" $?
rq b GET github/repo/11/issues; [ "$CODE" = 403 ]; check "B cannot read A's repo issues" $?

# --- projects over A's GitHub
rq a GET projects/tree
is '[d["groups"],d["projects"],len(d["github_repos"]),d["github_repos"][2]["archived"],[o["path"] for o in d["github_owners"]]]' "[[], [], 3, True, ['octoalice', 'acme-org']]"; check "tree: no registry = no folders/projects; GitHub repos (incl. archived) in github_repos, owners listed" $?
rq a POST projects/create '{"name":"My New Proj","namespace_id":1001,"description":"d","todo":"- [ ] seed"}'
is '[d["ok"],d["id"],d["full_path"]]' "[True, 99, 'octoalice/my-new-proj']" ; check "create: slug repo under the user namespace (scaffold PUTs accepted)" $?
rq a POST projects/create '{"name":"x","namespace_id":5}'; [ "$CODE" = 400 ]; check "create: foreign namespace = 400" $?
rq a POST projects/create '{}'; [ "$CODE" = 400 ]; check "create: missing name = 400" $?
rq a POST projects/11/edit '{"description":"new"}'; is 'd["ok"]' True; check "edit: ok" $?
rq a POST projects/11/transfer '{"namespace_id":2002}'; is 'd["full_path"]' acme-org/notes; check "transfer: full_path in the new namespace" $?
rq b POST projects/11/edit '{"description":"x"}'; [ "$CODE" = 403 ]; check "B cannot edit A's repo (not connected)" $?

# --- links/targets lists project nodes for the connected member only
rq a GET links/targets; is '[(p["id"],p["path"]) for p in d["projects"]]' "[(11, 'notes'), (12, 'acme-org/tools')]"; check "A links/targets lists project nodes" $?
rq b GET links/targets; is 'd["projects"]' "[]"; check "B links/targets has no project nodes" $?
rq a GET graph; is '[(n["id"],n["title"]) for n in d["nodes"] if n["type"]=="project"]' "[(11, 'notes'), (12, 'tools')]"; check "A graph includes project nodes (shown by name, never by path)" $?

# --- admin-only bridge routes
for spec in "GET projects/active-host?project=notes" "POST projects/active-host {}" "GET projects/files?project=notes" "GET projects/file?project=notes&path=a"; do
  set -- $spec; rq a "$1" "$2" "${3:-}"
  [ "$CODE" = 403 ] && is 'd["code"]' bp_feature_off; check "member A: $1 $2 = 403 bp_feature_off" $?
done

# --- the steps file is gone: 410 for any signed-in caller (no sandbox gate, no bridge call)
for spec in "GET projects/todo?project=notes&host=sandbox" "POST projects/todo {}" "POST projects/todo/archive {}" "POST projects/todo/migrate {}"; do
  for who in a c; do
    set -- $spec; rq $who "$1" "$2" "${3:-}"
    [ "$CODE" = 410 ] && is 'd["code"]' bp_steps_file_gone; check "$who: $1 $2 = 410 bp_steps_file_gone" $?
  done
done

# --- active-host per user
rq c POST projects/active-host '{"project":"notes","host":"sandbox"}'; is '[d["ok"],d["host"]]' "[True, 'sandbox']"; check "admin: active-host POST" $?
rq c GET "projects/active-host?project=notes"; is 'd["host"]' sandbox; check "admin: active-host GET round-trips" $?
rq c POST projects/active-host '{"project":"notes","host":"zzz"}'; [ "$CODE" = 400 ]; check "admin: active-host unknown host = 400" $?
rq c GET "projects/active-host?project=other"; is 'd["host"]' ""; check "admin: active-host is per project ('' when unset)" $?

# --- disconnect
rq a POST github/disconnect; is 'd["ok"]' True; check "A disconnect ok" $?
rq a GET github/status; is '[d["connected"],d["login"]]' "[False, '']"; check "A status: disconnected" $?
[ -z "$(kv alice@example.com github_token)" ] && [ -z "$(kv alice@example.com github)" ]; check "token + meta gone from user_kv" $?
[ "$(c "$GH/__stub/revoked")" = '["gho_stubtoken"]' ]; check "grant revoked at GitHub on disconnect" $?
rq a GET github/repos; [ "$CODE" = 403 ]; check "A repos after disconnect = 403" $?
rq a GET links/targets; is 'd["projects"]' "[]"; check "A links/targets: no project nodes after disconnect" $?

echo "---"; [ "$FAILS" -eq 0 ] && echo "ALL PASS" || echo "$FAILS FAILED"
exit $((FAILS>0))
