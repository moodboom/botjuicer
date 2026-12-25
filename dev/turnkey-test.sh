#!/usr/bin/env bash
# dev/turnkey-test.sh - the fresh-clone turnkey run (docs/design/layering.md): what a stranger does with the public tree, done
# by a script on a Docker host, under names of its own, and removed again.
#
#   public tree (dev/public-export.sh --no-check: committed files, no site/, no history)
#     -> deploy/local/up.sh, the one command, under its own compose project, port, workspace prefix, network and image names
#     -> /healthz
#     -> sign-up through the welcome page; the page itself shows the confirm link (localhost, no mail); the link signs in
#     -> that first account is the admin, and sign-up is closed for the next visitor
#     -> the API refuses the member until two-step is set up; the test sets it up as an authenticator app would
#     -> a task round-trip (create, list)
#     -> a workspace starts and its terminal answers through the edge (Claude is NOT signed in: the test stops at the sign-in terminal)
#     -> everything of the test is removed: containers, volumes, networks, images, firewall chains, the copy of the tree
#
#   dev/turnkey-test.sh                       on this machine's Docker
#   dev/turnkey-test.sh --site <name>        on the build host of site/sites/<name>/site.env (MAM_BUILD_HOST; or --host H, or
#                                             MAM_SITE_FILE): the tree travels there as a tar over ssh into a new temp directory
#   --port P (8189)   --project NAME (turnkey)   --prefix NAME (turnkey: workspaces turnkey-sandbox-u<n>, bridges turnkey-sbx)
#   --net A.B (172.31: the first two octets of the two workspace subnets)
#   --node docker     build as on a machine without Node (deploy/local/up.sh then uses the node image)
#   --keep            leave the stack running and the tree in place (the last lines say how to remove them)
#   --force           run although the host is short of memory or busy
#
# RUN IT IN THE BACKGROUND: the first run builds the workspace image (many minutes) and the app image. It refuses to start when the
# host has under 3 GB of memory available or a load above its core count (--force), and when ANYTHING with its names exists already
# (a container, volume, network or image of the project or the prefix, something listening on the port, a Docker network in its
# subnets): what it removes at the end is therefore only what it made itself. Needs on the Docker host: bash, curl, python3, docker
# with compose. One line per check; the last line is TURNKEY PASS or TURNKEY FAIL (<n>). The long output of the install is
# <tree>/up.log on the Docker host (shown in part when the install fails).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST=''; PORT=8189; PROJ=turnkey; PFX=turnkey; NET=172.31; KEEP=0; FORCE=0; NODE=''
while [ $# -gt 0 ]; do
	case "$1" in
		--host) HOST="$2"; shift 2 ;;
		--site) MAM_SITE_FILE="$ROOT/site/sites/$2/site.env"; shift 2 ;;
		--port) PORT="$2"; shift 2 ;;
		--project) PROJ="$2"; shift 2 ;;
		--prefix) PFX="$2"; shift 2 ;;
		--net) NET="$2"; shift 2 ;;
		--node) NODE="$2"; shift 2 ;;
		--keep) KEEP=1; shift ;;
		--force) FORCE=1; shift ;;
		-h|--help) sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done
. "$ROOT/deploy/site-values.sh"; mam_site_load || exit 2
HOST="${HOST:-${MAM_BUILD_HOST:-local}}"
bad() { echo "turnkey-test: $1" >&2; exit 2; }
case "$PORT" in ''|*[!0-9]*) bad "--port is a number" ;; esac
case "$NET" in [0-9]*.[0-9]*) ;; *) bad "--net is two octets, like 172.31" ;; esac
case "$NET" in *[!0-9.]*|*.*.*) bad "--net is two octets, like 172.31" ;; esac
for n in "$PROJ" "$PFX"; do case "$n" in ''|[!a-z]*|*[!a-z0-9]*) bad "--project and --prefix are lower-case letters and digits, a letter first" ;; esac; done
[ "${#PFX}" -le 10 ] || bad "--prefix is at most 10 characters (it names a network interface)"
# the names of the real stacks on that host are never a test's: MAM_REAL_PROJECTS and MAM_REAL_PREFIXES (space separated; environment
# or the site file) and the site's own MAM_COMPOSE_PROJECT. A project of that name that is already there is refused further down too.
for n in ${MAM_REAL_PROJECTS:-} ${MAM_COMPOSE_PROJECT:-}; do [ "$PROJ" != "$n" ] || bad "--project $PROJ is the name of a real stack"; done
for n in ${MAM_REAL_PREFIXES:-}; do [ "$PFX" != "$n" ] || bad "--prefix $PFX is the prefix of a real stack"; done
case "$NODE" in ''|docker) ;; *) bad "--node takes: docker" ;; esac
case "$HOST" in *[!A-Za-z0-9._@-]*) bad "bad --host" ;; esac

