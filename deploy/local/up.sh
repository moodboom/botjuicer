#!/usr/bin/env bash
# deploy/local/up.sh - the one command of a local install: build both images from this checkout and start the stack on this machine.
#
#   deploy/local/up.sh                              http://localhost:8180
#   MAM_HTTP_PORT=9000 deploy/local/up.sh           another port
#   MAM_LOCAL_NAME=box.lan deploy/local/up.sh       ALSO https://box.lan for the other devices of your network: a caddy container in
#                                                   front, with a certificate of its own authority (deploy/local/https.yml; the name must
#                                                   reach this machine from those devices, and they must trust the authority: see the end)
#
# Needs: Docker with Compose v2, and bash. Nothing else: Node 24 is used when it is installed, else the official node image does
# the two small build steps that need it. Run it again after a `git pull` to upgrade (the data stays in the volumes).
#
# What it does, in order:
#   1. finds the group id of the Docker socket (the one service that talks to Docker needs it)
#   2. writes the settings it chose to dev/.env, WITHOUT changing a line that is already there (so your own edits stay, and a plain
#      `docker compose` in dev/ later means the same stack)
#   3. builds the workspace image and its variants (dev/sandbox-build.sh; MAM_LOCAL_SKIP_SANDBOX=1 skips this on a later run)
#   4. `docker compose up -d --build`: builds the app image from the checkout and starts app, docker proxy, egress guard, mail
#      gateway and the nginx edge (dev/compose.yml)
#   5. waits for /healthz and prints the address and what to do first
#
# The stack is the one of dev/compose.yml; this script only chooses its settings. A fresh install starts with: sign-up open until the
# first account exists (that account is the admin), every member on the unlimited tier, the chat on each member's own Claude login
# (deploy/local/defaults.env), two-step sign-in required. Your own settings go in dev/app.env (dev/app.env.example lists them).
#
# Several stacks on one machine: give each its own COMPOSE_PROJECT_NAME, MAM_HTTP_PORT, MAM_SANDBOX_PREFIX, MAM_SANDBOX_NETWORK,
# MAM_SANDBOX_NET (first two octets, e.g. 172.31), MAM_SANDBOX_IMAGE and MAM_STAGE_IMAGE (the app image's tag) in the environment.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
D="$ROOT/dev"; E="$D/.env"
say() { printf '== %s\n' "$*"; }
die() { printf 'up: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker is not installed (https://docs.docker.com/engine/install/)"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (the 'docker compose' command)"
docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon: is it running, and may this user use it (group docker)?"

# A setting: the environment, else the line in dev/.env, else the default given.
get() { local v="${!1-}"; if [ -z "$v" ] && [ -f "$E" ]; then v="$(sed -n "s/^$1=//p" "$E" | tail -1)"; fi; printf '%s' "${v:-${2-}}"; }
# Write KEY=value to dev/.env unless the file already has a line for KEY. A value from the environment is used for THIS run either
# way (it is exported), but it never replaces a line of the file: change the file to change the stack for good.
keep() { export "$1=$2"; grep -q "^$1=" "$E" 2>/dev/null || printf '%s=%s\n' "$1" "$2" >> "$E"; }
plain() { case "$2" in ''|*[!A-Za-z0-9._:/@-]*) die "$1 has a character this script does not pass on: use letters, digits and . _ : / @ -" ;; esac; }

SOCK=/var/run/docker.sock
GID="$(get MAM_DOCKER_GID)"
if [ -z "$GID" ] && [ -S "$SOCK" ]; then GID="$(stat -c %g "$SOCK" 2>/dev/null || true)"; fi
if [ -z "$GID" ]; then GID="$(getent group docker 2>/dev/null | cut -d: -f3 || true)"; fi
case "$GID" in ''|*[!0-9]*) die "cannot find the group of the Docker socket ($SOCK): set MAM_DOCKER_GID" ;; esac

PROJECT="$(get COMPOSE_PROJECT_NAME botjuicer)"; PORT="$(get MAM_HTTP_PORT 8180)"
SBX="$(get MAM_SANDBOX_IMAGE mam-sandbox:latest)"; NAME="$(get MAM_LOCAL_NAME)"; TLSPORT="$(get MAM_HTTPS_PORT 443)"
plain COMPOSE_PROJECT_NAME "$PROJECT"; plain MAM_SANDBOX_IMAGE "$SBX"
case "$PORT$TLSPORT" in *[!0-9]*) die "MAM_HTTP_PORT and MAM_HTTPS_PORT are numbers" ;; esac
case "$SBX" in *:*) ;; *) SBX="$SBX:latest" ;; esac

mkdir -p "$D"; touch "$E"
keep COMPOSE_PROJECT_NAME "$PROJECT"
keep MAM_DOCKER_GID "$GID"
keep MAM_HTTP_PORT "$PORT"
# The http port is published on THIS machine only (127.0.0.1): a local install is for the person at this machine, and the sign-up page
# shows the confirm link to requests that came in that way. The other devices of the network come in
# by https (MAM_LOCAL_NAME below). MAM_HTTP_BIND=0.0.0.0 publishes it on every interface (a proxy of your own in front): the page then
# never shows the link, it is in the log.
BIND="$(get MAM_HTTP_BIND 127.0.0.1)"; plain MAM_HTTP_BIND "$BIND"
keep MAM_HTTP_BIND "$BIND"
keep MAM_SANDBOX_IMAGE "$SBX"
keep MAM_SITE_PINS "$(get MAM_SITE_PINS ../deploy/local/defaults.env)"
for k in MAM_SANDBOX_PREFIX MAM_SANDBOX_NETWORK MAM_SANDBOX_NET MAM_STAGE_IMAGE; do   # only when given: a second stack on this machine
	v="$(get "$k")"; [ -z "$v" ] || { plain "$k" "$v"; keep "$k" "$v"; }
