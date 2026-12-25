#!/usr/bin/env bash
# shim.sh: a dashboard directory that loads a split app on a server that still inlines app.js (before step 0.2 of
# docs/design/spa-modules.md lands). For the dry run only, never for a deploy: the split files go under vendor/_m/ (the one
# place the server serves files from) and app.js becomes one import() of them.
#   bash dev/spa-split/shim.sh <dir with app.js + app/ from split.mjs> <new dashboard dir>
set -eu
S="$(cd "$(dirname "$0")" && pwd)"; SRC="$S/../../journal-app/dashboard"
IN="$1"; OUT="$2"
[ -f "$IN/app.js" ] && [ -d "$IN/app" ] || { echo "shim: $IN has no app.js + app/"; exit 1; }
mkdir -p "$OUT"
for f in "$SRC"/*; do [ "$(basename "$f")" = app.js ] || [ "$(basename "$f")" = app ] || cp -r "$f" "$OUT/"; done
rm -rf "$OUT/vendor/_m"; mkdir -p "$OUT/vendor/_m"
cp "$IN/app.js" "$OUT/vendor/_m/app.js"; cp -r "$IN/app" "$OUT/vendor/_m/app"
printf '%s\n' "import('/app/vendor/_m/app.js').catch(function (e) { console.error('the module graph did not load: ' + (e && e.message)); });" > "$OUT/app.js"
echo "shim: $OUT"
