#!/usr/bin/env bash
# deploy/site-values.sh - sourced by the build, roll and deploy scripts: the values that are true of ONE install (its build host, its
# compose host and directory, its port, its registry) come from flags, else from the environment, else from a site file. The scripts
# themselves hold no host, no directory and no address.
#
# A site file is plain KEY=value lines (KEY = capitals, digits, underscore; the value is the rest of the line as it is: no quotes, no
# trailing comment); blank lines and lines that start with # are skipped. It is READ, never run. Name it with MAM_SITE_FILE=<path>, or
# with the flag `--site <name>` of the scripts (= <checkout>/site/sites/<name>/site.env, the private overlay of an install).
#
#   mam_site_load          every KEY of $MAM_SITE_FILE that is NOT already set becomes a shell variable (not exported: a script this
#                          one starts sees only what it is handed). No file named = nothing happens. A named file that is missing = error.
#   mam_site_get FILE KEY  print one value of one file (empty when absent); for a script that reads two sites
mam_site_load() {
	local f="${MAM_SITE_FILE:-}" line k
	[ -n "$f" ] || return 0
	[ -f "$f" ] || { echo "site file not found: $f (MAM_SITE_FILE / --site)" >&2; return 1; }
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in ''|'#'*) continue ;; esac
		k="${line%%=*}"
		case "$k" in "$line"|''|[0-9]*|*[!A-Z0-9_]*) echo "site file $f: not a KEY=value line: ${k:0:40}" >&2; return 1 ;; esac
		[ -n "${!k+x}" ] || printf -v "$k" '%s' "${line#*=}"
	done < "$f"
}
mam_site_get() {
	[ -f "$1" ] || { echo "site file not found: $1" >&2; return 1; }
	local line
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in "$2="*) printf '%s\n' "${line#*=}"; return 0 ;; esac
	done < "$1"
}
