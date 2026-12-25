#!/usr/bin/env bash
# dev/docker-live.sh — live acceptance of the docker sandbox runtime against a running compose stack (docs/design/portable-runtime.md
# P2). Run ON the docker host, from the stack's dev/ directory (it reads .env for the port + prefix):
#
#   cd <the stack's directory>/dev && bash docker-live.sh
#   MAM_LIVE_LAN_TARGET=<address:port of a machine on this host's LAN> bash docker-live.sh   # also the netguard LAN checks (skipped without it)
#
# Signs up a throwaway member (docker-live-<epoch>@example.test), verifies + promotes them with the app CLI, then: claw/sandbox
# configured -> claw/start creates the container -> RUNNING with an address -> hardening flags on the real container -> mam-chatd
# answers /exec (claw/sessions lists the started session) -> ttyd through nginx /claw/ -> stop removes the container, keeps the
# volume -> a second start sees the home file written before the stop -> the tier's session cap refuses a third session (409).
# The project ops (projects/files + projects/file, claw/sync, health, buffer, upload) are checked through the exec channel, and the
# project file ops wake a stopped sandbox. With MAM_SANDBOX_HOMES in .env (XFS homes mode) it also checks the bind-mounted home's hard quota = the tier's storage.
# Managed tools: tool_browser -> browser image variant + mam-browser --check; revoked -> base (needs the variant image on the host).
# With a compose `mailgw` service on the smtp backend and an smtp4dev catcher (else skipped): tool_mail -> mam-mail sends into it, audit row, 401/403/429 refusals, SMTP blocked from the sandbox.
# Packs: tool_devtools -> gh / rg / jq / venv installed in the background, `mam-tools` ok, stamp survives a restart. Admin: the Members/Tools routes.
# With a compose `netguard` service it also checks the egress guard (blocked LAN / host / metadata, lan_access, DNS, app internet).
# Cleans up the container + volume / home directory (not the DB row).
set -uo pipefail
cd "$(dirname "$0")"
set -a; [ -f .env ] && . ./.env; set +a
B="http://localhost:${MAM_HTTP_PORT:-8180}"; P="${MAM_SANDBOX_PREFIX:-mam}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
FAILS=0
check() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi; }
c() { timeout 10 curl -s "$@"; }
code() { c -o /dev/null -w '%{http_code}' "$@"; }
cli() { timeout 20 docker compose exec -T app node server/cli.js "$@"; }
J='Content-Type: application/json'

EMAIL="docker-live-$(date +%s)@example.test"; PW='correct horse 1'
form_token() { c -c "$1" -b "$1" "$B/login/${2:-}" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//'; }
t=$(form_token "$TMP/j" "?action=signup")
c -b "$TMP/j" -c "$TMP/j" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=$EMAIL" --data-urlencode name=Live --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/" | grep -q 'Check your email'
check "signup $EMAIL" $?
cli verify "$EMAIL" >/dev/null && cli promote "$EMAIL" >/dev/null; check "verify + promote" $?
t=$(form_token "$TMP/j")
[ "$(c -b "$TMP/j" -c "$TMP/j" -o /dev/null -w '%{http_code}' -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=$EMAIL" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/")" = 302 ]
check "login" $?
N=$(c -b "$TMP/j" "$B/app/?bp_nonce=1")
api() { c -b "$TMP/j" -H "$J" -H "X-WP-Nonce: $N" "$@"; }
py() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }

[ "$(api "$B/api/bp/v1/claw/sandbox" | py 'd["configured"], d["status"]')" = "True STOPPED" ]; check "claw/sandbox: configured, STOPPED" $?
S=$(api -d '{"project":"demo","host":"sandbox"}' "$B/api/bp/v1/claw/start")
echo "$S" | py 'd["ok"], d["host"]' | grep -q "True sandbox"; check "claw/start host=sandbox" $?
NAME=$(echo "$S" | py 'd["sandbox"]["id"]'); SESSION=$(echo "$S" | py 'd["name"]')
echo "$NAME" | grep -Eq "^$P-sandbox-u[0-9]+$"; check "container named $NAME" $?
[ -n "$NAME" ] || { echo "ABORT: claw/start failed: $S"; exit 1; }   # never run the cleanup below with an empty name
st=''; for _ in $(seq 1 20); do st=$(api "$B/api/bp/v1/claw/sandbox" | py 'd["status"], d["address"]'); case "$st" in "RUNNING "?*) break ;; esac; sleep 0.5; done
echo "$st" | grep -Eq '^RUNNING [0-9.]+$'; check "RUNNING with an address ($st)" $?

