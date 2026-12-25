#!/usr/bin/env bash
# dev/ship.sh - the ship chain of an install lives in its private overlay (site/ops/ship.sh: tests -> push -> build -> roll of its
# own sites, with its own values). This stub starts it, so the command is `dev/ship.sh [summary file]` in every checkout.
S="$(cd "$(dirname "$0")/.." && pwd)/site/ops/ship.sh"
[ -f "$S" ] || { echo "no site overlay here (site/ops/ship.sh): nothing to ship. Build and roll by hand: deploy/build.sh, deploy/roll.sh" >&2; exit 2; }
exec bash "$S" "$@"
