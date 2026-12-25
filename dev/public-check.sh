#!/usr/bin/env bash
# public-check.sh: is this tree clean enough to be public? (docs/design/layering.md, "The public tree is clean".)
#
# Scans a tree for strings that must not be in the public release:
#   - the denylist: site/denylist.txt of THIS checkout (an install's own host names, domains, account id, addresses, names,
#     repositories ...). It lives under site/, which never goes public; without it only the generic patterns run;
#   - generic secret shapes: provider keys and tokens, private key blocks, URLs with a password, password-shaped
#     assignments, ssh public keys.
# It prints file names, counts and the pattern CLASS NAME only. It never prints a matched line, a matched string or a
# pattern of the denylist (every search runs in count mode).
#
#
# The allowlist (dev/public-allow.txt, public): a finding that was read and is not a secret (an invented value a test needs, a
# placeholder, a constant's name) is listed there as `<path>:<class>=<lines> <reason>` and is then not counted. It is exact: a
# listed file whose count changed is a finding again, and an entry that matches nothing any more (a stale entry) fails the check.
# An entry of a DENYLIST class is only ever a scrub that waits for its turn: such entries are counted and printed on every run.
#
# Usage: dev/public-check.sh [--report] [--files] [--exported] [--denylist FILE] [--allow FILE] [DIR]
#   DIR         the tree to scan (default: this checkout). The top of a git work tree = its tracked files; any other
#               directory (an export) = every file in it. site/, node_modules/ and .mam/ at the top of DIR are never scanned.
#   --report    print the counts only (per class, per area) and exit 0 whatever was found
#   --files     with --report: also print the list of files
#   --exported  in a git work tree: leave out the paths of site/export-exclude.txt too, so the scan covers what
#               dev/public-export.sh would publish, as the files are now (uncommitted edits included). This is the gate's line.
#               On an export (any other directory) the scan is the same, and `gitleaks dir --redact` runs over it as well when gitleaks
#               is on PATH ("gitleaks: not installed, skipped" otherwise; its findings fail the check).
#   --denylist  another denylist file (default: site/denylist.txt next to this script's dev/; env MAM_DENYLIST)
#   --allow     another allowlist file (default: dev/public-allow.txt next to this script; /dev/null = none)
# Exit: 0 clean, 1 findings or a stale allowlist entry, 2 usage or a broken pattern or allowlist line. Uses rg when present, grep otherwise.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)

report=0; wantfiles=0; exported=0; deny=${MAM_DENYLIST:-$here/site/denylist.txt}; allow=$here/dev/public-allow.txt; dir=
while [ $# -gt 0 ]; do
  case "$1" in
    --report) report=1 ;;
    --files) wantfiles=1 ;;
    --exported) exported=1 ;;
    --allow) [ $# -ge 2 ] || { echo "public-check: --allow needs a file" >&2; exit 2; }; allow=$2; shift ;;
    --denylist) [ $# -ge 2 ] || { echo "public-check: --denylist needs a file" >&2; exit 2; }; deny=$2; shift ;;
    -h|--help) sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "public-check: unknown option $1" >&2; exit 2 ;;
    *) [ -z "$dir" ] || { echo "public-check: one directory only" >&2; exit 2; }; dir=$1 ;;
  esac
  shift
done
files=1; [ "$report" = 1 ] && files=$wantfiles
dir=${dir:-$here}
[ -d "$dir" ] || { echo "public-check: no such directory: $dir" >&2; exit 2; }
dir=$(cd "$dir" && pwd -P)
cd "$dir" || exit 2

