#!/usr/bin/env bash
# deploy/roll.sh - put built images live on the compose host WITHOUT costing anyone a session.
#
#   deploy/build.sh --only app --stamp S && deploy/roll.sh --stamp S              # an app change
#   deploy/build.sh --stamp S            && deploy/roll.sh --stamp S --sandbox    # sandbox/ changed too: repin the sandbox image as well
#   --edge   also recreate the edge container (after a Caddyfile / nginx.conf change; otherwise the edge is never touched)
#   --host H   the compose host (over ssh; else MAM_ROLL_HOST, else MAM_BUILD_HOST, else this machine)
#   --dir D    the checkout on that host, absolute or relative to the home there (else MAM_ROLL_DIR; on this machine: this checkout)
#   --port P   the port the stack's edge answers /healthz on (else MAM_ROLL_PORT)
#   --site N   read the three from site/sites/N/site.env (= MAM_SITE_FILE=<path>; deploy/site-values.sh). No host, directory or
#              port is built in: a roll that names none of them rolls nothing.
#
# What it guarantees:
#   - member sandbox containers are never stopped, restarted or recreated here (they are not compose services); it counts the
#     stack's running sandboxes before and after and fails loudly if the number moved;
#   - after the new app + dockerproxy are up, `cli.js sandbox preflight` asks the NEW proxy whether EVERY member's sandbox could be
#     created by the NEW app (dry run, nothing is created) and whether each image is on the host. A refusal means the next sandbox
#     start would lock that member out, so the roll is UNDONE at once (the previous .env pins come back, compose up again) and the
#     script exits 1. Running sandboxes are untouched either way; the window in which a start could fail is a few seconds.
#   - a repinned sandbox image reaches a running sandbox only through `cli.js sandbox restart <email>` (preflight first, then stop +
#     start; the member's claw sessions come back on `claude --continue`, journal-claw skill "Session restore"). This script only
#     prints that command; it never runs it. NEVER restart a sandbox from a session running inside it without the operator's go-ahead.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST=''; DIR=''; PORT=''; STAMP=''; SANDBOX=0; EDGE=0
while [ $# -gt 0 ]; do
	case "$1" in
		--stamp) STAMP="$2"; shift 2 ;;
		--sandbox) SANDBOX=1; shift ;;
		--edge) EDGE=1; shift ;;   # also recreate the edge (caddy/nginx): only after a Caddyfile / nginx.conf / compose edge change - a ~2 s gap
		--host) HOST="$2"; shift 2 ;;
		--dir) DIR="$2"; shift 2 ;;
		--port) PORT="$2"; shift 2 ;;
		--site) MAM_SITE_FILE="$ROOT/site/sites/$2/site.env"; shift 2 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done
case "$STAMP" in ''|*[!A-Za-z0-9._-]*) echo "usage: deploy/roll.sh --stamp <the stamp deploy/build.sh printed> [--sandbox]" >&2; exit 2 ;; esac
. "$ROOT/deploy/site-values.sh"; mam_site_load || exit 2
HOST="${HOST:-${MAM_ROLL_HOST:-${MAM_BUILD_HOST:-local}}}"; DIR="${DIR:-${MAM_ROLL_DIR:-}}"; PORT="${PORT:-${MAM_ROLL_PORT:-}}"
[ -n "$DIR" ] || [ "$HOST" != local ] || DIR="$ROOT"
[ -n "$DIR" ] || { echo "roll: no directory for $HOST (--dir, MAM_ROLL_DIR or a site file: --site <name> / MAM_SITE_FILE). Nothing changed." >&2; exit 2; }
[ -n "$PORT" ] || { echo "roll: no port (--port, MAM_ROLL_PORT or a site file: --site <name> / MAM_SITE_FILE). Nothing changed." >&2; exit 2; }
case "$DIR$PORT" in *[!A-Za-z0-9._/~-]*) echo "bad --dir/--port" >&2; exit 2 ;; esac
# One more .env on the roll host whose image pins the retention step keeps (a second stack that runs images of the same names, for
# example a staging stack): MAM_PRUNE_ALSO, absolute or relative to the home there. None by default.
ALSO="${MAM_PRUNE_ALSO:-}"; case "$ALSO" in *[!A-Za-z0-9._/~-]*) echo "bad MAM_PRUNE_ALSO" >&2; exit 2 ;; esac