# 1. the public tree, from committed files only
EXP="$ROOT/.mam/tmp/turnkey/export"
rm -rf "$ROOT/.mam/tmp/turnkey"; mkdir -p "$ROOT/.mam/tmp/turnkey"
bash "$ROOT/dev/public-export.sh" --no-check "$EXP" | tail -1 || { echo "TURNKEY FAIL (the export)"; exit 1; }
[ -x "$EXP/deploy/local/up.sh" ] || { echo "TURNKEY FAIL (the export holds no deploy/local/up.sh)"; exit 1; }
[ ! -e "$EXP/site" ] || { echo "TURNKEY FAIL (the export holds site/)"; exit 1; }

# 2. the half that runs on the Docker host, inside the tree (a fixed script on stdin; the values above were checked)
remote_script() { cat <<'REMOTE'
set -u   # no pipefail here: `... | grep -q` ends the pipe early on a match, and the writer's SIGPIPE would read as a failed check
DIR="$1"; PROJ="$2"; PORT="$3"; PFX="$4"; NET="$5"; KEEP="$6"; FORCE="$7"; NODE="$8"
cd "$DIR" || { echo "TURNKEY FAIL (no tree at $DIR)"; exit 1; }
B="http://localhost:$PORT"; APPIMG="$PFX/mam-app:test"; SBXIMG="$PFX/mam-sandbox:test"
T="$DIR/.turnkey"; mkdir -p "$T"; JAR="$T/jar"
FAILS=0
check() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi; }
c() { timeout 20 curl -s "$@"; }
code() { c -o /dev/null -w '%{http_code}' "$@"; }
py() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
C() { docker compose --project-directory "$DIR/dev" -p "$PROJ" -f "$DIR/dev/compose.yml" "$@" </dev/null; }
for t in docker curl python3; do command -v "$t" >/dev/null 2>&1 || { echo "TURNKEY FAIL ($t is not installed on this host)"; exit 1; }; done

# ---- before anything is made: the host has room, and nothing with our names exists
avail=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo); cores=$(nproc); load=$(cut -d' ' -f1 /proc/loadavg)
echo "host: ${avail} MB available, load $load on $cores cores"
if [ "$FORCE" != 1 ]; then
	[ "$avail" -ge 3000 ] || { echo "TURNKEY REFUSED: under 3000 MB of memory available (--force runs anyway)"; exit 3; }
	awk -v l="$load" -v n="$cores" 'BEGIN { exit !(l <= n) }' || { echo "TURNKEY REFUSED: the load is above the core count (--force runs anyway)"; exit 3; }
fi
mine_containers() { docker ps -aq --filter "name=^${PROJ}-" --filter "label=com.docker.compose.project=${PROJ}"; docker ps -aq --filter "name=^${PFX}-sandbox-"; docker ps -aq --filter "name=^${PFX}-quota-"; }
mine_volumes() { docker volume ls -q | grep -E "^(${PROJ}_|${PFX}-home-u[0-9]+$|${PFX}-claude$)" || true; }
mine_networks() { docker network ls --format '{{.Name}}' | grep -E "^(${PROJ}_|${PFX}-sandbox(-lan)?$)" || true; }
mine_images() { docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "^${PFX}/mam-(app|sandbox)(-[a-z0-9]+)?:" || true; }
existing="$(mine_containers; mine_volumes; mine_networks; mine_images)"
[ -z "$existing" ] || { echo "TURNKEY REFUSED: something named for project $PROJ or prefix $PFX exists already (another run? pick --project / --prefix, or remove it):"; echo "$existing" | head -8; exit 3; }
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then echo "TURNKEY REFUSED: something listens on port $PORT (--port)"; exit 3; fi
if docker network inspect $(docker network ls -q) --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | tr ' ' '\n' | grep -q "^${NET//./\\.}\."; then
	echo "TURNKEY REFUSED: a Docker network already uses $NET.x.x (--net)"; exit 3
fi

