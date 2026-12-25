#!/usr/bin/env bash
# deploy/prune.sh [--dry-run] - the retention step of every deploy: remove this product's superseded images on THIS Docker host and,
# where images are built, cap the build cache. Runs on the Docker host itself (the rolls feed or call it there), as the last step
# of a successful roll, detached.
#
# It never touches a volume, never forces a removal (`docker rmi` without -f: an image a container uses refuses, and stays), never
# stops or removes a container, and never touches an image outside the product's families (mam-app, mam-stage, mam-sandbox and its
# variants mam-sandbox-<name>). It ALWAYS exits 0 once it has started: a busy Docker, a refused removal or a missing file is a
# warning on stderr, never a failed deploy. (Exit 2 = a bad argument.)
#
# Kept, per family:
#   1. every tag an .env in MAM_PRUNE_ENVS pins (MAM_APP_IMAGE / MAM_SANDBOX_IMAGE / MAM_STAGE_IMAGE; a pinned mam-sandbox tag also
#      keeps that tag of every variant). A pinned sandbox image has NO container between two workspace starts: "in use" is not enough.
#   2. the pins of the newest MAM_KEEP_ROLLBACKS `.env.bak-<stamp>` files beside each .env (what was live before the last rolls);
#   3. every image a container references, running or stopped;
#   4. every tag that is not a build stamp (`latest`, `staging`, hand-made names);
#   5. the newest N build stamps (YYYYMMDD-HHMM-<commit>), N per family below;
#   6. of the UNTAGGED images of a product repository (a host that pulls `:latest`: each pull leaves the previous one untagged),
#      the newest MAM_KEEP_UNTAGGED per repository.
# Everything else of the product goes, one `docker rmi` at a time.
#
# Settings (environment; per site, set by the script that calls it):
#   MAM_PRUNE_ENVS         the .env files whose pins are kept, space separated (default: ./.env). A named file that is missing = nothing is removed.
#   MAM_KEEP_APP           10   newest mam-app stamps        MAM_KEEP_STAGE   2   newest mam-stage stamps
#   MAM_KEEP_SANDBOX       2    newest stamps of mam-sandbox and of each variant
#   MAM_KEEP_ROLLBACKS     3    newest .env.bak-<stamp> files read as pins (and kept)
#   MAM_KEEP_UNTAGGED      1    untagged images kept per product repository (the previous `:latest`)
#   MAM_PRUNE_DANGLING     0    1 = also remove untagged images of NO repository (a host that is the product's alone; never where other projects build)
#   MAM_PRUNE_ENV_BAKS     1    remove `.env.bak-<stamp>` files whose stamp has no image left (never the newest MAM_KEEP_ROLLBACKS)
#   MAM_BUILD_CACHE_KEEP   unset = the build cache is not touched (a host that does not build); e.g. 20GB = `docker builder prune` down to
#                          that size, least recently used first (never -a)
#   MAM_PRUNE_MAX_LOAD     unset = no check; e.g. 12 = do nothing while the 1-minute load is above it, and stop early when it rises
#   MAM_PRUNE_TIMEOUT      300  seconds for one docker call
set -uo pipefail
DRY=0; tmp=''
case "${1:-}" in --dry-run) DRY=1 ;; '') ;; *) echo "usage: deploy/prune.sh [--dry-run]" >&2; exit 2 ;; esac
[ $# -le 1 ] || { echo "usage: deploy/prune.sh [--dry-run]" >&2; exit 2; }

warn() { echo "prune: WARNING $*" >&2; }
num() { case "$2" in ''|*[!0-9]*) echo "$3" ;; *) echo "$2" ;; esac; }   # num NAME VALUE DEFAULT
KEEP_APP="$(num app "${MAM_KEEP_APP:-}" 10)"; KEEP_STAGE="$(num stage "${MAM_KEEP_STAGE:-}" 2)"; KEEP_SANDBOX="$(num sandbox "${MAM_KEEP_SANDBOX:-}" 2)"
KEEP_ROLLBACKS="$(num rollbacks "${MAM_KEEP_ROLLBACKS:-}" 3)"; KEEP_UNTAGGED="$(num untagged "${MAM_KEEP_UNTAGGED:-}" 1)"
DANGLING="${MAM_PRUNE_DANGLING:-0}"; ENV_BAKS="${MAM_PRUNE_ENV_BAKS:-1}"; MAX_LOAD="${MAM_PRUNE_MAX_LOAD:-}"
T="$(num timeout "${MAM_PRUNE_TIMEOUT:-}" 300)"
ENVS="${MAM_PRUNE_ENVS:-.env}"
D='[0-9]'; STAMP_RE="^$D$D$D$D$D$D$D$D-$D$D$D$D-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]+\$"   # no {n}: mawk has none
dk() { if command -v timeout >/dev/null 2>&1; then timeout "${T}s" docker "$@"; else docker "$@"; fi; }
load_high() {   # true when a limit is set and the 1-minute load is above it
	[ -n "$MAX_LOAD" ] && [ -r /proc/loadavg ] || return 1
	awk -v m="$MAX_LOAD" '{ exit !($1 > m) }' /proc/loadavg
}

