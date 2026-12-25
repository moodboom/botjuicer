#!/bin/bash
# dev/roll-probe.sh <stamp> [roll.sh args...] - roll live with deploy/roll.sh while probing the PUBLIC endpoint every 0.1 s, then
# print roll.sh's own phase line and the outage seen from outside (consecutive non-200s). Run from the repo root, after deploy/build.sh.
# roll.sh holds no host of its own: name the site with the roll.sh args (`--site <name>`) or MAM_SITE_FILE.
set -u
S="${1:?usage: dev/roll-probe.sh <stamp> [roll.sh args]}"; shift
# The probed address: MAM_PROBE_URL, else the site's public address (MAM_SITE_URL of the site file) + /api/bp/v1/app-version.
URL="${MAM_PROBE_URL:-}"
if [ -z "$URL" ]; then
	SF="${MAM_SITE_FILE:-}"; prev=""; for a in "$@"; do [ "$prev" != --site ] || SF="site/sites/$a/site.env"; prev="$a"; done
	if [ -n "$SF" ] && [ -f "$SF" ]; then . deploy/site-values.sh; URL="$(mam_site_get "$SF" MAM_SITE_URL)"; URL="${URL:+${URL%/}/api/bp/v1/app-version}"; fi
fi
[ -n "$URL" ] || { echo "roll-probe: no address to probe: set MAM_PROBE_URL, or name a site file that has MAM_SITE_URL (--site <name> / MAM_SITE_FILE)" >&2; exit 2; }
T="$(mktemp -d)"
( end=$(( $(date +%s) + 85 )); while [ "$(date +%s)" -lt "$end" ]; do
	echo "$(date +%s.%N) $(curl -s -o /dev/null -m 2 -w '%{http_code}' "$URL")"; sleep 0.1
done > "$T/probe.log" ) 2>/dev/null &
probe=$!
sleep 1
timeout 120s deploy/roll.sh --stamp "$S" "$@" > "$T/roll.log" 2>&1; rc=$?
grep -i 'outage\|FAIL\|UNDO\|== live\|^roll:' "$T/roll.log" | cut -c1-250 | tail -6
sleep 2; kill "$probe" 2>/dev/null; wait "$probe" 2>/dev/null
awk '$2!="200"{ if(!s)s=$1; n++} $2=="200"&&s&&!d{r=$1; d=1} END{ if(n) printf "probe: %d bad samples, outage %.2f s\n", n, r-s; else print "probe: no bad samples" }' "$T/probe.log"
[ "$rc" = 0 ] || { echo "roll rc=$rc - full log: $T/roll.log" >&2; exit "$rc"; }
rm -rf "$T"
