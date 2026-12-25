#!/usr/bin/env bash
# compare.sh: the same walk through the app (dev/spa-split/walk.mjs: every view, every button once) against two
# dashboard directories, each on its own throwaway server with the same seeded member, then a diff of what the page
# looked like and which errors it raised at every step. Use it before and after the cut (docs/design/spa-modules.md, step 1).
#   bash dev/spa-split/compare.sh <dashboard dir A> <dashboard dir B> [<work dir, default .mam/tmp/spa-compare>]
# Takes about 10 minutes per directory on a quiet host; run it in the background. WALK_MAX=<n> limits the clicks (every
# view is still opened), WALK_TIMEOUT=<seconds> is the limit per directory (default 1500), KEEP_A=1 walks only B again.
# A_ENV / B_ENV: extra environment for that side's server, e.g. A_ENV=MAM_SPA_INLINE=1 with the same directory twice
# compares the inlined app with the module script.
set -u
S="$(cd "$(dirname "$0")" && pwd)"; cd "$S/../.."
ROOT=$PWD; A="$(cd "$1" && pwd)"; B="$(cd "$2" && pwd)"; W="${3:-$ROOT/.mam/tmp/spa-compare}"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1
export MAM_SECRETS=/dev/null MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 MAM_TWOSTEP_REQUIRED=0 MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp
c() { timeout 5 curl -s "$@"; }
one() { # one <name> <dashboard dir> <extra env for the server>
	local E="$W/$1" SRV PORT Bu J t L SID PW='correct horse 1'
	rm -rf "$E"; mkdir -p "$E/data"
	PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])'); Bu=http://localhost:$PORT
	env $3 MAM_DASHBOARD_DIR="$2" MAM_DB="$E/data/t.sqlite" MAM_PORT=$PORT MAM_BASE_URL=$Bu node server/index.js >"$E/server.log" 2>&1 &
	SRV=$!
	for _ in $(seq 1 60); do c "$Bu/healthz" >/dev/null && break; sleep 0.2; done
	J="$E/data/jar"
	t=$(c -c "$J" -b "$J" "$Bu/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
	c -b "$J" -c "$J" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=cal@example.com" --data-urlencode "name=Cal" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$Bu/login/" >/dev/null
	L=$(grep '^MAM-LINK:\|^MAIL-LINK:' "$E/server.log" | head -1 | cut -d' ' -f2)
	c -o /dev/null "$L"
	t=$(c -c "$J" -b "$J" "$Bu/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
	c -b "$J" -c "$J" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=cal@example.com" --data-urlencode "pwd=$PW" "$Bu/login/"
	SID=$(awk '$6=="mam_sess"{print $7}' "$J")
	if [ -z "$SID" ]; then echo "compare: no session for $1"; tail -5 "$E/server.log"; kill $SRV 2>/dev/null; return 1; fi
	BASE=$Bu SID=$SID OUT=$E ROOT=$ROOT MAM_DB="$E/data/t.sqlite" timeout "${WALK_TIMEOUT:-1500}" node "$S/walk.mjs" >"$E/walk.log" 2>&1; tail -1 "$E/walk.log" | cut -c1-300
	kill $SRV 2>/dev/null; wait $SRV 2>/dev/null
	[ -f "$E/errors.txt" ] || { echo "compare: the walk of $1 did not finish (see $E/walk.log)"; return 1; }
}
# KEEP_A=1: do not walk A again (its files from the last run stay); for a second try at B
[ -n "${KEEP_A:-}" ] && [ -d "$W/a/steps" ] || { echo "A = $A"; one a "$A" "${A_ENV:-}" || exit 1; }
echo "B = $B"; one b "$B" "${B_ENV:-}" || exit 1
# steps are matched by name (the number in front is only their order)
for v in a b; do rm -rf "$W/$v/byname"; mkdir -p "$W/$v/byname"; for f in "$W/$v"/steps/*; do cp "$f" "$W/$v/byname/$(basename "$f" | cut -c6-)"; done; done
na=$(ls "$W/a/byname" | wc -l); nb=$(ls "$W/b/byname" | wc -l)
diff -rq "$W/a/byname" "$W/b/byname" > "$W/diff.txt"; nd=$(wc -l < "$W/diff.txt")
for v in a b; do cut -f2- "$W/$v/errors.txt" | sort | uniq -c | sort -rn > "$W/errors-$v.txt"; done
xa=$(grep -c '^ *[0-9]* \(exception\|console.error\):' "$W/errors-a.txt"); xb=$(grep -c '^ *[0-9]* \(exception\|console.error\):' "$W/errors-b.txt")
echo "compare: A $na steps, B $nb steps, $nd differ or are in one only (list: $W/diff.txt; diff -r $W/a/byname $W/b/byname)"
echo "compare: distinct exceptions and console errors: A $xa, B $xb; distinct failed requests: A $(grep -c ' log:' "$W/errors-a.txt"), B $(grep -c ' log:' "$W/errors-b.txt")"
ne=$(diff <(sed 's/^ *[0-9]* //' "$W/errors-a.txt" | sort) <(sed 's/^ *[0-9]* //' "$W/errors-b.txt" | sort) | grep -c '^[<>]')
[ "$ne" = 0 ] || { echo "compare: errors that only one of them has:"; diff <(sed 's/^ *[0-9]* //' "$W/errors-a.txt" | sort) <(sed 's/^ *[0-9]* //' "$W/errors-b.txt" | sort) | grep '^[<>]' | cut -c1-220 | head -20; }
[ "$nd" = 0 ] && [ "$na" = "$nb" ] && [ "$ne" = 0 ] && echo "COMPARE SAME" || { echo "COMPARE DIFFERENT"; exit 1; }
