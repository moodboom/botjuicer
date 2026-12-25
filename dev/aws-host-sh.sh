#!/usr/bin/env bash
# dev/aws-host-sh.sh — run one shell script on an AWS host of the deploy over SSM Run Command (root there) and print what it printed.
#
#   dev/aws-host-sh.sh sandbox probe.sh        # the workspace (sandbox) host; `app` = the app host
#   dev/aws-host-sh.sh i-0123abcd probe.sh     # a further workspace host, by its instance id
#   MAM_AWS_WAIT=300 dev/aws-host-sh.sh ...    # seconds to wait (default 120)
#
# Read-only probes and measurements. A stopped workspace host answers "not running": the app starts it on demand, this script never does.
set -euo pipefail
[ $# -eq 2 ] && [ -f "$2" ] || { echo "usage: dev/aws-host-sh.sh <app|sandbox|i-...> <script.sh>" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"   # PROFILE, REGION, AWS: the site's own values
case "$1" in app) OUT=app_instance_id ;; sandbox) OUT=sandbox_host_instance_id ;; i-*) OUT="" ;; *) echo "host: app, sandbox or an instance id" >&2; exit 2 ;; esac
if [ -n "$OUT" ]; then INSTANCE="$(timeout 30s terraform -chdir="$ROOT/deploy/aws" output -raw "$OUT")"; else INSTANCE="$1"; fi
WAIT="${MAM_AWS_WAIT:-120}"
st="$(timeout 20s $AWS ec2 describe-instances --instance-ids "$INSTANCE" --query 'Reservations[0].Instances[0].State.Name' --output text)"
[ "$st" = running ] || { echo "aws-host-sh: the $1 host is $st (not running)" >&2; exit 3; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
python3 - "$2" "$WAIT" > "$tmp/params.json" <<'PY'
import base64, json, sys
b64 = base64.b64encode(open(sys.argv[1], 'rb').read()).decode()
print(json.dumps({'commands': [f'echo {b64} | base64 -d | timeout {int(sys.argv[2])}s bash'], 'executionTimeout': [str(int(sys.argv[2]) + 30)]}))
PY
cid="$(timeout 30s $AWS ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
	--comment "mam aws-host-sh" --parameters "file://$tmp/params.json" --query 'Command.CommandId' --output text)"
status=InProgress; t=0
while { [ "$status" = InProgress ] || [ "$status" = Pending ]; } && [ $t -lt $((WAIT + 40)) ]; do
	sleep 3; t=$((t+3))
	status="$(timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)"
done
timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query '[StandardOutputContent,StandardErrorContent]' --output text
[ "$status" = Success ] || { echo "aws-host-sh: $status" >&2; exit 1; }