# The generic secret shapes (same line format as the denylist: <class> <ERE>). Case sensitive.
generic() { cat <<'EOF'
aws-access-key      \b(AKIA|ASIA)[0-9A-Z]{16}\b
stripe-key          \b(sk|rk)_(live|test)_[0-9A-Za-z]{16,}
stripe-key          \bwhsec_[0-9A-Za-z]{16,}
anthropic-key       \bsk-ant-[A-Za-z0-9_-]{20,}
github-token        \bgh[pousr]_[A-Za-z0-9]{30,}
github-token        \bgithub_pat_[A-Za-z0-9_]{30,}
gitlab-token        \bglpat-[A-Za-z0-9_-]{20,}
slack-token         \bxox[abprs]-[A-Za-z0-9-]{10,}
google-api-key      \bAIza[0-9A-Za-z_-]{35}
firecrawl-key       \bfc-[0-9a-f]{20,}
private-key-block   -----BEGIN [A-Z ]*PRIVATE KEY-----
bearer-token        [Bb]earer [A-Za-z0-9._~+/-]{24,}
url-with-password   [a-z][a-z0-9+.-]*://[^/:@ "'`]+:[^/@ "'`$<{]{6,}@[A-Za-z0-9]
password-assign     ([Pp]assword|PASSWORD|[Pp]asswd|PASSWD|[Ss]ecret|SECRET|[Tt]oken|TOKEN|api_?key|API_?KEY)[A-Za-z_]*["']?[ \t]*[:=][ \t]*["'][^"'$<{} ]{12,}["']
ssh-public-key      ssh-(ed25519|rsa) AAAA[0-9A-Za-z+/=]+
EOF
}

# Tracked files when DIR is the top of a work tree, every file otherwise.
tracked=0
if top=$(git rev-parse --show-toplevel 2>/dev/null) && [ "$(cd "$top" && pwd -P)" = "$dir" ]; then tracked=1; fi
have_rg=0; command -v rg >/dev/null 2>&1 && have_rg=1

# lsfiles: the tracked files outside site/, NUL-separated, without tracked links (mode 120000: a link into site/ is not public text).
# With --exported the paths of site/export-exclude.txt are left out as well (the same list and the same reading as dev/public-export.sh).
specs=(. ':(exclude)site')
if [ "$exported" = 1 ]; then
  # not a work tree (an export, or an unpacked release): there is nothing to leave out, the directory is scanned whole
  if [ "$tracked" = 1 ] && [ -r "$dir/site/export-exclude.txt" ]; then
    while IFS= read -r line; do
      line=${line%%#*}; line=$(printf '%s' "$line" | sed 's/^[ \t]*//; s/[ \t]*$//; s|/*$||')
      [ -n "$line" ] && specs+=(":(exclude,top,literal)$line")
    done < "$dir/site/export-exclude.txt"
  fi
fi
lsfiles() { git ls-files -s -z -- "${specs[@]}" | perl -0 -ne 'print $1, "\0" if /^(?!120000)\d+ \S+ \d+\t(.*)\0$/s'; }

# count <pattern args...>: prints "path:count" for every file with at least one matching line. Never the match.
count() {
  if [ "$tracked" = 1 ]; then
    if [ "$have_rg" = 1 ]; then lsfiles | xargs -0 -r rg -c --with-filename --no-messages "$@"
    else lsfiles | xargs -0 -r grep -IcHE "$@" | grep -v ':0$'; fi
  else
    if [ "$have_rg" = 1 ]; then rg -c --with-filename --no-messages --hidden --no-ignore -g '!/.git' -g '!/site' -g '!/node_modules' -g '!/.mam' "$@" .
    else grep -rIcE --exclude-dir=.git "$@" . | grep -v ':0$' | grep -vE '^\./(site|node_modules|\.mam)/'; fi
  fi
  return 0
}

# scan <kind> <pattern file or -> : one count run per class, lines "kind<TAB>class<TAB>path<TAB>count" on stdout.
scan() {
  local kind=$1 src=$2 class pats args p
  while read -r class; do
    mapfile -t pats < <(awk -v c="$class" '!/^[ \t]*(#|$)/ && $1==c { sub(/^[ \t]*[^ \t]+[ \t]+/, ""); sub(/[ \t]+$/, ""); print }' "$src")
    args=(); for p in "${pats[@]}"; do [ -n "$p" ] && args+=(-e "$p"); done
    [ ${#args[@]} -gt 0 ] || continue
    count "${args[@]}" | awk -v k="$kind" -v c="$class" '{ i = match($0, /:[0-9]+$/); if (!i) next
      f = substr($0, 1, i - 1); sub(/^\.\//, "", f); print k "\t" c "\t" f "\t" substr($0, i + 1) }'
  done < <(awk '!/^[ \t]*(#|$)/ && !s[$1]++ { print $1 }' "$src")
}

tmp=$(mktemp) || exit 2; gen=$(mktemp) || exit 2; all=$(mktemp) || exit 2; alw=$(mktemp) || exit 2; ran=$(mktemp) || exit 2
trap 'rm -f "$tmp" "$gen" "$all" "$alw" "$ran"' EXIT
generic > "$gen"
denynote="none (generic secret shapes only)"
if [ -r "$deny" ]; then scan deny "$deny" > "$all"; denynote=${deny#"$here"/}; awk '!/^[ \t]*(#|$)/ { print "deny\t" $1 }' "$deny" >> "$ran"; fi
scan secret "$gen" >> "$all"
awk '{ print "secret\t" $1 }' "$gen" >> "$ran"

# The allowlist: "<path>:<class>=<lines> <reason>" (the path may hold spaces and colons: the LAST ":<class>=<n>" before the reason counts).
allowrc=0; allownote=
if [ -r "$allow" ] && [ -s "$allow" ]; then
  if ! awk '!/^[ \t]*(#|$)/ {
      if (!match($0, /:[a-z][a-z0-9-]*=[0-9]+[ \t]+[^ \t]/)) { printf "public-check: bad allowlist line %d (want <path>:<class>=<lines> <reason>)\n", NR > "/dev/stderr"; bad = 1; next }
      path = substr($0, 1, RSTART - 1); rest = substr($0, RSTART + 1); split(rest, a, /[= \t]/)
      if (seen[path, a[1]]++) { printf "public-check: allowlist line %d repeats an entry\n", NR > "/dev/stderr"; bad = 1; next }
      print path "\t" a[1] "\t" a[2] }
    END { exit bad }' "$allow" > "$alw"; then exit 2; fi
  # a finding that an entry names with the same count is dropped; an entry of a class that ran and that names no such finding is stale
  awk -F'\t' -v out="$tmp" -v havedeny="$([ -r "$deny" ] && echo 1 || echo 0)" '
    FILENAME == ARGV[1] { ran[$2] = $1; next }
    FILENAME == ARGV[2] {                                          # the entries: path, class, lines
      if (!($2 in ran) && !havedeny) { skipped++; next }           # a denylist class, and no denylist here: nothing to compare
      want[$1, $2] = $3; next }
    { key = $3 SUBSEP $2                                           # the findings: kind, class, path, lines
      if (key in want && want[key] == $4) { used[key] = 1; if ($1 == "deny") { pend++; pf[$3] = 1 } else ok++; next }
      if (key in want) { printf "public-check: allowlist count differs (listed %d, found %d): %s:%s\n", want[key], $4, $3, $2; used[key] = 1; diff++ }
      print > out }
    END {
      for (k in want) if (!(k in used)) { split(k, p, SUBSEP); printf "public-check: STALE allowlist entry (no such finding any more): %s:%s\n", p[1], p[2]; stale++ }
      for (f in pf) npf++
      printf "allowlist: %d secret-shape entries used", ok
      if (pend) printf "; PENDING: %d denylist entries in %d files wait for their scrub", pend, npf
      if (skipped) printf "; %d denylist entries not compared (no denylist here)", skipped
      printf "; %d stale, %d with another count\n", stale, diff
      exit (stale + diff) ? 1 : 0 }' "$ran" "$alw" "$all" > "$alw.note" || allowrc=1
  allownote=$(cat "$alw.note"); rm -f "$alw.note"; [ -e "$tmp" ] || : > "$tmp"
else
  cp "$all" "$tmp"
fi

if [ "$tracked" = 1 ]; then nfiles=$(lsfiles | tr -cd '\0' | wc -c)
else nfiles=$(find . -path ./.git -prune -o -path ./site -prune -o -path ./node_modules -prune -o -path ./.mam -prune -o -type f -print | wc -l); fi

echo "public-check: $dir ($nfiles files, $(if [ "$tracked" = 1 ]; then [ "$exported" = 1 ] && echo "tracked and exported" || echo tracked; else echo all; fi); denylist: $denynote)"
[ -n "$allownote" ] && printf '%s\n' "$allownote"
awk -F'\t' -v showfiles="$files" -v allowbad="$allowrc" '
function area(f) {
  if (f ~ /^(server|journal-app|sandbox|connect)\//) return "core"
  if (f ~ /^test\//) return "test"
  if (f ~ /^dev\//) return "dev"
  if (f ~ /^deploy\//) return "deploy"
  if (f ~ /^design\//) return "design"
  if (f ~ /^\.claude\//) return "skills"
  if (f ~ /^(ext|links|upload)\// || f ~ /^(ToDo\.md|ToDo\.txt|Archive\.md)$/) return "private"
  if (f !~ /\//) return "root"
  return "other"
}
{ kind = $1; cls = $2; f = $3; n = $4
  if (!((kind, cls) in cf)) { order[++no] = kind SUBSEP cls }
  cf[kind, cls]++; ch[kind, cls] += n
  if (!(f in seen)) { seen[f] = 1; flist[++nf] = f }
  per[f] = per[f] " " cls "=" n
  if (!((f, kind) in fk)) { fk[f, kind] = 1; ak[area(f), kind]++; tk[kind]++ }
}
END {
  if (!nf) { print (allowbad == 1 ? "no findings, but the allowlist is not exact (the lines above)" : "clean: no findings"); exit 0 }
  printf "\n%-20s %-7s %6s %6s\n", "class", "kind", "files", "lines"
  for (i = 1; i <= no; i++) { split(order[i], k, SUBSEP); printf "%-20s %-7s %6d %6d\n", k[2], k[1], cf[order[i]], ch[order[i]] }
  printf "\n%-8s %14s %14s\n", "area", "denylist-files", "secret-files"
  n = split("core test dev deploy design skills private root other", A, " ")
  for (i = 1; i <= n; i++) if (ak[A[i], "deny"] + ak[A[i], "secret"]) printf "%-8s %14d %14d\n", A[i], ak[A[i], "deny"], ak[A[i], "secret"]
  printf "%-8s %14d %14d\n", "total", tk["deny"], tk["secret"]
  printf "\n%d files with findings\n", nf
  if (showfiles) { print ""; for (i = 1; i <= nf; i++) print flist[i] ":" per[flist[i]] | "sort" }
  exit 1
}' "$tmp"
rc=$?
[ "$allowrc" = 1 ] && rc=1
# --exported on an export (not a work tree): gitleaks reads the whole directory when it is installed; its matches are printed redacted and fail the check
if [ "$exported" = 1 ] && [ "$tracked" = 0 ]; then if command -v gitleaks >/dev/null 2>&1; then ( cd "$dir" && gitleaks dir --redact --no-banner . ) || { echo "gitleaks: findings (redacted, above)"; rc=1; }; else echo "gitleaks: not installed, skipped"; fi; fi
[ "$report" = 1 ] && exit 0
exit $rc