H=$(docker inspect -f '{{.Config.User}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.Init}}|{{.HostConfig.Memory}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.NetworkMode}}|{{range .Mounts}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}:{{.Destination}}{{end}}' "$NAME")
HOME_SRC="${NAME/sandbox/home}"; [ -n "${MAM_SANDBOX_HOMES:-}" ] && HOME_SRC="${MAM_SANDBOX_HOMES%/}/${NAME/-sandbox-/-}"
echo "$H" | grep -Eq "^mam\|\[ALL\]\|\[no-new-privileges:true\]\|true\|[0-9]+\|[0-9]+\|${MAM_SANDBOX_NETWORK:-mam-sandbox}\|${HOME_SRC}:/home/mam(${P}-claude:/opt/mam/claude)?$"; check "hardening + home (+ the read-only Claude Code store when the app has MAM_CLAUDE_STORE) ($H)" $?
[ "$(docker inspect -f '{{json .NetworkSettings.Ports}}' "$NAME" | grep -c HostPort)" = 0 ]; check "no published ports" $?
[ "$(docker exec "$NAME" id -u)" = 1000 ]; check "runs as uid 1000" $?

# exec channel: mam-chatd /exec through the app (claw/sessions = tmux discovery inside the sandbox, unioned with the started one)
ok=1; for _ in $(seq 1 20); do api "$B/api/bp/v1/claw/sessions" | grep -q "$SESSION" && { ok=0; break; }; sleep 0.5; done
check "claw/sessions lists $SESSION" $ok
docker exec "$NAME" tmux -L claw new-session -d -s claude-live-probe -c /home/mam 'sleep 600'
ok=1; for _ in $(seq 1 30); do api "$B/api/bp/v1/claw/sessions?fresh=1" | grep -q claude-live-probe && { ok=0; break; }; sleep 1; done
check "exec discovery sees a tmux session made inside the sandbox" $ok

# project ops run in THIS member's sandbox through the exec channel (server/lib/bridge.js -> mam-chatd /ops -> mam-ops): a repo (with a bare
# remote) made inside the sandbox -> registered -> projects/files lists it -> projects/file reads a file of it
docker exec "$NAME" sh -c 'set -e; export GIT_AUTHOR_NAME=l GIT_AUTHOR_EMAIL=l@x GIT_COMMITTER_NAME=l GIT_COMMITTER_EMAIL=l@x
  git init -q --bare -b main /home/mam/livetodo.git; mkdir -p /home/mam/projects/livetodo; cd /home/mam/projects/livetodo
  git init -q -b main; printf -- "live one\n" > notes.txt; git add notes.txt; git commit -qm init
  git remote add origin /home/mam/livetodo.git; git push -q -u origin main'
api -d '{"project":"livetodo"}' "$B/api/bp/v1/projects/registry" >/dev/null
PF="$B/api/bp/v1/projects/files"
api "$PF?project=livetodo" | grep -q 'notes.txt'; check "projects/files lists the repo made in the member's sandbox" $?
api "$B/api/bp/v1/projects/file?project=livetodo&path=notes.txt" | grep -q 'live one'; check "projects/file reads a file from the member's sandbox" $?
api -d '{"project":"livetodo","host":"sandbox"}' "$B/api/bp/v1/claw/sync" | grep -q '"ok":true'; check "claw/sync runs mam-sync in the sandbox" $?
# W3 nested layout: x/website and y/website are DISTINCT dirs; W4 context: PUT -> .mam/context.md in the clone, git status stays clean
docker exec "$NAME" sh -c 'set -e; export GIT_AUTHOR_NAME=l GIT_AUTHOR_EMAIL=l@x GIT_COMMITTER_NAME=l GIT_COMMITTER_EMAIL=l@x
  for g in x y; do mkdir -p /home/mam/projects/$g/website; cd /home/mam/projects/$g/website; git init -q -b main
    printf -- "site of $g\n" > site.txt; git add site.txt; git commit -qm init; done'
for g in x y; do api -d "{\"project\":\"$g/website\"}" "$B/api/bp/v1/projects/registry" >/dev/null; api "$B/api/bp/v1/projects/file?project=$g/website&path=site.txt" | grep -q "site of $g"; check "nested $g/website reads its own clone" $?; done
CP="$B/api/bp/v1/projects/context"
api -X PUT -d '{"project":"x/website","context":"Runs on host1, ~/src/x/website\nDeploy: make ship"}' "$CP" | grep -q '"delivered":true'; check "context PUT delivers to the clone" $?
docker exec "$NAME" grep -q 'make ship' /home/mam/projects/x/website/.mam/context.md; check "... .mam/context.md is in the clone" $?
[ -z "$(docker exec "$NAME" git -C /home/mam/projects/x/website status --porcelain)" ]; check "... git status in the clone stays clean" $?
docker exec "$NAME" ls /home/mam/projects/y/website/.mam >/dev/null 2>&1 && R=1 || R=0; check "... the other website got no context" $R
api -X PUT -d '{"project":"x/website","context":"Runs on host1, ~/src/x/website\nDeploy: make ship"}' "$CP" | grep -q '"delivered":true'; check "context PUT is idempotent" $?
[ "$(docker exec "$NAME" grep -c '^\.mam/$' /home/mam/projects/x/website/.git/info/exclude)" = 1 ]; check "... one exclude line" $?
api -X PUT -d '{"project":"x/website","remote":"-oProxyCommand=x"}' "$CP" | grep -q bp_bad_remote; check "bad remote refused (422)" $?
api "$B/api/bp/v1/github/repos" | grep -q '"full_name":"x/website"'; check "registry entry appears in the project list" $?
api "$B/api/bp/v1/claw/health?host=sandbox&session=claude-live-probe" | grep -q 'EXISTS=1'; check "claw/health sees the tmux session" $?
api "$B/api/bp/v1/claw/buffer?host=sandbox&session=claude-live-probe" | grep -q '"ok":true'; check "claw/buffer answers" $?
api -d '{"host":"sandbox","name":"live.txt","data":"aGVsbG8="}' "$B/api/bp/v1/claw/upload" | grep -q '/home/mam/.claw-uploads/live.txt'; check "claw/upload returns the sandbox path" $?
[ "$(docker exec "$NAME" cat /home/mam/.claw-uploads/live.txt)" = hello ]; check "... and the file is in the sandbox" $?

