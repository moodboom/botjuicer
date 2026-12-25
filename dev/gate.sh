#!/usr/bin/env bash
# gate.sh: the one pre-commit gate. Lint, the public-tree and core-alone checks, the node:test suite, bash -n on every shell script, the four curl acceptance
# scripts (run together), node --check on the SPA. Prints GATE OK or stops at the first failure. Usage: bash dev/gate.sh  (npm run gate)
set -e
cd "$(dirname "$0")/.."
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null && nvm use 24 >/dev/null

echo "== lint";  npm run lint --silent

# The two rules of the layering (docs/design/layering.md). Both read files only and take a second or two.
#   public tree: nothing that would be published holds a private string or a secret shape (dev/public-allow.txt = the read exceptions)
#   core alone:  no file outside server/modules/ imports a module, no public file imports from site/, the image copies no site/ file.
#                MAM_GATE_CORE_RUN=1 also runs lint and the tests in a copy without the optional layers (minutes: a second test run)
echo "== public tree"
bash dev/public-check.sh --exported || { echo "GATE FAIL: dev/public-check.sh (a private string or a secret shape in a file that would be published)"; exit 1; }
echo "== core alone"
bash dev/core-alone.sh ${MAM_GATE_CORE_RUN:+--run} || { echo "GATE FAIL: dev/core-alone.sh"; exit 1; }
echo "== tests"
out=$(mktemp); trap 'rm -f "$out"' EXIT
npm test >"$out" 2>&1 || { tail -40 "$out"; echo "GATE FAIL: tests"; exit 1; }
grep -E '^. (tests|pass|fail|skipped) ' "$out"

echo "== bash -n"
n=0
for f in journal-app/bin/* dev/*.sh dev/stubs/*.sh deploy/*.sh site/ops/*.sh; do
  case "$f" in *.js) continue;; esac
  [ -f "$f" ] || continue   # site/ops/ is the private overlay: absent in a public checkout
  if head -1 "$f" | grep -q 'bash'; then bash -n "$f"; n=$((n+1)); fi
done
bash -n sandbox/sandbox-entry; n=$((n+1))
bash -n sandbox/bin/mam-refresh-home; sh -n sandbox/bin/mam-shim; n=$((n+2))
node --check sandbox/bin/mam-chatd.mjs
node --check sandbox/bin/mam-mail
node --check sandbox/bin/mam-transcribe
node --check sandbox/bin/mam-schedule
node --check sandbox/bin/mam-calendar
node --check sandbox/bin/mam-task
node --check sandbox/bin/mam-amazon
node --check sandbox/bin/mam-connect
node --check sandbox/bin/mam-model
python3 -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' sandbox/bin/mam-ops
python3 -c 'import ast,sys; ast.parse(open(sys.argv[1]).read())' connect/unix/agent.py
sh -n connect/unix/install.sh; n=$((n+1))
echo "$n scripts ok"

# the four curl suites side by side: each has its own temp dir, database and free ports, and most of their time is waiting
cs=$(mktemp -d); trap 'rm -rf "$out" "$cs"' EXIT
for s in smoke tenancy projects claw; do bash "dev/node-$s.sh" >"$cs/$s" 2>&1 & done
wait
for s in smoke tenancy projects claw; do
  last=$(tail -1 "$cs/$s")
  echo "node-$s: $last"
  [ "$last" = "ALL PASS" ] || { grep -v '^PASS' "$cs/$s" | tail -20; echo "GATE FAIL: dev/node-$s.sh"; exit 1; }
done

echo "== spa"   # one command per file: set -e does not fire inside an && chain (a broken app.js used to pass)
for f in journal-app/dashboard/app.js journal-app/dashboard/app/*.js journal-app/dashboard/mascot.js journal-app/dashboard/mascot-triggers.js journal-app/dashboard/term-input.js; do
	node --check "$f" || { echo "GATE FAIL: spa ($f)"; exit 1; }
done
node --experimental-vm-modules --no-warnings dev/spa-split/check.mjs || { echo "GATE FAIL: dev/spa-split/check.mjs"; exit 1; }
echo "GATE OK"