# plan: the selection, with no Docker in it. Reads tab-separated lines and prints one line per product image:
#   keep|delete <TAB> ref <TAB> image id <TAB> reason        (ref = repository:tag, or the image id for an untagged image)
# Input, in this order: U <image id> (held by a container), N <image name as the container names it>, P <name:tag> <where the pin is>,
# then I <id> <repository> <tag> <created>, sorted newest first (tag descending, then created descending).
plan() {
	awk -F '\t' -v OFS='\t' -v kapp="$KEEP_APP" -v kstage="$KEEP_STAGE" -v ksb="$KEEP_SANDBOX" -v kun="$KEEP_UNTAGGED" -v dangling="$DANGLING" -v stamp_re="$STAMP_RE" '
	function family(repo,    a, n) { n = split(repo, a, "/"); return a[n] }
	function keepn(fam) { return fam == "mam-app" ? kapp : fam == "mam-stage" ? kstage : ksb }
	function pinned(fam, tag) {
		if ((fam SUBSEP tag) in pin) return pin[fam SUBSEP tag]
		if (fam ~ /^mam-sandbox-/ && (("mam-sandbox" SUBSEP tag) in pin)) return pin["mam-sandbox" SUBSEP tag]
		return ""
	}
	$1 == "U" { used[$2] = 1; next }
	$1 == "N" { usedname[$2] = 1; next }
	$1 == "P" {
		i = match($2, /:[^:\/]*$/); if (!i) next
		k = family(substr($2, 1, i - 1)) SUBSEP substr($2, i + 1); if (!(k in pin)) pin[k] = $3; next   # the first source names it: the .env before its backups
	}
	$1 != "I" { next }
	{
		id = $2; repo = $3; tag = $4; fam = family(repo); ref = repo ":" tag
		if (repo == "<none>") {   # an image of no repository: not provably ours
			if (dangling != 1) next
			if (id in used) print "keep", id, id, "untagged, no repository: used by a container"
			else print "delete", id, id, "untagged, no repository (dangling)"
			next
		}
		if (fam !~ /^mam-(app|stage|sandbox(-[a-z0-9]+)?)$/) next   # another project: never listed, never touched
		if (tag == "<none>") {
			if (id in used) print "keep", id, id, "untagged " repo ": used by a container"
			else if (++untagged[repo] <= kun) print "keep", id, id, "untagged " repo ": the previous one (newest " kun ")"
			else print "delete", id, id, "untagged " repo ": superseded"
			next
		}
		if (tag !~ stamp_re) { print "keep", ref, id, "not a build stamp (moving or named tag)"; next }
		if (!((fam SUBSEP tag) in rank)) rank[fam SUBSEP tag] = ++stamps[fam]   # newest first: the input is sorted
		p = pinned(fam, tag)
		if (p != "") print "keep", ref, id, "pinned by " p
		else if ((id in used) || (ref in usedname)) print "keep", ref, id, "used by a container"
		else if (rank[fam SUBSEP tag] <= keepn(fam)) print "keep", ref, id, "newest " keepn(fam) " of " fam
		else print "delete", ref, id, "older than the newest " keepn(fam) " of " fam
	}'
}

