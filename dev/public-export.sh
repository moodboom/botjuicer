#!/usr/bin/env bash
# public-export.sh: write the public tree to a directory (docs/design/layering.md: the public repository
# is created from this export, one first commit, no history).
#
# The export is `git archive HEAD` (committed files only: nothing untracked, nothing uncommitted, no history) minus
# site/ and minus the paths in site/export-exclude.txt; its .gitignore gains site/, links/, upload/ and .mam/. Then dev/public-check.sh
# and dev/core-alone.sh run on the result.
#
# Usage: dev/public-export.sh [--report | --no-check] <dir>
#   <dir>     where to write. It must not exist yet or be empty, and it must not be in the tracked tree of this
#             repository: outside the checkout, or in a git-ignored place inside it (.mam/tmp/ for trials).
#   --report  run the two checks report-only and exit 0 when the export itself was written
#   --no-check  write the export and stop: neither check runs (dev/turnkey-test.sh: it installs the export, the gate has the checks)
# Exit: 0 written and both checks clean, 1 written but a check has findings (or an excluded path got through),
#       2 usage, a refused directory or a failed export (nothing useful written).
set -u
start=$PWD
here=$(cd "$(dirname "$0")/.." && pwd -P)

report=; out=; nocheck=
while [ $# -gt 0 ]; do
  case "$1" in
    --report) report=--report ;;
    --no-check) nocheck=1 ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "public-export: unknown option $1" >&2; exit 2 ;;
    *) [ -z "$out" ] || { echo "public-export: one directory only" >&2; exit 2; }; out=$1 ;;
  esac
  shift
done
[ -n "$out" ] || { echo "usage: dev/public-export.sh [--report | --no-check] <dir>" >&2; exit 2; }
cd "$here" || exit 2
top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "public-export: $here is not a git checkout" >&2; exit 2; }
top=$(cd "$top" && pwd -P)

# Resolve <dir> without creating it: the deepest existing parent, made physical, plus the rest.
case "$out" in /*) ;; *) out="$start/$out" ;; esac
rest=; p=$out
while [ ! -d "$p" ]; do rest="/$(basename "$p")$rest"; p=$(dirname "$p"); done
out="$(cd "$p" && pwd -P)$rest"
case "$out" in */..|*/../*|*/.|*/./*) echo "public-export: give a plain path (no . or .. parts): $out" >&2; exit 2 ;; esac

# Refusals: a non-empty directory; the checkout itself; a tracked or not-ignored place inside the checkout.
if [ -e "$out" ] && [ ! -d "$out" ]; then echo "public-export: not a directory: $out" >&2; exit 2; fi
if [ -d "$out" ] && [ -n "$(ls -A "$out" 2>/dev/null | head -1)" ]; then
  echo "public-export: refused, the directory is not empty: $out" >&2; exit 2
fi
case "$out/" in
  "$top/")
    echo "public-export: refused, that is the checkout itself" >&2; exit 2 ;;
  "$top"/.git/*)
    echo "public-export: refused, inside .git" >&2; exit 2 ;;
  "$top"/*)
    rel=${out#"$top"/}
    if [ -n "$(git ls-files -- "$rel" | head -1)" ] || ! git check-ignore -q -- "$rel"; then
      echo "public-export: refused, $rel is in the tracked tree of this repository (use .mam/tmp/<name> for a trial)" >&2
      exit 2
    fi ;;
esac

# The excluded paths: site/ always, then site/export-exclude.txt of HEAD's checkout when it is there.
excl=(site)
list="$top/site/export-exclude.txt"
if [ -r "$list" ]; then
  while IFS= read -r line; do
    line=${line%%#*}; line=$(printf '%s' "$line" | sed 's/^[ \t]*//; s/[ \t]*$//; s|/*$||')
    [ -n "$line" ] && excl+=("$line")
  done < "$list"
else
  echo "public-export: note: no site/export-exclude.txt, only site/ is left out"
fi
specs=(.); for e in "${excl[@]}"; do specs+=(":(exclude,top,literal)$e"); done

mkdir -p "$out" || exit 2
if ! git -C "$top" archive --format=tar HEAD -- "${specs[@]}" | tar -xf - -C "$out"; then
  echo "public-export: the export failed" >&2; exit 2
fi
[ -n "$(ls -A "$out" | head -1)" ] || { echo "public-export: the export is empty" >&2; exit 2; }
# The public .gitignore also ignores what an install keeps in its checkout and must never commit to the public repository: the overlay
# (site/), the links and pasted files the app writes into a project (links/, upload/) and working files (.mam/). This repository
# cannot ignore them itself while its own overlay is still a tracked directory of it, so the lines are added here, in the copy.
{
	printf '\n# an install\x27s own files: its private overlay, what the app writes into the project, working files\n'
	for p in site/ links/ upload/ .mam/; do grep -qxF "$p" "$out/.gitignore" 2>/dev/null || printf '%s\n' "$p"; done
} >> "$out/.gitignore"
echo "public-export: wrote $(find "$out" -type f | wc -l) files of $(git rev-parse --short HEAD) to $out (${#excl[@]} paths left out)"

rc=0; hard=0
# Belt and braces: none of the excluded paths may be in the result.
for e in "${excl[@]}"; do
  if [ -e "$out/$e" ]; then echo "public-export: FAIL an excluded path is in the export: $e"; hard=1; fi
done

if [ -n "$nocheck" ]; then [ "$hard" = 1 ] && exit 1; exit 0; fi
echo
bash "$top/dev/public-check.sh" --exported $report "$out" || rc=1
echo
bash "$top/dev/core-alone.sh" $report "$out" || rc=1
[ "$hard" = 1 ] && exit 1
[ -n "$report" ] && exit 0
exit $rc
