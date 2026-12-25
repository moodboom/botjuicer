#!/usr/bin/env bash
# dev/aws-node.sh — run one .mjs inside the AWS app container, over SSM Run Command (no SSH on that box), and print what it printed.
#
#   dev/aws-node.sh probe.mjs [args...]        # docker cp + docker exec -w /app mam-app-1 node /tmp/<name> args; the file is removed after
#   MAM_AWS_WAIT=300 dev/aws-node.sh x.mjs     # seconds to wait for the command (default 180)
#
# The script must call openDb(config.dbFile) itself and import the app's modules by absolute path (/app/server/...): node-app skill "Deploy".
# Needs the site's AWS profile and region (dev/aws-site.sh: environment or site file); MAM_APP_INSTANCE=i-... skips the terraform output lookup. Never print env values from it (MAM_SMTP_URL holds a credential).
set -euo pipefail
[ $# -ge 1 ] && [ -f "$1" ] || { echo "usage: dev/aws-node.sh <file.mjs> [args...]" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/dev/aws-site.sh"   # PROFILE, REGION, AWS: the site's own values
export AWS_PROFILE="$PROFILE"
INSTANCE="${MAM_APP_INSTANCE:-$(timeout 30s terraform -chdir="$ROOT/deploy/aws" output -raw app_instance_id)}"
WAIT="${MAM_AWS_WAIT:-180}"
FILE="$1"; shift
NAME="aws-node-$$.mjs"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
python3 - "$FILE" "$NAME" "$WAIT" "$@" > "$tmp/params.json" <<'PY'
import base64, json, shlex, sys
src, name, wait, args = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
b64 = base64.b64encode(open(src, 'rb').read()).decode()
cmd = '\n'.join([
    'set -u',
    f'echo {b64} | base64 -d > /tmp/{name}',
    f'docker cp /tmp/{name} mam-app-1:/tmp/{name} >/dev/null',
    f'timeout {int(wait)}s docker exec -w /app mam-app-1 node /tmp/{name} ' + ' '.join(shlex.quote(a) for a in args) + ' </dev/null; rc=$?',
    f'docker exec -u 0 mam-app-1 rm -f /tmp/{name} </dev/null; rm -f /tmp/{name}',
    'exit $rc',
])
print(json.dumps({'commands': [cmd], 'executionTimeout': [str(int(wait) + 30)]}))
PY
cid="$(timeout 30s $AWS ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
	--comment "mam aws-node" --parameters "file://$tmp/params.json" --query 'Command.CommandId' --output text)"
status=InProgress; t=0
while { [ "$status" = InProgress ] || [ "$status" = Pending ]; } && [ $t -lt $((WAIT + 40)) ]; do
	sleep 3; t=$((t+3))
	status="$(timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text 2>/dev/null || echo Pending)"
done
timeout 20s $AWS ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query '[StandardOutputContent,StandardErrorContent]' --output text
[ "$status" = Success ] || { echo "aws-node: $status" >&2; exit 1; }