# pins FILE - the name:tag values an env file pins, one per line
pins() { sed -n 's/^MAM_\(APP\|SANDBOX\|STAGE\)_IMAGE=//p' "$1" | tr -d "\"'" | sed 's/[[:space:]]*$//'; }
# baks FILE - the .env.bak-<stamp> files beside an env file, newest stamp first
baks() { ls -1 "$1".bak-* 2>/dev/null | awk -v re="$STAMP_RE" '{ s = $0; sub(/^.*\.bak-/, "", s); if (s ~ re) print s "\t" $0 }' | sort -r | cut -f2; }

main() {
	command -v docker >/dev/null 2>&1 || { warn "no docker on this host: nothing done"; return 0; }
	if command -v flock >/dev/null 2>&1; then
		exec 9>"${TMPDIR:-/tmp}/mam-prune.$(id -u).lock" && { flock -n 9 || { warn "another prune is running: nothing done"; return 0; }; }
	fi
	if load_high; then warn "the load ($(cut -d' ' -f1 /proc/loadavg)) is above $MAX_LOAD: nothing done, the next roll tries again"; return 0; fi
	dk info >/dev/null 2>&1 || { warn "Docker does not answer: nothing done"; return 0; }
	tmp="$(mktemp -d)" || { warn "no temporary directory: nothing done"; return 0; }
	trap 'rm -rf "$tmp"' EXIT

	# 1. what must stay: container images, pins
	: > "$tmp/in"
	local f b n ids
	for f in $ENVS; do
		[ -f "$f" ] || { warn "the env file $f is missing, so its pins are unknown: nothing removed"; return 0; }
		pins "$f" | awk -v s="$f" 'NF { print "P\t" $0 "\t" s }' >> "$tmp/in"
		n=0
		for b in $(baks "$f"); do
			n=$((n + 1)); [ "$n" -le "$KEEP_ROLLBACKS" ] || break
			pins "$b" | awk -v s="$b" 'NF { print "P\t" $0 "\t" s " (rollback)" }' >> "$tmp/in"
		done
	done
	ids="$(dk ps -aq --no-trunc 2>"$tmp/err")" || { warn "could not list the containers ($(head -1 "$tmp/err")): nothing removed"; return 0; }
	if [ -n "$ids" ]; then
		# a container that vanishes between the two calls makes inspect fail: try again once, then give up rather than guess
		# shellcheck disable=SC2086
		dk inspect --type container -f $'U\t{{.Image}}\nN\t{{.Config.Image}}' $ids > "$tmp/used" 2>/dev/null || {
			ids="$(dk ps -aq --no-trunc 2>/dev/null)" || ids=''
			# shellcheck disable=SC2086
			[ -z "$ids" ] || dk inspect --type container -f $'U\t{{.Image}}\nN\t{{.Config.Image}}' $ids > "$tmp/used" 2>"$tmp/err" \
				|| { warn "could not read the containers' images ($(head -1 "$tmp/err")): nothing removed"; return 0; }
		}
		cat "$tmp/used" >> "$tmp/in"
	fi
	dk image ls --no-trunc --format $'I\t{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.CreatedAt}}' > "$tmp/images" 2>"$tmp/err" \
		|| { warn "could not list the images ($(head -1 "$tmp/err")): nothing removed"; return 0; }
	LC_ALL=C sort -t "$(printf '\t')" -k4,4r -k5,5r "$tmp/images" >> "$tmp/in"

	# 2. the plan
	plan < "$tmp/in" > "$tmp/plan" || { warn "the selection failed: nothing removed"; return 0; }
	local nkeep ndel
	nkeep="$(grep -c '^keep' "$tmp/plan" || true)"; ndel="$(grep -c '^delete' "$tmp/plan" || true)"

	# the .env.bak-<stamp> files of stamps that have no image left after this run (never the newest KEEP_ROLLBACKS)
	: > "$tmp/baks"
	if [ "$ENV_BAKS" = 1 ]; then
		awk -F '\t' '$1 == "keep" { n = split($2, a, ":"); if (n > 1) print a[n] }' "$tmp/plan" | sort -u > "$tmp/kepttags"
		for f in $ENVS; do
			baks "$f" | awk -v k="$KEEP_ROLLBACKS" 'NR > k' | while read -r b; do
				grep -qxF -- "${b##*.bak-}" "$tmp/kepttags" || echo "$b"
			done >> "$tmp/baks"
		done
	fi
	local nbak cacheflag=''; nbak="$(grep -c . "$tmp/baks" || true)"
	if [ -n "${MAM_BUILD_CACHE_KEEP:-}" ]; then
		if ! echo "$MAM_BUILD_CACHE_KEEP" | grep -Eq '^[0-9]+(\.[0-9]+)?[kKmMgGtT]?[bB]?$'; then warn "MAM_BUILD_CACHE_KEEP='$MAM_BUILD_CACHE_KEEP' is not a size: the build cache is left alone"
		else
			# the flag was renamed (Docker 28: --reserved-space; --keep-storage before)
			cacheflag=--keep-storage; dk builder prune --help 2>/dev/null | grep -q -- '--reserved-space' && cacheflag=--reserved-space
		fi
	fi

	if [ "$DRY" = 1 ]; then
		cat "$tmp/plan"
		sed 's/^/delete-file\t/' "$tmp/baks"
		[ -z "$cacheflag" ] || printf 'build-cache\tdocker builder prune -f %s %s\n' "$cacheflag" "$MAM_BUILD_CACHE_KEEP"
		echo "prune (dry run): $ndel image(s) would be removed, $nkeep kept, $nbak .env.bak file(s) would be removed; nothing was changed"
		return 0
	fi

	# 3. remove, one at a time, never forced. A refusal (an image in use, a tag that is gone) is a warning.
	renice -n 19 $$ >/dev/null 2>&1 || true; ionice -c3 -p $$ >/dev/null 2>&1 || true
	local kind ref id reason done_n=0 fail_n=0 stopped=0
	while IFS="$(printf '\t')" read -r kind ref id reason; do
		[ "$kind" = delete ] || continue
		if [ $(( (done_n + fail_n) % 20 )) = 19 ] && load_high; then warn "the load rose above $MAX_LOAD: stopped after $done_n removal(s), the next roll goes on"; stopped=1; break; fi
		if dk rmi -- "$ref" >/dev/null 2>"$tmp/err" </dev/null; then done_n=$((done_n + 1)); echo "removed $ref"
		else fail_n=$((fail_n + 1)); warn "not removed: $ref ($(head -1 "$tmp/err" | cut -c1-160))"; fi
	done < "$tmp/plan"
	local bak_n=0
	if [ "$stopped" = 0 ]; then
		while read -r b; do [ -n "$b" ] && rm -f -- "$b" && bak_n=$((bak_n + 1)); done < "$tmp/baks"
	fi
	echo "prune: $done_n image(s) removed, $fail_n refused, $nkeep kept, $bak_n .env.bak file(s) removed"
	if [ -n "$cacheflag" ] && [ "$stopped" = 0 ]; then
		if load_high; then warn "the load is above $MAX_LOAD: the build cache is left for the next roll"
		else echo "prune: build cache to $MAM_BUILD_CACHE_KEEP: $(dk builder prune -f "$cacheflag" "$MAM_BUILD_CACHE_KEEP" 2>&1 </dev/null | tail -1)" || warn "the build cache prune failed"; fi
	fi
	return 0
}
main || warn "stopped early"
exit 0
