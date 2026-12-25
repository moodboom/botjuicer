#!/usr/bin/env bash
# claw-probe.sh - prove (or disprove) the live terminal chain in ~10 s, the way a browser uses it: edge -> authz gate -> ttyd -> tmux.
# Mints a throwaway cookie session for a member INSIDE the app container (never touches the browser's sessions), runs ws-probe.py
# through the edge on the compose host, destroys the session, and shows what ttyd logged. Needs no browser and no credentials.
#
#   MAM_SITE_FILE=site/sites/<name>/site.env claw-probe.sh     # the first account (uid 1), their newest session, on that site
#   claw-probe.sh --uid 2 --session claude-foo-1234abcd --cwd /home/mam/projects/foo
#   claw-probe.sh --host H --port <edge port> --app <project>-app-1 --sandbox mam-sandbox-u1 --site app.example.com
#
# The script holds no host, port or address (deploy/site-values.sh): --host / --port / --app / --site (the Host header), else the
# site file named by MAM_SITE_FILE (MAM_ROLL_HOST, MAM_ROLL_PORT, <MAM_COMPOSE_PROJECT>-app-1, the host of MAM_SITE_URL).
#
# Reading it: TOKEN 200 + HANDSHAKE 101 + OUTPUT BYTES > 0 + ttyd "WS /ws … started process" = healthy; TOKEN refused 403 = the
# gate (clawAuthz: role / member mode / no running sandbox); HANDSHAKE != 101 with a 200 token = the edge's handling of the /ws
# upgrade (Caddy forward_auth must not pass Upgrade to the app, and @fastify/websocket must stay out of the gate's scope -
# node-app skill "Deploy"); 101 with no output = ttyd/claw-attach/tmux inside the sandbox (ws-probe --basic straight at :7681 next).
set -euo pipefail
HOST=''; PORT=''; APP=''; SBX=mam-sandbox-u1; SITE=''; UID_=1; SESSION=''; CWD=''
while [ $# -gt 0 ]; do
	case "$1" in
		--host) HOST="$2"; shift 2 ;; --port) PORT="$2"; shift 2 ;; --app) APP="$2"; shift 2 ;; --sandbox) SBX="$2"; shift 2 ;;
		--site) SITE="$2"; shift 2 ;; --uid) UID_="$2"; shift 2 ;; --session) SESSION="$2"; shift 2 ;; --cwd) CWD="$2"; shift 2 ;;
		*) echo "unknown arg $1" >&2; exit 2 ;;
	esac
done
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/../../../deploy/site-values.sh"; mam_site_load || exit 2
HOST="${HOST:-${MAM_ROLL_HOST:-}}"; PORT="${PORT:-${MAM_ROLL_PORT:-}}"; APP="${APP:-${MAM_COMPOSE_PROJECT:+$MAM_COMPOSE_PROJECT-app-1}}"
if [ -z "$SITE" ]; then SITE="${MAM_SITE_URL:-}"; SITE="${SITE#*://}"; SITE="${SITE%%/*}"; fi
for v in HOST PORT APP SITE; do
	[ -n "${!v}" ] || { echo "claw-probe: no ${v,,} (--${v,,}, or a site file: MAM_SITE_FILE=site/sites/<name>/site.env; an install's overlay may have a wrapper that names it)" >&2; exit 2; }
done
PRE='const D = await import("/app/server/lib/db.js"); D.openDb("/data/mam.sqlite"); const r = { setCookie() { return r; }, clearCookie() { return r; } }; const S = await import("/app/server/lib/session.js");'
# Everything runs on the host: the probe script travels over ssh stdin and python3 reads it from there.
ssh -o ConnectTimeout=5 "$HOST" "set -euo pipefail; APP='$APP'; SBX='$SBX'; UIDX='$UID_'; SESSION='$SESSION'; CWD='$CWD'; PORT='$PORT'; SITE='$SITE'; PRE='$PRE'
	PROBE=\$(mktemp); cat > \"\$PROBE\"
	# no session named: the member's newest claude-* tmux session in their sandbox (and its cwd from the name's project path)
	if [ -z \"\$SESSION\" ]; then
		SESSION=\$(docker exec \"\$SBX\" sh -c 'tmux -L claw list-sessions -F \"#{session_activity} #{session_name}\" 2>/dev/null | sort -rn | head -1 | cut -d\" \" -f2' </dev/null)
		[ -n \"\$SESSION\" ] || { echo 'no claude-* tmux session in the sandbox - start one (▶) first'; rm -f \"\$PROBE\"; exit 4; }
	fi
	if [ -z \"\$CWD\" ]; then CWD=\$(docker exec \"\$SBX\" tmux -L claw list-panes -t \"=\$SESSION\" -F '#{pane_current_path}' </dev/null 2>/dev/null | head -1 || true); fi
	echo \"probing uid \$UIDX, session \$SESSION, cwd \${CWD:-?}\"
	COOKIE=\$(docker exec \"\$APP\" node --input-type=module -e \"\$PRE const s = S.createSession(r, \$UIDX, 'claw-probe'); console.log(S.COOKIE + '=' + s.id); D.closeDb();\" </dev/null | tail -1)
	SID=\${COOKIE#*=}
	trap 'docker exec \"\$APP\" node --input-type=module -e \"\$PRE S.destroySession(r, \\\"\$SID\\\"); D.closeDb();\" </dev/null >/dev/null 2>&1 || echo \"WARNING: probe session \$SID not destroyed\"; rm -f \"\$PROBE\"' EXIT
	rc=0; timeout 60 python3 \"\$PROBE\" --base \"http://localhost:\$PORT/claw\" --cookie \"\$COOKIE\" --host-header \"\$SITE\" --arg sandbox --arg \"\$SESSION\" --arg \"\$CWD\" || rc=\$?
	echo \"--- ttyd (last 15 s):\"; docker logs --since 15s \"\$SBX\" 2>&1 | grep -E 'WS |started process|invalid|clients' | tail -4 | cut -c1-120
	exit \$rc" < "$HERE/ws-probe.py"
