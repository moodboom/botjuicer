#!/usr/bin/env bash
# The browser e2e suite: throwaway servers + one member each, headless Chromium over CDP, everything stopped by PID at the end.
#   bash dev/cal-e2e/run.sh                  the whole suite as E2E_JOBS groups side by side (default 4; E2E_JOBS=1 = one group, the old serial order)
#   bash dev/cal-e2e/run.sh undo links       only these phases, in one group (a chain phase runs the chain from a up to it: see below)
# Each group has its own server (own port, own sqlite) and its own Chromium, with its files in .mam/tmp/e2e/<group>/ (out.log, server.log, data/,
# prof/). The screenshots of all groups land in .mam/tmp/e2e/*.png. At the end: every line of every group, then one merged total; exit 1 on any FAIL.
# Phases: two CHAINS, each sharing its tasks and page state:  a b c d e f g h i j k l m n o p q s r  and  steps carry sidebar taskview reorder
# onetask t  (asking for a phase of a chain runs that chain from its first phase up to it). settings stepsx undo tree links names parents rename
# views ctrlenter files voice claude connect manage psettings deeplink stand alone; in a full run settings stays right after t (two-step is on by then), so it travels with the second chain.
# views opens every view, every Settings category and every kind of dialog once and fails on any exception, console.error or failed request
# of the page. A step of it whose only errors are known findings (its KNOWN list) prints KNOWN: counted apart, neither PASS nor FAIL.
# The six phases of 2026-12-23 each tell the page what a workspace would and answer the workspace's routes themselves (see cal-e2e.mjs, "kit"):
# files = the Files panel of a task with a folder (tree, previews, rename, move, delete, upload, download).
# voice = 🎤 Ask and the listening pause of Settings, on a microphone the phase puts in the page.
# claude = the Connect Claude card and its states.
# connect = the Connect a computer and Connect a model dialogs.
# manage = the Manage projects pane (rows, rename, remove, archive and restore).
# psettings = a project's settings (saved values, the repository address, the second seat).
# deeplink = a link #project=<name>&ask=<prompt> only proposes: nothing starts and nothing is typed before the member's own click.
set -u
S="$(cd "$(dirname "$0")" && pwd)"; cd "$S/../.."
ROOT=$PWD; E=$ROOT/.mam/tmp/e2e
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null 2>&1
export MAM_SECRETS=/dev/null MAM_MAIL_IP_HOUR=100000 MAM_MAIL_TO_HOUR=100000 MAM_TWOSTEP_REQUIRED=0 MAM_SIGNUP_OPEN=1 MAM_FIRST_ADMIN=0 MAM_TIER_DEFAULT=low MAM_ACCOUNT_MAIL=smtp
# A module of a site overlay that brings its own suite file (<module>/e2e.mjs next to its index.js) is loaded, and its checks run at the
# marked places of the phases (cal-e2e.mjs, EXT). A checkout without such a module runs the suite without them. MAM_MODULE_DIRS set by
# the caller wins: then the suite files of those directories are the ones that run. E2E_NO_OVERLAY=1 loads none (the suite as a checkout
# without an overlay runs it).
if [ -n "${E2E_NO_OVERLAY:-}" ]; then unset MAM_MODULE_DIRS
elif [ -z "${MAM_MODULE_DIRS:-}" ]; then
  for m in "$ROOT"/site/ext/*/; do
    [ -f "${m}e2e.mjs" ] && [ -f "${m}index.js" ] && MAM_MODULE_DIRS="${MAM_MODULE_DIRS:+$MAM_MODULE_DIRS:}${m%/}"
  done
  [ -n "${MAM_MODULE_DIRS:-}" ] && export MAM_MODULE_DIRS
fi
E2E_EXT=; IFS=: read -ra _mods <<<"${MAM_MODULE_DIRS:-}"
for m in "${_mods[@]}"; do [ -f "$m/e2e.mjs" ] && E2E_EXT="${E2E_EXT:+$E2E_EXT:}$m/e2e.mjs"; done
export E2E_EXT
CHAIN_A="a b c d e f g h i j k l m n o p q s r"; CHAIN_B="steps carry sidebar taskview reorder onetask t settings"
c() { timeout 5 curl -s "$@"; }

# one group: $1 = name, $2 = port, $3 = its phases ("" = all, serial). Output goes to $E/$1/out.log.
group() {
  local G=$1 PORT=$2 PH=$3 D=$E/$1 B=http://localhost:$2 SRV t L SID J PW='correct horse 1' rc
  rm -rf "$D"; mkdir -p "$D/data"; J="$D/data/jar"
  MAM_DB="$D/data/t.sqlite" MAM_PORT=$PORT MAM_BASE_URL=$B node server/index.js >"$D/server.log" 2>&1 &
  SRV=$!
  trap 'kill $SRV 2>/dev/null; pkill -f -- "--user-data-dir=$D/prof" 2>/dev/null' EXIT
  for _ in $(seq 1 100); do c "$B/healthz" >/dev/null && break; sleep 0.1; done
  t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
  c -b "$J" -c "$J" -d action=signup --data-urlencode "mam_auth=$t" --data-urlencode "email=cal@example.com" --data-urlencode "name=Cal" --data-urlencode "pwd=$PW" --data-urlencode "pwd2=$PW" "$B/login/" >/dev/null
  L=$(grep '^MAM-LINK:\|^MAIL-LINK:' "$D/server.log" | head -1 | cut -d' ' -f2)
  c -o /dev/null "$L"
  t=$(c -c "$J" -b "$J" "$B/login/" | grep -o 'name="mam_auth" value="[^"]*"' | sed 's/.*value="//;s/"//')
  c -b "$J" -c "$J" -o /dev/null -d action=login --data-urlencode "mam_auth=$t" --data-urlencode "log=cal@example.com" --data-urlencode "pwd=$PW" "$B/login/"
  SID=$(awk '$6=="mam_sess"{print $7}' "$J")
  [ -n "$SID" ] || { echo "FAIL group $G: no session"; tail -5 "$D/server.log"; exit 1; }
  BASE=$B SID=$SID E2E_DIR=$D SHOT_DIR=$E SRC_DIR=$S E2E_PHASES="$PH" timeout 1200 node "$S/cal-e2e.mjs"
  rc=$?; [ $rc -eq 0 ] || echo "group $G: exit $rc"; exit $rc
}

JOBS=${E2E_JOBS:-4}
case "$JOBS" in 1|2|3|4|5|6) ;; *) echo "E2E_JOBS must be 1 to 6"; exit 2;; esac
[ $# -eq 0 ] && [ -n "${E2E_ONLY:-}" ] && set -- $E2E_ONLY # the old way to ask for one phase still works
NAMES=(); PHASES=()
if [ $# -gt 0 ]; then
  NAMES=(only); PHASES=("$*")
elif [ "$JOBS" = 1 ]; then
  NAMES=(all); PHASES=("")
else
  # the units, heaviest first, with about the seconds each takes when 4 groups run (measured 2026-12-23); a unit goes to the group with the least so far
  UNITS=("A:152" "undo:149" "B:75" "tree:74" "stepsx:58" "views:45" "parents:28" "links:24" "rename:10" "names:5" "ctrlenter:15" "files:25" "voice:30" "claude:25" "connect:32" "manage:16" "psettings:9" "deeplink:45")
  LOAD=(); for ((i = 0; i < JOBS; i++)); do NAMES+=("g$((i + 1))"); PHASES+=(""); LOAD+=(0); done
  for u in "${UNITS[@]}"; do
    n=${u%%:*}; w=${u##*:}; m=0
    for ((i = 1; i < JOBS; i++)); do [ "${LOAD[$i]}" -lt "${LOAD[$m]}" ] && m=$i; done
    [ "$n" = A ] && n=$CHAIN_A; [ "$n" = B ] && n=$CHAIN_B
    PHASES[$m]="${PHASES[$m]}$n "; LOAD[$m]=$((LOAD[$m] + w))
  done
fi
N=${#NAMES[@]}
mkdir -p "$E"
[ "$N" -gt 1 ] && export E2E_GROUPED=1
PORTS=($(python3 -c 'import socket,sys
ss=[socket.socket() for _ in range(int(sys.argv[1]))]
[s.bind(("",0)) for s in ss]
print(*[s.getsockname()[1] for s in ss])' "$N"))
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null' EXIT
T0=$SECONDS
for ((i = 0; i < N; i++)); do
  mkdir -p "$E/${NAMES[$i]}"
  ( group "${NAMES[$i]}" "${PORTS[$i]}" "${PHASES[$i]}" ) >"$E/${NAMES[$i]}.out" 2>&1 &
  PIDS+=($!)
done
RC=0
for ((i = 0; i < N; i++)); do
  wait "${PIDS[$i]}" || RC=1
  mv "$E/${NAMES[$i]}.out" "$E/${NAMES[$i]}/out.log"
  [ "$N" -gt 1 ] && echo "== group ${NAMES[$i]}: ${PHASES[$i]}"
  cat "$E/${NAMES[$i]}/out.log"
done
OUTS=(); for n in "${NAMES[@]}"; do OUTS+=("$E/$n/out.log"); done
if [ "$N" -gt 1 ]; then
  # the one check a serial run makes at its very end, over the console errors of every group
  if cat "${OUTS[@]}" | grep -q '^  ERR '; then echo "FAIL a: no console errors / exceptions for the whole run  <<< see the ERR lines above"; RC=1
  else echo "PASS a: no console errors / exceptions for the whole run"; fi >"$E/merged.out"
  cat "$E/merged.out"; OUTS+=("$E/merged.out")
fi
PASS=$(cat "${OUTS[@]}" | grep -c '^PASS '); FAIL=$(cat "${OUTS[@]}" | grep -c '^FAIL '); KNOWN=$(cat "${OUTS[@]}" | grep -c '^KNOWN ')
[ "$KNOWN" -gt 0 ] && KN=", and $KNOWN KNOWN (findings that are reported, not fixed: the KNOWN lines)" || KN=""
[ "$FAIL" -gt 0 ] && RC=1
echo "== ${N} group(s), $((SECONDS - T0)) s"
[ "$FAIL" -gt 0 ] && { echo "== the FAIL lines:"; cat "${OUTS[@]}" | grep '^FAIL '; }
if [ "$RC" = 0 ]; then echo "ALL PASS of $((PASS + FAIL))$KN"; else echo "FAILED $FAIL of $((PASS + FAIL))$KN"; fi
echo "exit $RC"; exit $RC