# ---- the removal of everything this run makes (also on a failure, a refusal after this point, or Ctrl-C)
CHAIN="MAM-$(printf '%s' "$PFX" | tr a-z A-Z)"
cleanup() {
	if [ "$KEEP" = 1 ]; then
		echo "KEPT: the stack runs at $B, the tree is $DIR. Remove with:  cd $DIR/dev && docker compose down -v; docker rm -f \$(docker ps -aq --filter name=^${PFX}-sandbox-); docker volume ls -q | grep '^${PFX}-'"
		return
	fi
	echo "== removing the test"
	for id in $(docker ps -aq --filter "name=^${PFX}-sandbox-") $(docker ps -aq --filter "name=^${PFX}-quota-"); do docker rm -f "$id" >/dev/null 2>&1; done
	C down -v --remove-orphans >/dev/null 2>&1
	for id in $(mine_containers); do docker rm -f "$id" >/dev/null 2>&1; done
	for v in $(mine_volumes); do docker volume rm "$v" >/dev/null 2>&1; done
	for n in $(mine_networks); do docker network rm "$n" >/dev/null 2>&1; done
	# the egress guard leaves its firewall chains in place on purpose (fail-closed): take this stack's three chains and two jumps away
	if docker image inspect "$APPIMG" >/dev/null 2>&1; then
		docker run --rm --network host --cap-drop ALL --cap-add NET_ADMIN -u 0 --entrypoint sh "$APPIMG" -c "
			iptables -w 5 -D DOCKER-USER -j $CHAIN 2>/dev/null; iptables -w 5 -D INPUT -j $CHAIN-IN 2>/dev/null
			for c in $CHAIN $CHAIN-IN $CHAIN-UP; do iptables -w 5 -F \$c 2>/dev/null; done
			for c in $CHAIN $CHAIN-IN $CHAIN-UP; do iptables -w 5 -X \$c 2>/dev/null; done; true" </dev/null >/dev/null 2>&1
	fi
	for i in $(mine_images); do docker image rm "$i" >/dev/null 2>&1; done
	left="$(mine_containers; mine_volumes; mine_networks; mine_images)"
	if [ -z "$left" ]; then echo "PASS nothing of the test is left (containers, volumes, networks, images)"; else echo "FAIL left behind:"; echo "$left" | head -8; FAILS=$((FAILS+1)); fi
}
finish() { cleanup; if [ "$FAILS" = 0 ]; then echo "TURNKEY PASS"; else echo "TURNKEY FAIL ($FAILS)"; fi; [ "$FAILS" = 0 ]; exit; }
trap 'echo "interrupted"; FAILS=$((FAILS+1)); finish' INT TERM

# ---- the one command
echo "== deploy/local/up.sh (project $PROJ, port $PORT, prefix $PFX, subnets $NET.0.0/20 + $NET.16.0/20)"
t0=$(date +%s)
env COMPOSE_PROJECT_NAME="$PROJ" MAM_HTTP_PORT="$PORT" MAM_SANDBOX_PREFIX="$PFX" MAM_SANDBOX_NETWORK="$PFX-sandbox" MAM_SANDBOX_NET="$NET" \
	MAM_SANDBOX_IMAGE="$SBXIMG" MAM_STAGE_IMAGE="$APPIMG" ${NODE:+MAM_LOCAL_NODE=$NODE} bash deploy/local/up.sh > up.log 2>&1 </dev/null
rc=$?
check "the one command ended well after $(( $(date +%s) - t0 )) s" $rc
if [ $rc != 0 ]; then tail -15 up.log | cut -c1-220; finish; fi
grep -q "^== running: $B\$" up.log; check "it printed the address $B" $?
[ "$(c "$B/healthz")" = '{"ok":true}' ]; check "/healthz through the edge" $?
# the http port of a local install is for this machine only (the sign-up page shows the confirm link there)
grep -q '^MAM_HTTP_BIND=127\.0\.0\.1$' dev/.env; check "dev/.env publishes the port on 127.0.0.1 (MAM_HTTP_BIND)" $?
[ "$(C exec -T app sh -c 'echo "$MAM_EDGE_BIND"')" = 127.0.0.1 ]; check "the app knows its edge is published on loopback (MAM_EDGE_BIND)" $?
LANIP="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -v -e '^127\.' -e ':' -e '^172\.' | head -1 || true)"
if [ -n "$LANIP" ]; then
	code="$(timeout 5 curl -s -o /dev/null -w '%{http_code}' "http://$LANIP:$PORT/healthz" 2>/dev/null || true)"
	[ "$code" != 200 ]; check "the port does not answer on this machine's network address $LANIP (got '${code:-no answer}')" $?
