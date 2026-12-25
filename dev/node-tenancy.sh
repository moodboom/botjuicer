#!/usr/bin/env bash
# node-tenancy.sh: curl acceptance for the Node journal core (B2): two verified members, every post-id route,
# facade shapes, notes 409, close/unarchive, wikilink index, graph, journal days. Fresh temp DB on a free port.
# Usage: bash dev/node-tenancy.sh
set -u
export MAM_SECRETS=/dev/null # never pick up a developer's own secrets file
export MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 # these suites sign up many accounts from 127.0.0.1
export MAM_TWOSTEP_REQUIRED=0 # these members have no authenticator: without this the set-up gate (server/lib/ready.js) refuses every route
export MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp # the suite signs up several members and expects them to be plain members on the low tier and reads the verify links from the log (a fresh install's own defaults: test/lib/fresh-install.test.js)
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1

TMP=$(mktemp -d)
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])')
B="http://localhost:$PORT"
LOG="$TMP/server.log"; DB="$TMP/t.sqlite"
MAM_DB="$DB" MAM_PORT=$PORT MAM_BASE_URL=$B node server/index.js >"$LOG" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -rf "$TMP"' EXIT

FAILS=0
check() { if [ "$2" -eq 0 ]; then echo "PASS $1"; else echo "FAIL $1"; FAILS=$((FAILS+1)); fi; }
c() { timeout 5 curl -s "$@"; }
for _ in $(seq 1 50); do c "$B/healthz" >/dev/null && break; sleep 0.1; done

