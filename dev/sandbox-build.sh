#!/usr/bin/env bash
# dev/sandbox-build.sh — build the member sandbox image on a Docker host (docs/design/portable-runtime.md P2; replaced the
# CodeBuild → ECR build). The context is sandbox/ plus the single-source chat files staged from journal-app/ and server/,
# streamed as a tar to `docker build`: this machine's docker, or a build host over ssh when one is named (--host H, else
# MAM_BUILD_HOST, else the site file: MAM_SITE_FILE=<path> or --site <name>; deploy/site-values.sh). No host of its own.
#
#   dev/sandbox-build.sh                        # native arch on this machine's docker, tags mam-sandbox:latest + :<date>
#   dev/sandbox-build.sh --site mysite          # ... on the build host that site file names
#   dev/sandbox-build.sh --tag mam-sandbox:x    # another tag (repeatable)
#   dev/sandbox-build.sh --push REGISTRY/REPO [--platform linux/amd64,linux/arm64]
#                                               # buildx --push (native arch unless --platform; multi-arch needs a docker-container
#                                               # builder and, for a foreign arch, qemu binfmt - a host change: ask first)
#   dev/sandbox-build.sh --variant browser      # an image variant of server/lib/tools.json: --target browser, tags mam-sandbox-browser:latest + :<stamp>
#   --stamp S                                   # the :<stamp> tag (default <utc date>-<short sha>; deploy/build.sh passes one for both images)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST=''
TAGS=(); PUSH=''; PLATFORM=''; STAMP=''; VARIANT=''
while [ $# -gt 0 ]; do
	case "$1" in
		--tag) TAGS+=("$2"); shift 2 ;;
		--push) PUSH="$2"; shift 2 ;;
		--platform) PLATFORM="$2"; shift 2 ;;
		--stamp) STAMP="$2"; shift 2 ;;
		--variant) VARIANT="$2"; shift 2 ;;
		--host) HOST="$2"; shift 2 ;;
		--site) MAM_SITE_FILE="$ROOT/site/sites/$2/site.env"; shift 2 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done
. "$ROOT/deploy/site-values.sh"; mam_site_load || exit 2
HOST="${HOST:-${MAM_BUILD_HOST:-local}}"
if [ "$HOST" = local ] && ! command -v docker >/dev/null 2>&1; then
	echo "no docker on this machine: name a build host (--host H, MAM_BUILD_HOST, or a site file with --site <name> / MAM_SITE_FILE)" >&2; exit 2
fi
STAMP="${STAMP:-$(date -u +%Y%m%d-%H%M)-$(git -C "$ROOT" rev-parse --short HEAD)}"
if [ -n "$VARIANT" ]; then   # must be an image variant the registry names (lib/toolsRegistry.js variants())
	node -e 'import(process.argv[1]).then((m) => process.exit(m.variants().includes(process.argv[2]) ? 0 : 1))' "$ROOT/server/lib/toolsRegistry.js" "$VARIANT" \
		|| { echo "unknown variant: $VARIANT (server/lib/tools.json)" >&2; exit 2; }
	[ -z "$PUSH" ] || PUSH="${PUSH}-$VARIANT"   # REGISTRY/mam-sandbox -> REGISTRY/mam-sandbox-browser (tags keep latest + stamp)
fi
if [ -n "$PUSH" ]; then TAGS=("$PUSH:latest" "$PUSH:$STAMP")
elif [ ${#TAGS[@]} -eq 0 ]; then n="mam-sandbox${VARIANT:+-$VARIANT}"; TAGS=("$n:latest" "$n:$STAMP"); fi

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/ctx" && cp -r "$ROOT/sandbox/." "$tmp/ctx/"
node "$ROOT/server/lib/productBundle.js" "$tmp/ctx/product" >/dev/null   # the product bundle = /opt/mam/image (single source with the live store)
find "$tmp/ctx" -name __pycache__ -prune -exec rm -rf {} + ; rm -f "$tmp/ctx/claude/README.md"

args=(--pull); args+=(--target "${VARIANT:-base}"); for t in "${TAGS[@]}"; do args+=(-t "$t"); done
if [ -n "$PUSH" ]; then cmd=(docker buildx build ${PLATFORM:+--platform "$PLATFORM"} --push "${args[@]}" -)
else cmd=(docker build ${PLATFORM:+--platform "$PLATFORM"} "${args[@]}" -); fi
check=(docker run --rm --entrypoint claude "${TAGS[0]}" --version)

echo "building ${TAGS[*]} on ${HOST}"
if [ "$HOST" = local ]; then
	tar -C "$tmp/ctx" -c . | "${cmd[@]}"
	[ -n "$PUSH" ] || "${check[@]}"
else
	q() { printf '%q ' "$@"; }
	tar -C "$tmp/ctx" -c . | timeout 1800s ssh "$HOST" "$(q "${cmd[@]}")"
	[ -n "$PUSH" ] || timeout 60s ssh "$HOST" "$(q "${check[@]}")"
fi
echo "built ${TAGS[*]}"