# The remote half is a fixed script fed on stdin (no interpolation into the remote shell beyond the validated values above).
remote() {
	if [ "$HOST" = local ]; then bash -s -- "$@"; else timeout 600s ssh "$HOST" bash -s -- "$@"; fi
}
remote "$STAMP" "$SANDBOX" "$DIR" "$PORT" "$EDGE" "${ALSO:--}" <<'REMOTE'
set -euo pipefail
STAMP="$1"; SANDBOX="$2"; DIR="$3"; PORT="$4"; EDGE="$5"; ALSO="${6:--}"
cd "$HOME/${DIR#\~/}" 2>/dev/null || cd "$DIR"
# The checkout is NOT moved yet: live serves the SPA from it (MAM_SPA_DIR_HOST) and reports its mtime as the app version, so a pull
# while the old app still answers tells every open tab "new build" before the roll - they would reload onto a new SPA against the
# old server. Fetch + prove the fast-forward now; the merge happens below, once the old app has stopped answering.
git fetch -q
git merge-base --is-ancestor HEAD '@{u}' || { echo "roll: the host checkout is not an ancestor of its upstream - fix it by hand. Nothing changed." >&2; exit 1; }
cd deploy/compose
for img in "mam-app:$STAMP" $([ "$SANDBOX" = 1 ] && echo "mam-sandbox:$STAMP"); do
	docker image inspect "$img" >/dev/null 2>&1 || { echo "roll: image $img is not on this host - run deploy/build.sh first. Nothing changed." >&2; exit 1; }
done
prefix="$(sed -n 's/^MAM_SANDBOX_PREFIX=//p' .env | tail -1)"; prefix="${prefix:-mam}"
boxes() { docker ps -q --filter "label=mam.stack=$prefix" --filter "name=$prefix-sandbox-u" | sort | tr '\n' ' '; }
before="$(boxes)"
cp .env ".env.bak-$STAMP"
pin() { if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi; }
pin MAM_APP_IMAGE "mam-app:$STAMP"
[ "$SANDBOX" = 1 ] && pin MAM_SANDBOX_IMAGE "mam-sandbox:$STAMP"
undo() {
	echo "roll: UNDOING - $1" >&2
	cp ".env.bak-$STAMP" .env
	docker compose up -d </dev/null >/dev/null 2>&1 || echo "roll: the undo's compose up failed too - look at 'docker compose ps' NOW" >&2
	exit 1
}
# The edge is never part of this: caddy/nginx stays up through the roll and answers with the maintenance page while the app is
# replaced (Caddyfile handle_errors). --no-deps so compose never restarts the edge as a dependent.
# Everything that can be done before the app stops answering is done before: each step between its SIGTERM and healthz is outage.
# The phase times are printed at the end (owner: a slow roll is a bug) - compare them when the outage grows.
svcs="$(docker compose config --services | grep -vx -e caddy -e nginx | tr '\n' ' ')"
side="$(echo "$svcs" | tr ' ' '\n' | grep -vx -e app -e '' | tr '\n' ' ')"
appc="$(docker compose ps -q app </dev/null)"
now() { date +%s.%N; }
uplog="$(mktemp)"; killlog="$(mktemp)"; evpid=''
tp="$(now)"; tk=''
# Only files that change what compose creates force the slow order. NOT edge/ (a directory mount of the running edge: every mascot
# change regenerates edge/maintenance.html, and that alone put three rolls on the ~3 s order, 2026-11-12), the docs, or the edge's
# own config (the edge is never recreated here; a changed Caddyfile / nginx.conf needs --edge either way).
slow=0; git diff --quiet HEAD '@{u}' -- . ':!edge' ':!README.md' ':!env.example' ':!Caddyfile' ':!nginx.conf' || slow=1
# Also the slow order: a merge that changes what the containers MOUNT from the checkout and read once at their start, the site's
# private modules (site/ext at /app/site/ext in app and mailgw, MAM_MODULE_DIRS) and its legal text. In the usual order mailgw and
# the new app would start on the new image BEFORE the checkout moves, and load the old module files (a module whose in-image half was
# just removed would be missing until the next restart).
git diff --quiet HEAD '@{u}' -- ../../site/ext ../../site/sites || slow=1
if [ "$EDGE" != 1 ] && ! git diff --quiet HEAD '@{u}' -- Caddyfile nginx.conf; then
	echo "roll: NOTE the edge config (Caddyfile / nginx.conf) changes in this roll; the running edge keeps the old one until a roll with --edge" >&2
fi
if [ -n "$appc" ] && [ "$slow" = 0 ]; then
	# The usual roll (compose files unchanged by the merge), owner 2026-11-11:
	# 1. the side services (netguard, dockerproxy, mailgw, ...: they share the app image) are recreated on the new pins while the old
	#    app still serves: that was ~2 s of outage. The old app is told first (SIGUSR2: it holds sandbox changes until it stops, and
	#    its docker client retries a refused connect - server/lib/runtime/engine.js), so nothing it starts meets a half-rolled proxy.
	# 2. compose replaces the app by itself: it CREATES the new container before it stops the old one, and naming only `app` keeps
	#    it from walking the other services (and waiting on netguard's health) inside the outage.
	# 3. the checkout moves the moment the old app has exited (`docker wait`), while compose is still starting the new one.
	if [ "$(docker inspect -f '{{index .Config.Labels "mam.rollhold"}}' "$appc" 2>/dev/null </dev/null)" = 1 ]; then
		docker kill -s USR2 "$appc" </dev/null >/dev/null 2>&1 || true
	fi
	if [ -n "$side" ]; then docker compose up -d --no-deps $side </dev/null 2>&1 | tail -3 || undo "compose up (side services) failed"; fi
	timeout 120s docker events --filter "container=$appc" --filter event=kill --format '{{.TimeNano}}' </dev/null >"$killlog" 2>/dev/null & evpid=$!
	t0="$(now)"
	docker compose up -d --no-deps --force-recreate app </dev/null >"$uplog" 2>&1 & uppid=$!
	timeout 60s docker wait "$appc" </dev/null >/dev/null 2>&1 || true
	t1="$(now)"
	git merge -q --ff-only '@{u}' || { wait "$uppid" || true; undo "git merge --ff-only failed"; }
	t2="$(now)"
	wait "$uppid" || { tail -3 "$uplog" >&2; undo "compose up failed"; }
	t3="$(now)"
	tk="$(awk 'NR==1 && $1 ~ /^[0-9]+$/ { printf "%.3f", $1 / 1e9 }' "$killlog")"
