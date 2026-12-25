#!/usr/bin/env bash
# deploy/build.sh - build the app and sandbox images for any registry (docs/design/portable-runtime.md P7).
#
#   app     = the repo Dockerfile, context = `git archive HEAD` (committed files only)
#   sandbox = dev/sandbox-build.sh (it owns the context staging: sandbox/ + the single-source chat files), base + one image per
#             variant of the tools registry (server/lib/tools.json): mam-sandbox-browser, ...
#
# Runs on this machine's docker unless a build host is named (over ssh): --host H, else MAM_BUILD_HOST, else the site file
# (MAM_SITE_FILE=<path> or --site <name> = site/sites/<name>/site.env; deploy/site-values.sh). This script holds no host and no
# registry of its own. Tags <REGISTRY>/mam-app:<stamp> + :latest (and mam-sandbox likewise); the registry is --registry, else
# MAM_REGISTRY (environment or site file); none = bare local names (mam-app:..., mam-sandbox:...).
#
#   deploy/build.sh                                   # both images, local tags, on this machine's docker
#   deploy/build.sh --site mysite                     # ... on the build host (and for the registry) that site file names
#   deploy/build.sh --registry ghcr.io/me --push      # buildx build + push, native arch
#   deploy/build.sh --registry ghcr.io/me --push --platform linux/amd64,linux/arm64
#       # multi-arch: the host needs a docker-container buildx builder and qemu binfmt for the foreign arch. Installing binfmt is
#       # a host change this script never does (e.g. `docker run --privileged --rm tonistiigi/binfmt --install arm64`), or build
#       # each arch natively on its own host and push per-arch tags.
#   --only app|sandbox   --host H   --stamp S   --site NAME
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST=''
REGISTRY=''; PUSH=0; PLATFORM=''; ONLY=''
STAMP="$(date -u +%Y%m%d-%H%M)-$(git -C "$ROOT" rev-parse --short HEAD)"
while [ $# -gt 0 ]; do
	case "$1" in
		--registry) REGISTRY="${2%/}"; shift 2 ;;
		--push) PUSH=1; shift ;;
		--platform) PLATFORM="$2"; shift 2 ;;
		--only) ONLY="$2"; shift 2 ;;
		--host) HOST="$2"; shift 2 ;;
		--stamp) STAMP="$2"; shift 2 ;;
		--site) MAM_SITE_FILE="$ROOT/site/sites/$2/site.env"; shift 2 ;;
		*) echo "unknown argument: $1" >&2; exit 2 ;;
	esac
done
. "$ROOT/deploy/site-values.sh"; mam_site_load || exit 2
HOST="${HOST:-${MAM_BUILD_HOST:-local}}"
if [ "$HOST" = local ] && ! command -v docker >/dev/null 2>&1; then
	echo "no docker on this machine: name a build host (--host H, MAM_BUILD_HOST, or a site file with --site <name> / MAM_SITE_FILE)" >&2; exit 2
fi
[ -n "$REGISTRY" ] || REGISTRY="${MAM_REGISTRY:-}"; REGISTRY="${REGISTRY%/}"
PROFILE="${AWS_PROFILE:-${MAM_AWS_PROFILE:-}}"
[ "$PUSH" = 0 ] || [ -n "$REGISTRY" ] || { echo "--push needs a registry (--registry, MAM_REGISTRY or a site file)" >&2; exit 2; }
# The image is built from `git archive HEAD`: a NEW file that committed code imports but that was never `git add`ed is simply absent
# from it, and the app cannot start. So an untracked file in a source directory stops the build.
# Commit it, or delete it; MAM_BUILD_ALLOW_UNTRACKED=1 overrides for a file that really is not part of the product.
if [ "${MAM_BUILD_ALLOW_UNTRACKED:-0}" != 1 ]; then
	stray="$(git -C "$ROOT" ls-files --others --exclude-standard -- server sandbox journal-app connect Dockerfile package.json | head -20)"
	[ -z "$stray" ] || { printf 'build refused: untracked files in the source tree would be missing from the image (the build uses committed files only):\n%s\ncommit or remove them, or set MAM_BUILD_ALLOW_UNTRACKED=1\n' "$stray" >&2; exit 3; }
fi
name() { echo "${REGISTRY:+$REGISTRY/}$1"; }
q() { printf '%q ' "$@"; }
# An ECR registry: log the build host's docker in with this machine's aws CLI (the token is piped, never stored here).
case "$REGISTRY" in *.dkr.ecr.*.amazonaws.com) if [ "$PUSH" = 1 ]; then
	region="${REGISTRY#*.dkr.ecr.}"; region="${region%%.*}"
	login=(docker login --username AWS --password-stdin "$REGISTRY")
	tok="$(timeout 30s aws ${PROFILE:+--profile "$PROFILE"} --region "$region" ecr get-login-password)"
	if [ "$HOST" = local ]; then printf '%s' "$tok" | "${login[@]}" | tail -1
	else printf '%s' "$tok" | timeout 30s ssh "$HOST" "$(q "${login[@]}")" | tail -1; fi
	unset tok
fi ;; esac

if [ "$ONLY" != sandbox ]; then
	app="$(name mam-app)"
	if [ "$PUSH" = 1 ]; then cmd=(docker buildx build ${PLATFORM:+--platform "$PLATFORM"} --push --pull -t "$app:latest" -t "$app:$STAMP" -)
	else cmd=(docker build ${PLATFORM:+--platform "$PLATFORM"} --pull -t "$app:latest" -t "$app:$STAMP" -); fi
	echo "building $app:$STAMP on $HOST"
	if [ "$HOST" = local ]; then
		git -C "$ROOT" archive --format=tar HEAD | "${cmd[@]}"
	else
		git -C "$ROOT" archive --format=tar HEAD | timeout 1800s ssh "$HOST" "$(q "${cmd[@]}")"
	fi
	echo "built $app:$STAMP"
fi

if [ "$ONLY" != app ]; then
	sb="$(name mam-sandbox)"
	if [ "$PUSH" = 1 ]; then args=(--push "$sb"); else args=(--tag "$sb:latest" --tag "$sb:$STAMP"); fi
	"$ROOT/dev/sandbox-build.sh" --host "$HOST" --stamp "$STAMP" ${PLATFORM:+--platform "$PLATFORM"} "${args[@]}"
	# … and every image variant the tools registry names (server/lib/tools.json): mam-sandbox-<variant> with the same stamp
	for v in $(node -e 'import(process.argv[1]).then((m) => console.log(m.variants().join(" ")))' "$ROOT/server/lib/toolsRegistry.js"); do
		if [ "$PUSH" = 1 ]; then args=(--push "$sb"); else args=(--tag "$sb-$v:latest" --tag "$sb-$v:$STAMP"); fi
		"$ROOT/dev/sandbox-build.sh" --host "$HOST" --stamp "$STAMP" --variant "$v" ${PLATFORM:+--platform "$PLATFORM"} "${args[@]}"
	done
fi