# --- accounts (same flow as node-smoke.sh)
PW='correct horse 1'
form_token() { c -c "$1" -b "$1" "$B/login/${2:-}" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//'; }
signup() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=$2" --data-urlencode "name=$3" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
login() { local t; t=$(form_token "$1"); c -b "$1" -c "$1" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=$2" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/"; }
signup "$TMP/s1" alice@example.com Alice; signup "$TMP/s2" bob@example.com Bob
for n in 1 2; do c -o /dev/null "$(grep '^MAIL-LINK:' "$LOG" | sed -n ${n}p | cut -d' ' -f2)"; done
login "$TMP/a" alice@example.com; login "$TMP/b" bob@example.com
NA=$(c -b "$TMP/a" "$B/app/?bp_nonce=1"); NB=$(c -b "$TMP/b" "$B/app/?bp_nonce=1")
[ -n "$NA" ] && [ -n "$NB" ]; check "two members logged in with nonces" $?

# --- helpers: rq <a|b> METHOD path [json] -> BODY, CODE ; jv <python expr on d> reads BODY
BODY=""; CODE=""
rq() {
  local who=$1 m=$2 p=$3 d=${4:-} n; [ "$who" = a ] && n=$NA || n=$NB
  local out
  if [ -n "$d" ]; then out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -H 'Content-Type: application/json' -d "$d" -w '\n%{http_code}' "$B/api/bp/v1/$p")
  else out=$(c -b "$TMP/$who" -X "$m" -H "X-WP-Nonce: $n" -w '\n%{http_code}' "$B/api/bp/v1/$p"); fi
  CODE=${out##*$'\n'}; BODY=${out%$'\n'*}
}
jv() { printf '%s' "$BODY" | python3 -c "import sys,json; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
is() { [ "$(jv "$1")" = "$2" ]; }   # is <expr> <expected>
code404() { rq "$@"; [ "$CODE" = 404 ]; }

# --- A builds data: nested todos, a journal day, notes with wikilinks
rq a POST todo '{"title":"Alpha root","status":"publish","menu_order":10}'; TA=$(jv 'd["id"]')
[ "$CODE" = 201 ] && [ -n "$TA" ]; check "A creates todo (201)" $?
rq a POST todo "{\"title\":\"Alpha child\",\"status\":\"publish\",\"menu_order\":20,\"parent\":$TA}"; TC=$(jv 'd["id"]')
is 'd["parent"]' "$TA"; check "A creates a nested todo (parent set)" $?
rq a POST todo '{"title":"Alpha lonely","status":"publish","menu_order":30}'; TL=$(jv 'd["id"]')
rq b POST todo '{"title":"Bravo root","status":"publish","menu_order":10}'; TB=$(jv 'd["id"]')
rq a POST journal/day/2026-03-04 '{"content":"<p>hello day</p>"}'; JA=$(jv 'd["id"]')
is 'd["date"]' 2026-03-04; check "A materializes a journal day on write" $?
rq b POST journal/day/2026-03-04 '{"content":"<p>bob day</p>"}'; JB=$(jv 'd["id"]')
[ -n "$JA" ] && [ -n "$JB" ] && [ "$JA" != "$JB" ]; check "same date, A and B get their own journal day" $?
rq a POST journal/day/2026-03-04 '{"content":"<p>hello again</p>"}'
is 'd["id"]' "$JA"; check "second write to the same date reuses A's day (one per user per date)" $?
rq a GET journal/day/2026-03-05; is 'd["id"]' 0; check "GET of an absent day is id 0 and does not create" $?
rq a GET journal/day/2026-13-45; [ "$CODE" = 400 ]; check "impossible date = 400" $?
rq a GET today; TODAY=$(jv 'd["date"]'); TDID=$(jv 'd["id"]')
echo "$TODAY" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'; check "GET today returns a date" $?
rq a GET today; is 'd["id"]' "$TDID"; check "GET today is idempotent" $?
PROJ_HTML='<p>see <a class=\"bp-wikilink\" data-bp-link=\"'$TL'\" data-bp-type=\"todo\">Alpha lonely</a> and <a class=\"bp-wikilink\" data-bp-proj=\"77\">proj</a></p>'
rq a GET "todo/$TA/well"; REV=$(jv 'd["todo"]["content_rev"]')
rq a POST "todo/$TA/note" "{\"content\":\"$PROJ_HTML\",\"base\":\"$REV\"}"
is 'd["ok"]' True; check "A saves a note with wikilinks (fresh base)" $?
REV2=$(jv 'd["content_rev"]')

# --- facade shapes and A-only lists
rq a GET 'todo?context=edit&status=publish&per_page=100&orderby=menu_order&order=asc'
is '[p["id"] for p in d]' "[$TA, $TC, $TL]"; check "A's open list = A's three todos in menu_order" $?
is 'd[0]["title"]["raw"]+"|"+str(d[0]["menu_order"])+"|"+str(d[0]["meta"]["_todo_done"])+"|"+d[0]["content"]["rendered"][:3]' "Alpha root|10|0|<p>"; check "post shape: title.raw, menu_order, meta, content.rendered" $?
is 'bool(__import__("re").match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$", d[0]["date"]+""))' True; check "dates in WP local format" $?
rq b GET 'todo?context=edit&status=publish&per_page=100'
is '[p["id"] for p in d]' "[$TB]"; check "B's list shows only B's todo" $?
rq a GET 'todo?status=publish,bp_archived&search=lonely&per_page=15'; is 'sorted(p["id"] for p in d)' "$(python3 -c "print(sorted([$TA,$TL]))")"; check "search matches title and body" $?
rq b GET 'todo?status=publish,bp_archived&search=lonely&per_page=15'; is 'len(d)' 0; check "B's search never finds A's posts" $?
rq b GET "todo?include=$TA&status=publish"; is 'len(d)' 0; check "B's include= of A's id returns nothing" $?
rq b GET "todo?parent=$TA&status=publish"; is 'len(d)' 0; check "B's parent= filter on A's id returns nothing" $?
rq a GET 'journal?context=edit&status=private,publish,draft&per_page=15'; is '[p["title"]["raw"] for p in d].count("2026-03-04")' 1; check "A's journal list" $?
rq b GET 'journal?status=private,publish,draft&per_page=15'; is '[p["id"] for p in d if p["id"]==int("'$JA'")]' "[]"; check "B's journal list excludes A's day" $?
rq a GET "journal/$JA?context=edit"; is 'd["content"]["raw"]' "<p>hello again</p>"; check "journal GET one" $?
rq a POST "journal/$JA" '{"content":"<p>via facade</p>"}'; is 'd["content"]["raw"]' "<p>via facade</p>"; check "journal facade update" $?

# --- B against every A id on every route taking an id
for id_type in "todo $TA" "todo $TC" "journal $JA"; do
  set -- $id_type; ty=$1; id=$2
  code404 b GET "$ty/$id";                  check "B GET $ty/$id = 404" $?
  code404 b POST "$ty/$id" '{"title":"pwn"}'; check "B POST $ty/$id = 404" $?
  code404 b DELETE "$ty/$id";               check "B DELETE $ty/$id = 404" $?
  code404 b DELETE "$ty/$id?force=true";    check "B DELETE force $ty/$id = 404" $?
  code404 b GET "links/$id";                check "B links/$id = 404" $?
done
code404 b GET "todo/$TA/well";              check "B well = 404" $?
code404 b POST "todo/$TA/note" '{"content":"x"}'; check "B note = 404" $?
code404 b POST "todo/$TA/close";            check "B close = 404" $?
code404 b POST "todo/$TA/unarchive";        check "B unarchive = 404" $?
code404 b GET "todo/999999/well";           check "nonexistent id is the same 404" $?
rq a GET "journal/$TA"; [ "$CODE" = 404 ]; check "wrong type under the other route = 404 (A)" $?
rq a GET "todo/$TA"; is 'd["title"]["raw"]' "Alpha root"; check "A's todo untouched by B's attempts" $?
code404 b POST todo "{\"title\":\"sneak\",\"status\":\"publish\",\"parent\":$TA}"; check "B cannot create a child under A's todo (404)" $?
rq b POST "todo/$TB" "{\"parent\":$TA}"; [ "$CODE" = 404 ]; check "B cannot set parent to A's todo (404)" $?
rq b POST "todo/$TB" "{\"parent\":$JA}"; [ "$CODE" = 404 ]; check "B cannot set parent to a journal id (404)" $?
rq a POST "todo/$TA" "{\"parent\":$TC}"; [ "$CODE" = 409 ]; check "A cannot parent a todo under its own child (409 cycle)" $?
rq a POST "todo/$TA" "{\"parent\":$TA}"; [ "$CODE" = 409 ]; check "self-parent = 409" $?

# --- notes: stale base -> 409 with current content
rq a POST "todo/$TA/note" "{\"content\":\"<p>second</p>\",\"base\":\"$REV2\"}"; is 'd["ok"]' True; check "note save with current base" $?
REV3=$(jv 'd["content_rev"]')
rq a POST "todo/$TA/note" "{\"content\":\"<p>stale</p>\",\"base\":\"$REV2\"}"
[ "$CODE" = 409 ] && is 'd["conflict"]' True && is 'd["content"]' "<p>second</p>" && is 'd["content_rev"]' "$REV3" && is 'd["title"]' "Alpha root"; check "stale base -> 409 with current {content, content_rev, title}" $?
rq a POST "todo/$TA/note" '{"content":"<p>unguarded</p>"}'; is 'd["ok"]' True; check "no base = unguarded write" $?
rq a POST "todo/$TA/note" '{"content":"<p>t</p>","title":"Alpha renamed"}'; is 'd["title"]' "Alpha renamed"; check "note save can rename" $?
rq a POST "todo/$TA/note" "{\"content\":\"$PROJ_HTML\"}"; is 'd["ok"]' True; check "note re-saved with wikilinks (index rebuilt)" $?
REVN=$(printf '%s' "select count(*) from revisions" | node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);process.stdout.write(String(d.prepare(require("fs").readFileSync(0,"utf8")).get()["count(*)"]))' "$DB")
[ "${REVN:-0}" -ge 3 ]; check "revisions table has rows after note saves ($REVN)" $?

# --- wikilinks: backlinks, targets, graph (A) and isolation (B)
rq a GET "links/$TL"; is '[b["id"] for b in d["backlinks"]]' "[$TA]"; check "links/<id>: backlink from the note" $?
is 'd["hierarchy"]["parent"]' None; check "links/<id>: hierarchy block present for a todo" $?
rq a GET "links/$TA"; is '[c["id"] for c in d["hierarchy"]["children"]]' "[$TC]" && is 'd["hierarchy"]["descendants"]' "[$TC]"; check "links/<id>: children + descendants" $?
rq a GET 'links/proj?id=77'; is '[b["id"] for b in d["backlinks"]]' "[$TA]"; check "links/proj: project backlink" $?
rq b GET 'links/proj?id=77'; is 'd["backlinks"]' "[]"; check "B's links/proj has no backlinks from A" $?
rq a GET links/targets; is 'sorted(t["id"] for t in d["todos"])' "$(python3 -c "print(sorted([$TA,$TC,$TL]))")"; check "A's link targets = A's todos" $?
is '[j["date"] for j in d["journals"] if j["date"]=="2026-03-04"]' "['2026-03-04']"; check "A's link targets include the journal day" $?
rq b GET links/targets; is '[t["id"] for t in d["todos"]]' "[$TB]" && is 'len(d["journals"])' 1; check "B's link targets are only B's" $?
rq a GET graph
# the reduced graph (lib/wikilinks.js graph, 2026-12): a child task is a step, no node of its own, counted on its parent as `steps`;
# steps=1&focus=<parent> makes the focus node's steps nodes, with their tree edge
is 'sorted(n["id"] for n in d["nodes"] if n["type"]=="todo")' "$(python3 -c "print(sorted([$TA,$TL]))")" && is '[n["steps"] for n in d["nodes"] if n["id"]=='"$TA"']' "[1]"; check "A's graph nodes = A's top-level todos; the child is a step counted on its parent" $?
is 'sorted((e["kind"]) for e in d["edges"] if e["kind"] in ("link","tree"))' "['link']"; check "A's graph has the link edge (a step has no tree edge; project edge dropped)" $?
rq a GET "graph?steps=1&focus=$TA"
is 'sorted(n["id"] for n in d["nodes"] if n["type"]=="todo")' "$(python3 -c "print(sorted([$TA,$TC,$TL]))")" && is 'sorted((e["kind"]) for e in d["edges"] if e["kind"] in ("link","tree"))' "['link', 'tree']"; check "graph?steps=1&focus: the focus's step is a node with its tree edge" $?
rq b GET graph; is 'sorted(n["id"] for n in d["nodes"] if n["type"]=="todo")' "[$TB]" && is 'd["edges"]' "[]"; check "B's graph has only B's nodes and no edges" $?
rq a GET 'graph?mentions=1'; [ "$CODE" = 200 ]; check "graph?mentions=1 = 200" $?

# --- close -> journal line with a bp-wikilink anchor, bp_archived; unarchive -> publish
rq a POST "todo/$TL/close"
[ "$CODE" = 200 ] && echo "$BODY" | grep -q 'class=\\"bp-wikilink\\" data-bp-link=\\"'$TL'\\"' && echo "$BODY" | grep -q '✓'; check "close appends a journal line with a bp-wikilink anchor" $?
JC=$(jv 'd["journal_id"]'); [ "$JC" = "$TDID" ]; check "close logs on today's journal day" $?
rq a GET "todo/$TL"; is 'd["status"]' bp_archived; check "closed todo is bp_archived" $?
rq a GET "todo/$TL/well"; is 'd["todo"]["done"]' 1; check "well reports done=1" $?
rq a GET "journal/$JC"; echo "$BODY" | grep -q "data-bp-link=\\\\\"$TL\\\\\""; check "journal body holds the anchor (stored)" $?
rq a GET "links/$TL"; is 'sorted(b["id"] for b in d["backlinks"])' "$(python3 -c "print(sorted([$TA,$JC]))")"; check "the closed todo gained a backlink from today's day (reindex on save)" $?
rq a GET graph; is '[n["id"] for n in d["nodes"] if n["id"]=='"$TL"']' "[]"; check "a closed todo leaves the graph (finished tasks only with finished=1)" $?
rq a GET 'graph?finished=1'; is 'len([e for e in d["edges"] if e["kind"]=="struct"])' 1; check "graph?finished=1 has the done-day struct edge" $?
rq a GET 'todo?status=bp_archived&per_page=100&orderby=modified&order=desc'; is '[p["id"] for p in d]' "[$TL]"; check "archived list has the closed todo" $?
rq a GET 'todo?status=publish&per_page=100'; is '[p["id"] for p in d]' "[$TA, $TC]" 2>/dev/null || is 'sorted(p["id"] for p in d)' "$(python3 -c "print(sorted([$TA,$TC]))")"; check "closed todo left the open list" $?
rq a POST "todo/$TL/unarchive"; [ "$CODE" = 200 ] && is 'd["status"]' publish; check "unarchive -> publish" $?
rq a GET "todo/$TL/well"; is 'd["todo"]["done"]' 0; check "unarchive clears done" $?

# --- rename-in-place label sync, delete/trash
rq a POST "todo/$TL" '{"title":"Alpha renamed lonely"}'
rq a GET "todo/$TA"; echo "$BODY" | grep -q 'Alpha renamed lonely</a>'; check "renaming a todo rewrites the anchor label in linking notes" $?
rq a DELETE "todo/$TC"; is 'd["status"]' trash; check "DELETE without force trashes" $?
rq a DELETE "todo/$TC"; [ "$CODE" = 410 ]; check "trashing twice = 410" $?
rq a DELETE "todo/$TC?force=true"; is 'd["deleted"]' True; check "DELETE force removes" $?
rq a GET "todo/$TC"; [ "$CODE" = 404 ]; check "deleted todo = 404" $?

# --- gate still holds
[ "$(c -o /dev/null -w '%{http_code}' "$B/api/bp/v1/graph")" = 401 ]; check "graph without a session = 401" $?
[ "$(c -b "$TMP/a" -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$B/api/bp/v1/todo/$TA/close")" = 403 ]; check "write without nonce = 403" $?

echo; [ $FAILS -eq 0 ] && echo "ALL PASS" || echo "$FAILS FAILED"
exit $((FAILS>0))