else
	# The merge changes the compose files (or no app is running): the new files must be in place before anything is recreated, so
	# stop, merge, bring everything up - the slower order.
	t0="$(now)"
	if [ -n "$appc" ]; then docker stop "$appc" </dev/null >/dev/null 2>&1 || undo "could not stop the app"; fi
	t1="$(now)"
	git merge -q --ff-only '@{u}' || undo "git merge --ff-only failed"
	t2="$(now)"
	svcs="$(docker compose config --services | grep -vx -e caddy -e nginx | tr '\n' ' ')"
	docker compose up -d --no-deps $svcs </dev/null 2>&1 | tail -3 || undo "compose up failed"
	t3="$(now)"
fi
[ -n "$evpid" ] && kill "$evpid" 2>/dev/null || true
if [ "$EDGE" = 1 ]; then docker compose up -d --no-deps --force-recreate $(docker compose config --services | grep -x -e caddy -e nginx) </dev/null 2>&1 | tail -1 || undo "edge restart failed"; fi
ok=0
for _ in $(seq 1 1200); do
	[ "$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://localhost:$PORT/healthz" || true)" = 200 ] && { ok=1; break; }
	sleep 0.05
done
[ "$ok" = 1 ] || undo "the app did not answer /healthz 200 within 60 s"
t4="$(now)"
# outage = from the old app's SIGTERM (it stops accepting at once) to healthz; "before the stop" = side services + creating the new container
awk -v p="$tp" -v a="$t0" -v k="${tk:-$t0}" -v b="$t1" -v c="$t2" -v d="$t3" -v e="$t4" 'BEGIN { printf "== outage %.1f s: app exit %.1f, git merge %.1f, start %.1f, until healthz %.1f (before the stop, no outage: %.1f)\n", e-k, b-k, c-b, d-c, e-d, k-p }'
rm -f "$uplog" "$killlog"
# every docker command below gets </dev/null: this script IS stdin (bash -s) and `compose exec` would eat the rest of it
echo "== can every member's sandbox still start? (dry run through the new proxy)"
docker compose exec -T app node server/cli.js sandbox preflight </dev/null \
	|| undo "a member's sandbox would not start on this build (see the FAIL lines above)"
after="$(boxes)"
[ "$before" = "$after" ] || { echo "roll: WARNING the set of running sandboxes changed during the roll (before: ${before:-none} / after: ${after:-none})" >&2; exit 1; }
echo "== live: mam-app:$STAMP, healthz 200, $(echo $after | wc -w) running sandbox(es) untouched"
docker ps --filter "label=mam.stack=$prefix" --filter "name=$prefix-sandbox-u" --format '   {{.Names}}  {{.Image}}  {{.Status}}'
if [ "$SANDBOX" = 1 ]; then
	echo "== the sandbox image is pinned for the NEXT start of each sandbox. To move a running one now (sessions come back on --continue):"
	echo "     docker compose exec -T app node server/cli.js sandbox restart <email>     (from the host, in $(pwd); never from inside that sandbox without the operator's go-ahead)"
fi
# LAST, and only after a roll that is live (an undone roll never gets here): the retention step (deploy/prune.sh)
# removes this product's superseded image tags and caps the build cache. Detached, low priority, always exit 0: it can neither slow
# nor fail a roll; what it did is in deploy/compose/prune.log. The pins of one more .env are kept too when the site names it (MAM_PRUNE_ALSO) and it is there.
if [ -f ../prune.sh ]; then
	also_env=''; if [ "$ALSO" != - ]; then case "$ALSO" in /*) also_env="$ALSO" ;; *) also_env="$HOME/${ALSO#\~/}" ;; esac; fi
	MAM_PRUNE_ENVS="$PWD/.env$([ -n "$also_env" ] && [ -f "$also_env" ] && echo " $also_env")" MAM_BUILD_CACHE_KEEP="${MAM_BUILD_CACHE_KEEP:-20GB}" MAM_PRUNE_MAX_LOAD="${MAM_PRUNE_MAX_LOAD:-12}" \
		setsid nohup bash ../prune.sh </dev/null >prune.log 2>&1 &
	echo "== retention: deploy/prune.sh runs in the background (deploy/compose/prune.log)"
fi
REMOTE