done
FILES=(-f "$D/compose.yml"); URL="http://localhost:$PORT"
if [ -n "$NAME" ]; then
	plain MAM_LOCAL_NAME "$NAME"
	case "$NAME" in *[/:@]*) die "MAM_LOCAL_NAME is a host name or an address, nothing else (no scheme, no port: MAM_HTTPS_PORT is the port)" ;; esac
	URL="https://$NAME"; [ "$TLSPORT" = 443 ] || URL="$URL:$TLSPORT"
	keep MAM_LOCAL_NAME "$NAME"; keep MAM_HTTPS_PORT "$TLSPORT"
	keep MAM_BASE_URL "$(get MAM_BASE_URL "$URL")"
	keep COMPOSE_FILE "compose.yml:../deploy/local/https.yml"
	FILES+=(-f "$ROOT/deploy/local/https.yml")
fi

# Node for the two build steps of the workspace image (the list of image variants, the product bundle): the installed one when it is
# 24 or newer, else the official image. MAM_LOCAL_NODE=docker forces the image.
if [ "${MAM_LOCAL_NODE:-}" != docker ] && command -v node >/dev/null 2>&1 && [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 24' 2>/dev/null)" = true ]; then
	:
else
	say "no Node 24 on this machine: the node:24 image does the two build steps that need it"
	SHIM="$(mktemp -d)"; trap 'rm -rf "$SHIM"' EXIT
	T="${TMPDIR:-/tmp}"
	cat > "$SHIM/node" <<NODE
#!/bin/sh
exec docker run --rm -i -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$ROOT":"$ROOT":ro -v "$T":"$T" -w "\$PWD" node:24-bookworm-slim node "\$@"
NODE
	chmod +x "$SHIM/node"; PATH="$SHIM:$PATH"; export PATH
	case "$PWD/" in "$ROOT"/*|"$T"/*) ;; *) cd "$ROOT" ;; esac   # the image sees only the checkout and the temp directory
fi

if [ -z "${MAM_LOCAL_SKIP_SANDBOX:-}" ]; then
	STAMP="local-$(date -u +%Y%m%d-%H%M)"
	say "building the workspace image $SBX (the first time: several minutes, it downloads Debian packages, Node, ttyd and Claude Code)"
	"$ROOT/dev/sandbox-build.sh" --host local --stamp "$STAMP" --tag "$SBX"
	for v in $(node -e 'import(process.argv[1]).then((m) => console.log(m.variants().join(" ")))' "$ROOT/server/lib/toolsRegistry.js"); do
		say "building the workspace image variant $v"
		"$ROOT/dev/sandbox-build.sh" --host local --stamp "$STAMP" --variant "$v" --tag "${SBX%:*}-$v:${SBX##*:}"
	done
else
	docker image inspect "$SBX" >/dev/null 2>&1 || die "MAM_LOCAL_SKIP_SANDBOX is set but the image $SBX is not on this machine"
fi

say "building the app image and starting the stack (project $PROJECT)"
docker compose --project-directory "$D" -p "$PROJECT" "${FILES[@]}" up -d --build --remove-orphans

say "waiting for the app"
ok=''
for _ in $(seq 1 120); do
	if docker compose --project-directory "$D" -p "$PROJECT" "${FILES[@]}" exec -T nginx wget -q -O /dev/null http://127.0.0.1/healthz 2>/dev/null; then ok=1; break; fi
	sleep 1
done
[ -n "$ok" ] || { docker compose --project-directory "$D" -p "$PROJECT" "${FILES[@]}" ps; die "no answer on /healthz after 2 minutes: 'docker compose logs app' in $D says why"; }

cat <<DONE
== running: $URL

   1. Open it and create the first account. It becomes the admin, and sign-up closes after it
      (MAM_SIGNUP_OPEN=1 in dev/app.env keeps it open for others).
   2. Confirm the address. This install sends no mail$([ -z "$NAME" ] && [ "$BIND" = 127.0.0.1 ] && echo ": the page shows the confirm link itself (to a browser on this machine only;
      the port is published on 127.0.0.1, not on the network)." || echo ". The link is in the log:
        cd dev && docker compose logs app | grep MAIL-LINK
      (the page shows it only to a browser on this machine at http://localhost:$PORT, never on another address).")
   3. Set up two-step sign-in with an authenticator app when the page asks.
   4. Start a session in a project: the workspace asks you to sign in to Claude with your own account.

   stop:      cd dev && docker compose stop          start again: deploy/local/up.sh (or docker compose up -d)
   remove:    cd dev && docker compose down          (add -v to delete the database and the Claude Code store too;
              the workspaces and their home volumes are listed by: docker ps -a / docker volume ls --filter label=mam.stack)
DONE
[ -z "$NAME" ] || cat <<DONE

   https: other devices must trust this install's own certificate authority once. Its root certificate:
        cd dev && docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt > botjuicer-root.crt
   Import that file as a trusted authority on each device, and make the name $NAME reach this machine from them.
DONE