fi
grep -q '^COMPOSE_PROJECT_NAME='"$PROJ"'$' dev/.env && grep -q '^MAM_DOCKER_GID=[0-9][0-9]*$' dev/.env; check "dev/.env holds the settings it chose (the docker group it found)" $?
[ "$(C exec -T app sh -c 'echo "$MAM_CHAT_AUTH"')" = member ]; check "the chat is set to each member's own Claude login (deploy/local/defaults.env)" $?

# ---- the first account, through the page
EMAIL="owner@example.test"; PW='correct horse 1'
page="$(c -c "$JAR" -b "$JAR" "$B/")"
printf '%s' "$page" | grep -q '"signupOpen":true'; check "the welcome page offers sign-up on an empty install" $?
tok="$(printf '%s' "$page" | grep -o 'name="mam_auth" value="[^"]*"' | head -1 | sed 's/.*value="//;s/"$//')"
made="$(c -b "$JAR" -c "$JAR" -d action=signup -d from=welcome --data-urlencode "mam_auth=$tok" --data-urlencode "email=$EMAIL" --data-urlencode "name=Turnkey" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/")"
link="$(printf '%s' "$made" | grep -o 'id="wz-confirm" href="[^"]*"' | head -1 | sed 's/.*href="//;s/"$//;s/&amp;/\&/g')"
case "$link" in "$B/login/?"*action=verify*) rc=0 ;; *) rc=1 ;; esac
check "sign-up through the page; the page shows the confirm link (localhost, no mail server)" $rc
[ "$rc" = 0 ] || { printf '%s' "$made" | grep -o 'class="wz-msg[^<]*<[^<]*' | head -2 | cut -c1-200; finish; }
[ "$(c -b "$JAR" -c "$JAR" -o /dev/null -w '%{http_code} %{redirect_url}' "$link")" = "302 $B/app/" ]; check "the link confirms the address and signs the browser in" $?
who="$(C exec -T app node -e 'const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync("/data/mam.sqlite", { readOnly: true }); const u = d.prepare("SELECT role, verified_at FROM users ORDER BY id").all(); console.log(u.length, u[0] && u[0].role, u[0] && u[0].verified_at ? "verified" : "unverified")')"
[ "$who" = "1 admin verified" ]; check "the first account is the admin ($who)" $?
c "$B/" | grep -q 'Sign-ups are closed\.'; check "sign-up is closed for the next visitor" $?
c "$B/login/" | grep -q 'Create an account'; [ $? != 0 ]; check "the login page offers no new account" $?

# ---- two-step: required by default; the API refuses until it is set up
N="$(c -b "$JAR" "$B/app/?bp_nonce=1")"
J='Content-Type: application/json'
api() { c -b "$JAR" -H "$J" -H "X-WP-Nonce: $N" "$@"; }
[ "$(api -o /dev/null -w '%{http_code}' -d '{"title":"too early","status":"publish"}' "$B/api/bp/v1/todo")" = 422 ]; check "before two-step is set up the API refuses the member (422)" $?
secret="$(api -X POST -d '{}' "$B/api/bp/v1/account/2fa/start" | py 'd["secret"]')"
case "$secret" in ''|*[!A-Z2-7]*) rc=1 ;; *) rc=0 ;; esac; check "two-step set-up hands out a secret" $rc
otp="$(C exec -T app node --input-type=module -e 'const t = await import("/app/server/lib/totp.js"); console.log(t.totp(t.unbase32(process.argv[1]), Math.floor(Date.now() / 1000)));' "$secret" | tr -d '\r\n')"
[ "$(api -d "{\"code\":\"$otp\"}" "$B/api/bp/v1/account/2fa/confirm" | py 'len(d["recovery"])')" = 10 ]; check "the code of an authenticator app turns it on (10 recovery codes)" $?

# ---- a task round-trip
tid="$(api -d '{"title":"turnkey round trip","status":"publish"}' "$B/api/bp/v1/todo" | py 'd["id"]')"
case "$tid" in ''|*[!0-9]*) rc=1 ;; *) rc=0 ;; esac; check "a task is created (id ${tid:-none})" $rc
api "$B/api/bp/v1/todo?context=edit&status=publish&per_page=100" | grep -q 'turnkey round trip'; check "the task list holds it" $?

