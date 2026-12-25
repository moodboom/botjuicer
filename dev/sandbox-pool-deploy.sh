#!/usr/bin/env bash
# dev/sandbox-pool-deploy.sh: ship the sandbox host stack to every FURTHER workspace host that was made by hand
# (deploy/aws/sandbox_pool.tf: a slot with host = true; docs/design/autoscale.md). It runs dev/sandbox-host-deploy.sh once per host,
# with that host's instance, address and range; everything else (image, runtime, certificates, user-namespace remapping) is what the
# first host gets. No pool = nothing to do, exit 0. A host that is stopped is started for its deploy; the app stops it again when idle.
#
#   dev/sandbox-pool-deploy.sh                 # every hand-made host of terraform output sandbox_pool
#   dev/sandbox-pool-deploy.sh <slot> ...      # only these slots
#   MAM_APP_IMAGE=<repo>:<tag> MAM_SANDBOX_IMAGE=<repo>:<tag> dev/sandbox-pool-deploy.sh   # as dev/app-deploy.sh calls it
#
# At the end it prints, per host, the line that tells the app about a host it does not know yet (node server/cli.js hosts add ...).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TF="terraform -chdir=$ROOT/deploy/aws"
pool="$(timeout 30s $TF output -json sandbox_pool 2>/dev/null || echo '{}')"
size="$(timeout 30s $TF output -raw sandbox_host_instance_type 2>/dev/null || true)"
# slot <tab> instance <tab> private address <tab> net <tab> docker endpoint, for the slots that hold a host
list="$(printf '%s' "$pool" | node -e '
let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
  let o = {}; try { o = JSON.parse(s || "{}"); } catch { o = {}; }
  const want = process.argv.slice(1);
  for (const [k, v] of Object.entries(o)) if (v && v.instance && (!want.length || want.includes(k))) console.log([k, v.instance, v.private_ip, v.net, v.docker].join("\t"));
});' "$@")"
[ -n "$list" ] || { echo "sandbox pool: no further workspace host to deploy"; exit 0; }
while IFS=$'\t' read -r slot instance addr net docker; do
	case "$instance" in i-*) ;; *) echo "slot $slot: bad instance '$instance'" >&2; exit 1 ;; esac
	echo "== workspace host in slot $slot ($instance, $addr, range $net)"
	MAM_SANDBOXHOST_INSTANCE="$instance" MAM_SANDBOXHOST_ADDR="$addr" MAM_SANDBOXHOST_NET="$net" bash "$ROOT/dev/sandbox-host-deploy.sh" < /dev/null
	echo "   the app learns of it once with: node server/cli.js hosts add instance=$instance docker=$docker net=$net${size:+ size=$size}   (no slot=: that marks a host the app made itself)"
done <<LIST
$list
LIST