[ "$(code -b "$TMP/j" "$B/claw/?arg=sandbox")" = 200 ]; check "ttyd through nginx /claw/ (auth_request)" $?
[ "$(code "$B/claw/?arg=sandbox")" = 403 ] || [ "$(code "$B/claw/?arg=sandbox")" = 401 ]; check "/claw/ without a session is refused" $?

# P4: every sandbox port authenticated, the app holds no Docker socket, the proxy refuses anything off-policy
ADDR=$(echo "$st" | cut -d' ' -f2)
[ "$(timeout 20 docker run --rm --entrypoint curl --network "${MAM_SANDBOX_NETWORK:-mam-sandbox}" "${MAM_SANDBOX_IMAGE:-mam-sandbox:latest}" -s -m 5 -o /dev/null -w '%{http_code}' "http://$ADDR:7681/" 2>/dev/null)" = 401 ]
check "ttyd refuses a neighbour on the sandbox network without the credential (401)" $?
! timeout 10 docker compose exec -T app test -S /var/run/docker.sock; check "the app container has no Docker socket" $?
pr() { timeout 10 docker compose exec -T app curl -s -o /dev/null -w '%{http_code}' "$@"; }
[ "$(pr -X POST -H 'content-type: application/json' -d '{"Image":"alpine","HostConfig":{"Privileged":true}}' "http://dockerproxy:2375/v1.43/containers/create?name=$NAME-x")" = 403 ]; check "proxy refuses a privileged create" $?
[ "$(pr "http://dockerproxy:2375/v1.43/containers/json")" = 403 ]; check "proxy refuses an unfiltered container list" $?
[ "$(pr "http://dockerproxy:2375/v1.43/images/json")" = 403 ]; check "proxy refuses the images API" $?
[ "$(pr "http://dockerproxy:2375/v1.43/containers/$NAME/json")" = 200 ]; check "proxy allows inspecting this stack's sandbox" $?

docker exec "$NAME" sh -c 'echo persisted > /home/mam/.docker-live'
api -X POST -d '{}' "$B/api/bp/v1/claw/sandbox/stop" | grep -q '"ok":true'; check "claw/sandbox/stop" $?
! docker inspect "$NAME" >/dev/null 2>&1; check "container removed" $?
if [ -n "${MAM_SANDBOX_HOMES:-}" ]; then sudo -n test -d "$HOME_SRC"; else docker volume inspect "$HOME_SRC" >/dev/null 2>&1; fi; check "home kept ($HOME_SRC)" $?
# the project file ops wake a stopped sandbox (no explicit start): the file made above is still there
t1=$(date +%s%N); api "$PF?project=livetodo" | grep -q 'notes.txt'; check "projects/files wakes the stopped sandbox, content survived" $?
echo "files-wake: $(( ($(date +%s%N) - t1) / 1000000 )) ms"
t0=$(date +%s%N); api -d '{"project":"demo","host":"sandbox"}' "$B/api/bp/v1/claw/start" >/dev/null
for _ in $(seq 1 20); do [ "$(api "$B/api/bp/v1/claw/sandbox" | py 'd["status"]')" = RUNNING ] && break; sleep 0.2; done
echo "wake: $(( ($(date +%s%N) - t0) / 1000000 )) ms"
[ "$(docker exec "$NAME" cat /home/mam/.docker-live)" = persisted ]; check "home survives stop + start" $?

# tier session cap: fill the sandbox to maxSessions claude-* sessions, then a NEW project's start is refused; re-attaching one is not
MAX=$(api "$B/api/bp/v1/claw/sandbox" | py 'd["tier"]["maxSessions"]')
for i in $(seq 1 "$MAX"); do docker exec "$NAME" tmux -L claw new-session -d -s "claude-cap-$i" 'sleep 600' 2>/dev/null; done
docker exec "$NAME" tmux -L claw kill-session -t "=claude-live-probe" 2>/dev/null
ok=1; for _ in $(seq 1 25); do [ "$(api -o /dev/null -w '%{http_code}' -d '{"project":"other","host":"sandbox"}' "$B/api/bp/v1/claw/start")" = 409 ] && { ok=0; break; }; sleep 1; done
check "tier cap: session $((MAX + 1)) refused (409 mam_tier_sessions)" $ok
api -d '{"project":"other","host":"sandbox"}' "$B/api/bp/v1/claw/start" | grep -q mam_tier_sessions; check "cap error code" $?

if [ -n "${MAM_SANDBOX_HOMES:-}" ]; then
	LIM=$(api "$B/api/bp/v1/claw/sandbox" | py 'd["tier"]["storage"]')
	SIZE=$(docker exec "$NAME" df -B1 --output=size /home/mam | tail -1 | tr -d ' ')
	[ "$SIZE" = "$LIM" ]; check "df in the sandbox = the tier quota ($SIZE = $LIM)" $?
	docker exec "$NAME" sh -c "dd if=/dev/zero of=/home/mam/fill bs=1M count=$(( LIM / 1048576 + 64 )) 2>/dev/null"; [ $? -ne 0 ]; check "writing past the quota fails" $?
	[ "$(docker exec "$NAME" stat -c %s /home/mam/fill)" -le "$LIM" ]; check "file capped at the quota" $?
fi

# permissions: unlimited_cpu + unlimited_disk lift those limits at the next start (stop = remove, start = create), revoke restores them
restart() {
	api -X POST -d '{}' "$B/api/bp/v1/claw/sandbox/stop" >/dev/null
	api -d '{"project":"demo","host":"sandbox"}' "$B/api/bp/v1/claw/start" >/dev/null
	for _ in $(seq 1 40); do [ "$(api "$B/api/bp/v1/claw/sandbox" | py 'd["status"]')" = RUNNING ] && break; sleep 0.5; done
}
cpu() { docker inspect -f '{{.HostConfig.NanoCpus}}/{{.HostConfig.CpuQuota}}/{{.HostConfig.Memory}}' "$NAME"; }
[ "$(cpu | cut -d/ -f1,2)" != "0/0" ]; check "perms: the tier's CPU limit is set before any grant ($(cpu))" $?
out=$(cli perms "$EMAIL"); echo "$out" | grep -q 'permissions: admin$'; check "perms: the promoted member holds admin (and only that)" $?
out=$(cli grant "$EMAIL" unlimited_cpu); echo "$out" | grep -q 'next start'; check "grant unlimited_cpu (says it applies at the next start)" $?
cli grant "$EMAIL" unlimited_disk >/dev/null; check "grant unlimited_disk" $?
! cli grant "$EMAIL" root >/dev/null 2>&1; check "grant of an unknown perm is refused" $?
restart
[ "$(cpu | cut -d/ -f1,2)" = "0/0" ] && [ "$(cpu | cut -d/ -f3)" -gt 0 ]; check "unlimited_cpu: the real container has no NanoCpus/CpuQuota, memory still capped ($(cpu))" $?
api "$B/api/bp/v1/claw/sandbox" | py 'd["tier"]["cpus"], d["tier"]["storage"], sorted(d["tier"]["unlimited"])' | grep -q "0 0 \['cpus', 'storage'\]"; check "claw/sandbox reports the lifted limits" $?
if [ -n "${MAM_SANDBOX_HOMES:-}" ]; then
	SIZE=$(docker exec "$NAME" df -B1 --output=size /home/mam | tail -1 | tr -d ' ')
	[ "$SIZE" != "$LIM" ]; check "unlimited_disk: no XFS quota on the home any more ($SIZE != $LIM)" $?
fi
api -d '{"project":"claude-login","host":"sandbox"}' "$B/api/bp/v1/claw/start" | grep -q '"ok":true'; check "claude-login starts like any session" $?
sleep 2; api "$B/api/bp/v1/claw/sessions?fresh=1" | grep -q 'claude-login'; [ $? -ne 0 ]; check "claude-login is not listed as a session" $?
cli revoke "$EMAIL" unlimited_cpu >/dev/null; cli revoke "$EMAIL" unlimited_disk >/dev/null; check "revoke both" $?
restart
[ "$(cpu | cut -d/ -f1)" -gt 0 ]; check "revoked: the CPU limit is back ($(cpu))" $?
if [ -n "${MAM_SANDBOX_HOMES:-}" ]; then
	[ "$(docker exec "$NAME" df -B1 --output=size /home/mam | tail -1 | tr -d ' ')" = "$LIM" ]; check "revoked: the quota is back" $?
fi

# managed tools (docs/design/tooling.md T1): tool_browser -> the next start runs the browser IMAGE VARIANT with MAM_TOOL_BROWSER=1 and
# mam-browser screenshots a page through the exec channel (the app's lib/exec.js -> mam-chatd /exec); revoked -> base image, mam-browser exits 2
UIDN="${NAME##*-u}"; BASEIMG="${MAM_SANDBOX_IMAGE:-mam-sandbox:latest}"
VARIMG=$(echo "$BASEIMG" | sed -E 's/(:[^:\/]+)?$/-browser\1/')
sbx() { timeout 100 docker compose exec -T app node --input-type=module -e "import { openDb } from './server/lib/db.js'; import { config } from './server/lib/config.js'; import { exec } from './server/lib/exec.js'; openDb(config.dbFile); const r = await exec(process.argv[1], Number(process.argv[2]), 90); console.log(r.code + ' ' + r.out.join(' '));" -- "$1" "$UIDN" 2>&1 | tail -1; }
[ "$(docker inspect -f '{{.Config.Image}}' "$NAME")" = "$BASEIMG" ]; check "tools: no tool_browser -> the base image ($BASEIMG)" $?
api "$B/api/bp/v1/claw/sandbox" | py '"browser" in d["tools"]' | grep -q False; check "tools: claw/sandbox lists the tools without browser" $?
cli tools "$EMAIL" | grep -q 'image variant: base'; check "tools: cli says base" $?
cli grant "$EMAIL" tool_browser | grep -q granted; check "grant tool_browser" $?
docker image inspect "$VARIMG" >/dev/null 2>&1; check "tools: the variant image $VARIMG exists on this host" $?
restart
[ "$(docker inspect -f '{{.Config.Image}}' "$NAME")" = "$VARIMG" ]; check "tools: tool_browser -> the browser variant image ($VARIMG)" $?
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" | grep -qx 'MAM_TOOL_BROWSER=1'; check "tools: MAM_TOOL_BROWSER=1 in the container env" $?
api "$B/api/bp/v1/claw/sandbox" | py '"browser" in d["tools"]' | grep -q True; check "tools: claw/sandbox lists browser" $?
out=$(sbx 'mam-browser --path'); echo "$out" | grep -Eq '^0 /.*chromium'; check "tools: mam-browser --path through the exec channel ($out)" $?
out=$(sbx 'mam-browser --check https://example.com'); echo "$out" | grep -Eq '^0 /tmp/mam-browser-[A-Za-z0-9]+\.png [1-9][0-9]{3,}$'; check "tools: mam-browser --check screenshots example.com ($out)" $?
cli revoke "$EMAIL" tool_browser | grep -q revoked; check "revoke tool_browser" $?
restart
[ "$(docker inspect -f '{{.Config.Image}}' "$NAME")" = "$BASEIMG" ]; check "tools: revoked -> the base image again" $?
out=$(sbx 'mam-browser --path; echo rc=$?'); echo "$out" | grep -q 'rc=2'; check "tools: mam-browser --path exits 2 on the base image ($out)" $?
docker exec "$NAME" sh -c 'command -v chromium' >/dev/null 2>&1; [ $? -ne 0 ]; check "tools: chromium is absent from the base image" $?

# packs (docs/design/tooling.md T4): tool_devtools -> MAM_TOOL_PACKS=devtools in the env -> sandbox-entry installs gh / rg / jq / a python venv into the
# home in the BACKGROUND (needs internet: github.com) and stamps ~/.config/mam/tools/devtools.ok; `mam-tools` shows ok; the tools work through the exec
# channel; a restart keeps the stamp and does NOT re-run the installer (log mtime unchanged).
cli grant "$EMAIL" tool_devtools | grep -Eq 'granted|already'; check "packs: grant tool_devtools" $?
restart
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" | grep -qx 'MAM_TOOL_PACKS=devtools'; check "packs: MAM_TOOL_PACKS=devtools in the container env" $?
ok=1; for _ in $(seq 1 24); do sbx 'mam-tools' | grep -Eq 'devtools +ok' && { ok=0; break; }; sleep 5; done
out=$(sbx 'mam-tools'); check "packs: mam-tools shows devtools ok within ~120 s ($out)" $ok
out=$(sbx 'gh --version | head -1'); echo "$out" | grep -Eq '^0 gh version [0-9.]+'; check "packs: gh --version ($out)" $?
out=$(sbx 'rg --version | head -1'); echo "$out" | grep -Eq '^0 ripgrep [0-9.]+'; check "packs: rg --version ($out)" $?
out=$(sbx 'jq --version'); echo "$out" | grep -Eq '^0 jq-[0-9.]+'; check "packs: jq --version ($out)" $?
out=$(sbx '~/.local/venv/bin/python -m pip --version'); echo "$out" | grep -Eq '^0 pip [0-9.]+ from /home/mam/.local/venv'; check "packs: the python venv has pip ($out)" $?
TDIR=/home/mam/.config/mam/tools
m0=$(docker exec "$NAME" stat -c '%Y %s' "$TDIR/devtools.ok" "$TDIR/devtools.log" | tr '\n' ' ')
restart; sleep 8
m1=$(docker exec "$NAME" stat -c '%Y %s' "$TDIR/devtools.ok" "$TDIR/devtools.log" | tr '\n' ' ')
[ -n "$m0" ] && [ "$m0" = "$m1" ]; check "packs: the .ok stamp and log survive a restart untouched, the installer did not re-run ($m0)" $?
sbx 'mam-tools' | grep -Eq 'devtools +ok'; check "packs: mam-tools still shows devtools ok straight after the restart" $?

# mail gateway (docs/design/tooling.md T3): tool_mail -> MAM_MAIL_* in the sandbox env -> mam-mail sends through mailgw into an smtp4dev mail catcher
# (its API: MAM_LIVE_SMTP4DEV_API, default http://localhost:5025; dev/compose.yml has no such service, the stack under test must bring one
# and run the gateway with the smtp backend pointed at it: without both the block is skipped) and writes a tool_events row; revoked -> 403 (exit 1); a forged
# credential (another uid) -> 401; per_day capped (MAM_MAIL_TEST_PER_DAY=1 on the mailgw) -> 429; SMTP straight from the sandbox is dropped (netguard).
SMTP_API="${MAM_LIVE_SMTP4DEV_API:-http://localhost:5025}"
mg() { timeout 20 docker compose exec -T mailgw "$@"; }
MAILGW=0; MAILBACK=; MAILCATCH=0
if docker compose ps --services 2>/dev/null | grep -qx mailgw; then
	MAILGW=1; MAILBACK="$(mg curl -fsS http://localhost:7690/health 2>/dev/null | py 'd.get("backend")' 2>/dev/null || true)"
	c -m 5 -f -o /dev/null "$SMTP_API/api/messages?pageSize=1" && MAILCATCH=1
fi
if [ "$MAILGW" = 1 ] && { [ "$MAILBACK" != smtp ] || [ "$MAILCATCH" != 1 ]; }; then
	echo "SKIP mailgw: these checks need the gateway on the smtp backend (this stack: ${MAILBACK:-no answer}) and an smtp4dev catcher answering at $SMTP_API (MAM_LIVE_SMTP4DEV_API)"
elif [ "$MAILGW" = 1 ]; then
	SUBJ="mailgw-live-$(date +%s)"
	mgwait() { for _ in $(seq 1 40); do [ "$(docker compose ps mailgw --format '{{.Health}}' 2>/dev/null)" = healthy ] && return 0; sleep 1; done; return 1; }
	mgwait; check "mailgw: the service is healthy" $?
	mg curl -fsS http://localhost:7690/health | py '[d["ok"], d["enabled"], d["backend"]]' | grep -q "\[True, True, 'smtp'\]"; check "mailgw: /health 200 = ok, enabled, backend smtp" $?
	docker network inspect "${MAM_SANDBOX_NETWORK:-mam-sandbox}" -f '{{range .Containers}}{{.Name}} {{end}}' | grep -q mailgw; check "mailgw: attached to the restricted sandbox network" $?
	docker network inspect "${MAM_SANDBOX_NETWORK:-mam-sandbox}-lan" -f '{{range .Containers}}{{.Name}} {{end}}' | grep -q mailgw; check "mailgw: attached to the lan sandbox network" $?
	[ "$(docker inspect -f '{{json .NetworkSettings.Ports}}' "$(docker compose ps -q mailgw)" | grep -c HostPort)" = 0 ]; check "mailgw: no published ports" $?
	cli revoke "$EMAIL" tool_mail >/dev/null; restart
	out=$(sbx 'mam-mail --status 2>&1; echo rc=$?'); echo "$out" | grep -q 'rc=2'; check "mailgw: no tool_mail -> mam-mail --status exits 2 ($out)" $?
	docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" | grep -q '^MAM_MAIL_CREDENTIAL='; [ $? -ne 0 ]; check "mailgw: no tool_mail -> no credential in the container env" $?
	cli grant "$EMAIL" tool_mail | grep -q granted; check "grant tool_mail" $?
	restart
	docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" | grep -cE '^MAM_MAIL_(URL|CREDENTIAL|UID)=' | grep -qx 3; check "mailgw: tool_mail -> MAM_MAIL_URL, _CREDENTIAL and _UID in the container env" $?
	out=$(sbx 'mam-mail --status 2>&1; echo rc=$?'); echo "$out" | grep -q 'rc=0' && echo "$out" | grep -q 'enabled; gateway backend smtp'; check "mailgw: mam-mail --status enabled ($out)" $?
	out=$(sbx "mam-mail -s $SUBJ -t live-target@example.test --md '**hello** from the sandbox' 2>&1; echo rc=\$?"); echo "$out" | grep -q 'sent to live-target@example.test' && echo "$out" | grep -q 'rc=0'; check "mailgw: mam-mail sends (exit 0) ($out)" $?
	got=1; for _ in $(seq 1 10); do c -m 5 "$SMTP_API/api/messages?pageSize=100" | grep -q "$SUBJ" && { got=0; break; }; sleep 1; done
	check "mailgw: the message landed in smtp4dev ($SMTP_API)" $got
	cli tools usage "$EMAIL" | grep -Eq '^ +mail +today +1 +7d +1 +total +1$'; check "mailgw: a tool_events row exists (tools usage: 1 today)" $?
	out=$(sbx 'curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $MAM_MAIL_CREDENTIAL" -H "content-type: application/json" -d "{}" "$MAM_MAIL_URL/send/'"$((UIDN + 1))"'"')
	[ "$out" = "0 401" ]; check "mailgw: a forged credential (another uid in the path) -> 401 ($out)" $?
	cli revoke "$EMAIL" tool_mail >/dev/null
	out=$(sbx 'mam-mail -s denied -t live-target@example.test x 2>&1; echo rc=$?'); echo "$out" | grep -q 'not enabled' && echo "$out" | grep -q 'rc=1'; check "mailgw: tool_mail revoked while running -> 403, exit 1, no restart needed ($out)" $?
	cli grant "$EMAIL" tool_mail >/dev/null
	MAM_MAIL_TEST_PER_DAY=1 timeout 120 docker compose up -d mailgw >/dev/null 2>&1; mgwait; check "mailgw: restarted with MAM_MAIL_TEST_PER_DAY=1" $?
	out=$(sbx 'mam-mail -s second -t live-target@example.test x 2>&1; echo rc=$?'); echo "$out" | grep -q 'per_day' && echo "$out" | grep -q 'rc=1'; check "mailgw: the second send today is refused by the per_day cap (429, exit 1) ($out)" $?
	cli grant "$EMAIL" unlimited_tools >/dev/null
	out=$(sbx "mam-mail -s $SUBJ-unl -t live-target@example.test x 2>&1; echo rc=\$?"); echo "$out" | grep -q 'rc=0'; check "mailgw: unlimited_tools lifts the per-member cap ($out)" $?
	cli revoke "$EMAIL" unlimited_tools >/dev/null
	timeout 120 docker compose up -d mailgw >/dev/null 2>&1; mgwait; check "mailgw: restarted without the test cap" $?
	if docker compose ps --services 2>/dev/null | grep -qx netguard; then
		docker exec "$NAME" getent hosts smtp.gmail.com >/dev/null; check "mailgw netguard: smtp.gmail.com resolves from the sandbox" $?
		for prt in 25 465 587; do ! docker exec "$NAME" timeout 5 bash -c "exec 3<>/dev/tcp/smtp.gmail.com/$prt" 2>/dev/null; check "mailgw netguard: direct SMTP to a public host on port $prt fails" $?; done
		if sudo -n iptables -S >/dev/null 2>&1; then sudo -n iptables -S "MAM-${P^^}" | grep -q 'dports 25,465,587 -j DROP'; check "mailgw netguard: the DROP rule is in MAM-${P^^}" $?; fi
	fi
	cli revoke "$EMAIL" tool_mail >/dev/null
else echo "SKIP mailgw: no mailgw service in this compose project"; fi

# admin (docs/design/tooling.md T4): the promoted throwaway admin drives the Members/Tools routes (the settings modal's Members pane): the member row
# with its effective tools, a tier change visible in claw/sandbox, the tools view with the mail gateway health, the site-wide mail switch seen
# by the member's own `mam-mail --status` (and undone).
AM="$B/api/bp/v1/admin"
api "$AM/members" | py '[m["tools"] for m in d if m["email"] == "'"$EMAIL"'"][0]' | grep -q devtools; check "admin: GET admin/members lists the member with its effective tools" $?
api "$AM/members" | py '[m["tier"] for m in d if m["email"] == "'"$EMAIL"'"][0]' | grep -qx low; check "admin: ... on tier low" $?
api -d '{"tier":"med"}' "$AM/members/$UIDN" | py 'd["tier"]' | grep -qx med; check "admin: POST a tier change answers with the new row" $?
api "$B/api/bp/v1/claw/sandbox" | py 'd["tier"]["name"]' | grep -qx med; check "admin: claw/sandbox shows tier med" $?
api -d '{"tier":""}' "$AM/members/$UIDN" | py 'd["tier"]' | grep -qx low; check "admin: the tier is back to the default" $?
[ "$(code -b "$TMP/j" -H "$J" -H "X-WP-Nonce: $N" -d '{"revoke":["admin"]}' "$AM/members/$UIDN")" = 400 ]; check "admin: an admin cannot revoke their own admin" $?
api "$AM/tools" | py '[t["name"] for t in d["registry"]]' | grep -q "'devtools'"; check "admin: GET admin/tools lists the registry" $?
if docker compose ps --services 2>/dev/null | grep -qx mailgw; then
	api "$AM/tools" | py 'd["gateways"]["mail"]["ok"], d["gateways"]["mail"]["backend"]' | grep -q "True smtp"; check "admin: GET admin/tools shows the mail gateway ok (backend smtp)" $?
	cli grant "$EMAIL" tool_mail >/dev/null; restart
	out=$(sbx 'mam-mail --status 2>&1; echo rc=$?'); echo "$out" | grep -q 'rc=0'; check "admin: mam-mail --status enabled before the switch ($out)" $?
	api -d '{"disabled":true}' "$AM/tools/mail" | py 'd["disabled"]["site"]' | grep -q mail; check "admin: POST disable mail" $?
	out=$(sbx 'mam-mail --status 2>&1; echo rc=$?'); echo "$out" | grep -q 'DISABLED' && echo "$out" | grep -q 'rc=1'; check "admin: the member's mam-mail --status says disabled, no restart needed ($out)" $?
	api -d '{"disabled":false}' "$AM/tools/mail" | py 'd["disabled"]["site"]' | grep -qx '\[\]'; check "admin: POST enable mail" $?
	out=$(sbx 'mam-mail --status 2>&1; echo rc=$?'); echo "$out" | grep -q 'rc=0'; check "admin: mam-mail --status enabled again ($out)" $?
	cli revoke "$EMAIL" tool_mail >/dev/null
else echo "SKIP admin gateway checks: no mailgw service in this compose project"; fi

# netguard (server/netguard.js, docs/design/portable-runtime.md item 7): a sandbox has the internet but not the LAN / host / metadata
# service; lan_access opens the LAN only (never 169.254/16); app + edge are never guarded. Needs the compose `netguard` service.
if docker compose ps --services 2>/dev/null | grep -qx netguard; then
	LANT="${MAM_LIVE_LAN_TARGET:-}"; LANH="${LANT%:*}"; LANP="${LANT#*:}"
	[ -n "$LANT" ] || echo "SKIP the netguard LAN checks (a, b, c): MAM_LIVE_LAN_TARGET is not set"
	HOSTIP=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
	tcp() { docker exec "$NAME" timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }
	web() { [ "$(docker exec "$NAME" curl -sS -m 8 -o /dev/null -w '%{http_code}' https://api.github.com 2>/dev/null)" = 200 ]; }
	nets() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$NAME"; }
	[ "$(nets)" = "${MAM_SANDBOX_NETWORK:-mam-sandbox} " ]; check "netguard: no lan_access -> the restricted network only" $?
	web; check "netguard a: internet (api.github.com) works" $?
	[ -z "$LANT" ] || { ! tcp "$LANH" "$LANP"; check "netguard a: LAN $LANT is blocked" $?; }
	! tcp "$HOSTIP" 22; check "netguard a: the docker host's own LAN address ($HOSTIP:22) is blocked" $?
	! tcp 169.254.169.254 80; check "netguard a: 169.254.169.254 is blocked" $?
	docker exec "$NAME" getent hosts api.github.com >/dev/null; check "netguard a: DNS resolves" $?
	[ "$(code -b "$TMP/j" "$B/claw/?arg=sandbox")" = 200 ]; check "netguard a: ttyd through the edge still 200" $?
	api "$B/api/bp/v1/claw/sessions?fresh=1" | grep -q 'claude-'; check "netguard a: the app's chatd /exec still works (sessions listed)" $?
	cli grant "$EMAIL" lan_access >/dev/null; restart
	[ "$(nets)" = "${MAM_SANDBOX_NETWORK:-mam-sandbox}-lan " ]; check "netguard b: lan_access -> the -lan network" $?
	[ -z "$LANT" ] || { tcp "$LANH" "$LANP"; check "netguard b: LAN $LANT connects" $?; }
	! tcp 169.254.169.254 80; check "netguard b: 169.254.169.254 is still blocked" $?
	web; check "netguard b: internet works" $?
	[ "$(code -b "$TMP/j" "$B/claw/?arg=sandbox")" = 200 ]; check "netguard b: ttyd through the edge 200 on the lan network" $?
	cli revoke "$EMAIL" lan_access >/dev/null; restart
	[ -z "$LANT" ] || { ! tcp "$LANH" "$LANP"; check "netguard c: revoked -> LAN blocked again" $?; }
	web; check "netguard c: internet still works" $?
	[ "$(timeout 20 docker compose exec -T app curl -sS -m 8 -o /dev/null -w '%{http_code}' https://api.github.com 2>/dev/null)" = 200 ]; check "netguard d: the app container's own internet works" $?
	if sudo -n iptables -S >/dev/null 2>&1; then
		n1=$(sudo -n iptables -S | grep -c 'MAM-'); timeout 60 docker compose restart netguard >/dev/null 2>&1
		for _ in $(seq 1 30); do [ "$(docker compose ps netguard --format '{{.Health}}' 2>/dev/null)" = healthy ] && break; sleep 1; done
		n2=$(sudo -n iptables -S | grep -c 'MAM-'); [ "$n1" = "$n2" ] && [ "$n1" -gt 0 ]; check "netguard e: restart re-applies without duplicates ($n1 = $n2 MAM- rules)" $?
		[ "$(sudo -n iptables -S | grep 'MAM-' | grep -vc "MAM-${P^^}")" = 0 ]; check "netguard e: only this stack's chains (MAM-${P^^}) exist" $?
	else echo "SKIP netguard e: no passwordless sudo iptables"; fi
else echo "SKIP netguard: no netguard service in this compose project"; fi

docker rm -f "$NAME" >/dev/null 2>&1
if [ -n "${MAM_SANDBOX_HOMES:-}" ]; then sudo -n rm -rf "$HOME_SRC"; else docker volume rm "$HOME_SRC" >/dev/null 2>&1; fi
[ "$FAILS" = 0 ] && echo "ALL PASS" || { echo "$FAILS FAILED"; exit 1; }
