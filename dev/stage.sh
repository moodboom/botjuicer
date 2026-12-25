#!/usr/bin/env bash
# dev/stage.sh - a staging stack is one install's own (its host, its directory, its copy of its own data): the script lives in the
# private overlay (site/ops/stage.sh). This stub starts it, so the command is `dev/stage.sh [options]` in every checkout.
S="$(cd "$(dirname "$0")/.." && pwd)/site/ops/stage.sh"
[ -f "$S" ] || { echo "no site overlay here (site/ops/stage.sh): no staging stack is defined. A local one: deploy/local/up.sh, or dev/compose.yml by hand" >&2; exit 2; }
exec bash "$S" "$@"
