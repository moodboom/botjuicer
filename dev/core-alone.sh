#!/usr/bin/env bash
# core-alone.sh: does core stand without the optional layers? (docs/design/layering.md, "Core stands alone".)
#
# The rule: no file outside server/modules/ imports from server/modules/ (server/lib/modules.js is the one file that
# knows the directory exists, and it loads modules by path at run time, not by import); no public file imports from site/.
#
# What it checks, each part only when the thing it is about exists (so it passes trivially on a tree that has no
# server/modules/, no test/modules/ and no site/ yet, and starts checking by itself when they appear):
#   1. imports   (server/modules/ exists)  no *.js / *.mjs / *.cjs outside server/modules/ and test/modules/ has an
#                import, import() or require() whose path goes into a modules/ directory. server/lib/modules.js is exempt.
#   2. site      (always; nothing can match before site/ holds code)  no *.js / *.mjs / *.cjs outside site/ has an
#                import, import() or require() whose path goes into site/.
#   3. image     (a Dockerfile exists)  the Dockerfile copies neither site/ nor the whole checkout into the image.
#                A missing `site` line in .dockerignore while site/ exists is printed as a note, not a failure.
#   4. --run     (slow: minutes, not for the foreground)  copies the tree without server/modules/, test/modules/ and
#                site/ to .mam/tmp/, links node_modules, and runs `npm run lint` and `npm test` in the copy. Skipped
#                with a line when none of the three directories exists (the copy would be the tree itself).
# It prints file names and counts, never a matched line.
#
# Usage: dev/core-alone.sh [--report] [--run] [DIR]
#   DIR       the tree to check (default: this checkout); an export made by dev/public-export.sh works too
#   --report  print the same lines and exit 0 whatever was found (the report-only gate line)
#   --run     also do part 4. node_modules is taken from DIR, then from this checkout, then from $MAM_NODE_MODULES
# Exit: 0 core stands alone, 1 findings, 2 usage or a missing tool. Uses rg when present, grep otherwise.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)

report=0; run=0; dir=
while [ $# -gt 0 ]; do
  case "$1" in
    --report) report=1 ;;
    --run) run=1 ;;
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "core-alone: unknown option $1" >&2; exit 2 ;;
    *) [ -z "$dir" ] || { echo "core-alone: one directory only" >&2; exit 2; }; dir=$1 ;;
  esac
  shift
done
dir=${dir:-$here}
[ -d "$dir" ] || { echo "core-alone: no such directory: $dir" >&2; exit 2; }
dir=$(cd "$dir" && pwd -P)
cd "$dir" || exit 2
have_rg=0; command -v rg >/dev/null 2>&1 && have_rg=1
bad=0

# hits <ERE>: "path:count" for every JS file of the public tree with a matching line (never the line itself).
# Left out: server/modules/, test/modules/, site/, node_modules, .git and hidden directories (.mam, .claude).
hits() {
  if [ "$have_rg" = 1 ]; then
    rg -c --with-filename --no-messages --no-ignore -g '*.{js,mjs,cjs}' -g '!/server/modules' -g '!/test/modules' \
      -g '!/site' -g '!node_modules' -e "$1" . | sed 's|^\./||'
  else
    grep -rIcE --include='*.js' --include='*.mjs' --include='*.cjs' --exclude-dir=node_modules --exclude-dir='.?*' \
      -e "$1" . | grep -v ':0$' | sed 's|^\./||' | grep -vE '^(server/modules|test/modules|site)/'
  fi
  return 0
}
# show <label> <lines>: prints the files and adds to the failure count.
show() {
  local n; n=$(printf '%s' "$2" | grep -c . || true)
  if [ "$n" -gt 0 ]; then echo "core-alone: FAIL $1: $n files"; printf '%s\n' "$2" | sed 's/^/  /'; bad=$((bad + n))
  else echo "core-alone: ok   $1"; fi
}

# 1. imports of server/modules/ from outside it
if [ -d server/modules ]; then
  out=$(hits "(from|import|require)[ (]*[\"']([^\"']*/)?modules/" | grep -v '^server/lib/modules\.js:')
  show "imports of server/modules/ from outside it" "$out"
else
  echo "core-alone: skip imports of server/modules/ (no server/modules/ yet)"
fi

# 2. imports of site/ from a public file
out=$(hits "(from|import|require)[ (]*[\"']([^\"']*/)?site/")
show "imports of site/ from a public file" "$out"

# 3. the image holds no site/ file
if [ -f Dockerfile ]; then
  n=$(grep -cE '^[ \t]*(COPY|ADD)[ \t]+(--[a-z]+=[^ ]+[ \t]+)*(\./?|site(/[^ ]*)?)[ \t]' Dockerfile || true)
  if [ "$n" -gt 0 ]; then echo "core-alone: FAIL Dockerfile copies site/ or the whole checkout: $n lines"; bad=$((bad + n))
  else echo "core-alone: ok   Dockerfile copies no site/ file"; fi
  if [ -d site ] && ! grep -qxE '/?site/?' .dockerignore 2>/dev/null; then
    echo "core-alone: note .dockerignore has no \`site\` line while site/ exists (item A2 of the plan adds it)"
  fi
else
  echo "core-alone: skip Dockerfile (none here)"
fi

# 4. lint and tests in a copy without the optional layers
if [ "$run" = 1 ]; then
  if [ ! -d server/modules ] && [ ! -d test/modules ] && [ ! -d site ]; then
    echo "core-alone: skip --run (no server/modules/, test/modules/ or site/: the copy would be the tree itself)"
  else
    nm=
    for c in "$dir/node_modules" "$here/node_modules" "${MAM_NODE_MODULES:-}"; do
      if [ -n "$c" ] && [ -d "$c" ]; then nm=$c; break; fi
    done
    [ -n "$nm" ] || { echo "core-alone: --run needs node_modules (npm ci, or set MAM_NODE_MODULES)" >&2; exit 2; }
    mkdir -p "$here/.mam/tmp" || exit 2
    copy=$(mktemp -d "$here/.mam/tmp/core-alone.XXXXXX") || exit 2
    log="$here/.mam/tmp/core-alone.log"
    trap 'rm -rf "$copy"' EXIT
    if top=$(git rev-parse --show-toplevel 2>/dev/null) && [ "$(cd "$top" && pwd -P)" = "$dir" ]; then
      git ls-files -z -- . ':(exclude)server/modules' ':(exclude)test/modules' ':(exclude)site' \
        | tar --null -T - -cf - | tar -xf - -C "$copy" || exit 2
    else
      tar --exclude=./server/modules --exclude=./test/modules --exclude=./site --exclude=./node_modules \
        --exclude=./.mam --exclude=./.git -cf - . | tar -xf - -C "$copy" || exit 2
    fi
    ln -s "$nm" "$copy/node_modules"
    [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null
    if (cd "$copy" && npm run lint --silent && npm test) >"$log" 2>&1; then
      echo "core-alone: ok   lint and tests in a copy without the optional layers"
      grep -E '^ℹ (tests|pass|fail|skipped) ' "$log"
    else
      echo "core-alone: FAIL lint or tests in a copy without the optional layers (log: $log)"
      grep -E '^ℹ (tests|pass|fail|skipped) ' "$log"
      bad=$((bad + 1))
    fi
  fi
fi

if [ "$bad" -gt 0 ]; then
  echo "core-alone: $bad findings"
  [ "$report" = 1 ] && exit 0
  exit 1
fi
echo "core-alone: core stands alone"
exit 0