# ---- a workspace and its terminal (the sign-in terminal: Claude itself is not signed in here)
[ "$(api "$B/api/bp/v1/claw/sandbox" | py 'd["configured"], d["tier"]["name"]')" = "True unlimited" ]; check "workspaces are configured; the member is on the unlimited tier" $?
# the first start of an install may have to wait for the app's own download of Claude Code into its store: ask again for up to 3 minutes
S=''; for _ in $(seq 1 36); do
	S="$(api -d '{"project":"claude-login","host":"sandbox"}' "$B/api/bp/v1/claw/start")"
	[ "$(printf '%s' "$S" | py 'd["ok"]')" = True ] && break; sleep 5
done
SESSION="$(printf '%s' "$S" | py 'd["name"]')"; BOX="$(printf '%s' "$S" | py 'd["sandbox"]["id"]')"; CWD="$(printf '%s' "$S" | py 'd.get("cwd") or "/home/mam"')"
case "$BOX" in "$PFX"-sandbox-u[0-9]*) rc=0 ;; *) rc=1 ;; esac
check "the workspace starts (${BOX:-no container}, session ${SESSION:-none})" $rc
[ "$rc" = 0 ] || { printf '%s' "$S" | cut -c1-300; echo; C logs --tail 20 app 2>&1 | cut -c1-200; }
st=''; for _ in $(seq 1 60); do st="$(api "$B/api/bp/v1/claw/sandbox" | py 'd["status"]')"; [ "$st" = RUNNING ] && break; sleep 1; done
[ "$st" = RUNNING ]; check "it is RUNNING" $?
img="$([ -z "$BOX" ] || docker inspect -f '{{.Config.Image}}' "$BOX" 2>/dev/null)"
case "$img" in "$PFX"/mam-sandbox:test|"$PFX"/mam-sandbox-*:test) rc=0 ;; *) rc=1 ;; esac; check "it runs an image this install built (${img:-none})" $rc
COOKIE="mam_sess=$(awk '$6 == "mam_sess" { v = $7 } END { print v }' "$JAR")"
probe="$(timeout 60 python3 .claude/skills/journal-claw/ws-probe.py --base "$B/claw" --cookie "$COOKIE" --arg sandbox --arg "$SESSION" --arg "$CWD" 2>&1 </dev/null)"; rc=$?
check "the terminal answers through the edge: token, WebSocket handshake 101, screen output ($(printf '%s' "$probe" | grep -E '^(TOKEN|HANDSHAKE)' | tr '\n' ' ' | cut -c1-80))" $rc
[ "$rc" = 0 ] || printf '%s\n' "$probe" | tail -6 | cut -c1-200
# the sign-in terminal is not a session of the member's: the list answers and does not hold it (lib/clawLive.js)
L="$(api "$B/api/bp/v1/claw/sessions?fresh=1")"
case "$L" in '['*) printf '%s' "$L" | grep -q "$SESSION" && rc=1 || rc=0 ;; *) rc=1 ;; esac
check "the session list answers and leaves the sign-in terminal out" $rc
[ "$(code "$B/claw/token")" != 200 ]; check "the terminal refuses a visitor without a session" $?
finish
REMOTE
}

ARGS=("$PROJ" "$PORT" "$PFX" "$NET" "$KEEP" "$FORCE" "$NODE")
if [ "$HOST" = local ]; then
	command -v docker >/dev/null 2>&1 || bad "no docker on this machine: name a Docker host (--host H, MAM_BUILD_HOST, or --site <name>)"
	remote_script | bash -s -- "$EXP" "${ARGS[@]}"; rc=$?
	[ "$KEEP" = 1 ] || rm -rf "$ROOT/.mam/tmp/turnkey"
	exit $rc
fi
q() { printf '%q ' "$@"; }
RDIR="$(tar -C "$EXP" -c . | timeout 120s ssh "$HOST" 'd="$(mktemp -d /tmp/turnkey.XXXXXX)" && tar -x -C "$d" && echo "$d"')" || { echo "TURNKEY FAIL (the tree did not reach $HOST)"; exit 1; }
case "$RDIR" in /tmp/turnkey.??????) ;; *) echo "TURNKEY FAIL (unexpected directory on $HOST: $RDIR)"; exit 1 ;; esac
echo "the public tree is at $HOST:$RDIR"
remote_script | timeout 5400s ssh "$HOST" "bash -s -- $(q "$RDIR" "${ARGS[@]}")"; rc=$?
if [ "$KEEP" = 1 ]; then echo "kept: $HOST:$RDIR"; else timeout 60s ssh "$HOST" "rm -rf $(q "$RDIR")" || echo "WARNING: $HOST:$RDIR was not removed"; fi
rm -rf "$ROOT/.mam/tmp/turnkey"
exit $rc
